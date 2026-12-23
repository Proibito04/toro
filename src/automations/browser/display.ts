import { spawn } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { connect } from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BrowserError } from "./errors.js";
import { terminate } from "./processes.js";

/** Frame size in pixels. Viewer taps are normalized to the frame. */
export const VIEW = { width: 540, height: 960, fps: 5, maxFrameBytes: 1024 * 1024 } as const;

export interface Display {
  /** Everything a child process may know. Toro's keys and the owner's desktop session are left out. */
  env: Record<string, string>;
  capture(send: (jpeg: Buffer) => void): Promise<() => Promise<void>>;
  stop(): Promise<void>;
}

/** An Xauthority entry that matches any host and display, so the key never appears in a command line. */
function authority(): Buffer {
  const field = (value: string | Buffer) => {
    const bytes = Buffer.from(value as string);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(bytes.length);
    return Buffer.concat([length, bytes]);
  };
  return Buffer.concat([Buffer.from([0xff, 0xff]), field(""), field(""), field("MIT-MAGIC-COOKIE-1"), field(randomBytes(16))]);
}

const socketPath = (display: number) => `/tmp/.X11-unix/X${display}`;

function accepts(socket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const client = connect(socket, () => { client.destroy(); resolve(true); });
    client.once("error", () => resolve(false));
  });
}

/** Xvfb writes its process ID here. Another server's number means that it won a race for the display. */
function owner(display: number): number | undefined {
  try {
    return Number(readFileSync(`/tmp/.X${display}-lock`, "utf8"));
  } catch {
    return undefined;
  }
}

export async function startDisplay(dir: string): Promise<Display> {
  const key = path.join(dir, "xauthority");
  await writeFile(key, authority(), { mode: 0o600, flag: "wx" });
  const env: Record<string, string> = {
    HOME: dir, LANG: "C.UTF-8", DBUS_SESSION_BUS_ADDRESS: "disabled:", XAUTHORITY: key,
  };
  for (const name of ["PATH", "LD_LIBRARY_PATH", "TZ"]) if (process.env[name]) env[name] = process.env[name];

  const deadline = Date.now() + 10_000;
  for (let display = randomInt(100, 1000); Date.now() < deadline && display < 4096; display++) {
    if (existsSync(`/tmp/.X${display}-lock`) || existsSync(socketPath(display))) continue;
    // Always name the display and keep the local transport. With -displayfd and -nolisten local, Xvfb skips its lock
    // and in-use checks and replaces the socket of a running desktop.
    // -terminate ends the display after its last client, even when Toro was killed and cannot clean up.
    const server = spawn("Xvfb", [`:${display}`, "-screen", "0", `${VIEW.width}x${VIEW.height}x24`,
      "-nolisten", "tcp", "-auth", key, "-terminate", "5"], { env, stdio: "ignore" });
    let running = true;
    server.once("exit", () => { running = false; });
    server.once("error", () => { running = false; });
    while (running && Date.now() < deadline) {
      if (server.pid && owner(display) === server.pid && await accepts(socketPath(display))) {
        const own = { ...env, DISPLAY: `:${display}` };
        return { env: own, capture: (send) => capture(own, send), stop: () => terminate(server, "SIGTERM") };
      }
      await sleep(20);
    }
    await terminate(server, "SIGTERM");
    if (server.pid === undefined) break;
  }
  throw new BrowserError("display_unavailable");
}

/**
 * Splits FFmpeg's MJPEG stream. JPEG escapes 0xFF inside image data, so the end marker is unambiguous there, and
 * the fixed quality in capture() keeps it out of the tables. A burst yields only its newest frame.
 */
export function frameReader(send: (jpeg: Buffer) => void): (chunk: Buffer) => void {
  let pending: Buffer = Buffer.alloc(0);
  let previous: Buffer = pending;
  return (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    let latest: Buffer | undefined;
    for (let end; (end = pending.indexOf("ffd9", 0, "hex")) >= 0;) {
      latest = pending.subarray(0, end + 2);
      pending = pending.subarray(end + 2);
    }
    if (pending.length > VIEW.maxFrameBytes) throw new BrowserError("viewer_unavailable");
    // A still page costs no bandwidth.
    if (!latest || latest.equals(previous)) return;
    previous = latest;
    send(latest);
  };
}

/** Resolves after the first frame. Frames only exist in memory and stop when the returned function is called. */
async function capture(env: Record<string, string>, send: (jpeg: Buffer) => void): Promise<() => Promise<void>> {
  const grabber = spawn("ffmpeg", ["-nostdin", "-loglevel", "quiet", "-f", "x11grab", "-draw_mouse", "0",
    "-framerate", String(VIEW.fps), "-video_size", `${VIEW.width}x${VIEW.height}`, "-i", env.DISPLAY,
    "-pix_fmt", "yuvj420p", "-q:v", "6", "-f", "mjpeg", "pipe:1"], { env, stdio: ["ignore", "pipe", "ignore"] });
  let live = true;
  const stop = () => {
    live = false;
    return terminate(grabber, "SIGKILL");
  };
  const started = new Promise<boolean>((resolve) => {
    const read = frameReader((jpeg) => { send(jpeg); resolve(true); });
    grabber.stdout.on("data", (chunk: Buffer) => {
      if (!live) return;
      try {
        read(chunk);
      } catch {
        // The receiver failed or a frame was too large.
        resolve(false);
        void stop();
      }
    });
    grabber.once("error", () => resolve(false));
    grabber.once("exit", () => resolve(false));
    setTimeout(() => resolve(false), 5_000).unref();
  });
  if (await started) return stop;
  await stop();
  throw new BrowserError("viewer_unavailable");
}
