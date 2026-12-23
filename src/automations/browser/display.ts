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
export const VIEW = { width: 540, height: 960, fps: 15, maxFrameBytes: 1024 * 1024 } as const;

export interface Display {
  /** Everything a child process may know. Toro's keys and the owner's desktop session are left out. */
  env: Record<string, string>;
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
        return { env: own, stop: () => terminate(server, "SIGTERM") };
      }
      await sleep(20);
    }
    await terminate(server, "SIGTERM");
    if (server.pid === undefined) break;
  }
  throw new BrowserError("display_unavailable");
}
