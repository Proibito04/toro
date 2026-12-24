import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { createServer } from "node:https";
import { connect, type AddressInfo } from "node:net";
import { join } from "node:path";
import { chromium, type Browser } from "playwright";

export const API_KEY = "fixture-owner-key";
export const PRIVATE_URL = "https://toro.fixture.test";

/** What Tailscale Serve or Caddy on the same machine adds. */
export const PROXY = { host: "toro.fixture.test", "x-forwarded-proto": "https", "x-forwarded-for": "100.101.102.103" };
export const HEADERS = { ...PROXY, authorization: `Bearer ${API_KEY}` };

const cleanup: Array<() => unknown> = [];
export async function cleanUp(): Promise<void> {
  for (const undo of cleanup.splice(0).reverse()) await undo();
}
export const later = (undo: () => unknown) => void cleanup.push(undo);

/** The owner's own browser and the private HTTPS address in front of Toro. */
export const missing = [
  ...(spawnSync("openssl", ["version"]).status === 0 ? [] : ["openssl"]),
  ...(existsSync(chromium.executablePath()) ? [] : ["Playwright Chromium"]),
];
if (missing.length) console.warn(`Skipping the owner page tests. Missing: ${missing.join(", ")}`);

export const HOST = "toro.fixture.test";
export interface Tls { key: Buffer; cert: Buffer }

/** Made for one test run and thrown away with `root`. */
export function certificate(root: string): Tls {
  const [key, cert] = [join(root, "key.pem"), join(root, "cert.pem")];
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
    "-subj", `/CN=${HOST}`, "-addext", `subjectAltName=DNS:${HOST}`, "-keyout", key, "-out", cert], { stdio: "ignore" });
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

/** Headless and without the owner's session: no display, no D-Bus, no personal profile. */
export const launch = (root: string): Promise<Browser> => chromium.launch({
  channel: "chromium", headless: true, args: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1, MAP * ~NOTFOUND`],
  env: { HOME: root, PATH: process.env.PATH ?? "", LANG: "C.UTF-8", DBUS_SESSION_BUS_ADDRESS: "disabled:" },
});

/** HTTPS on this machine in front of plain HTTP, like Tailscale Serve. It says who is behind it. */
export async function proxy(tls: Tls) {
  let target = 0;
  const forward = (req: IncomingMessage) => ({ ...req.headers, "x-forwarded-for": "100.101.102.103", "x-forwarded-proto": "https" });
  const server = createServer(tls, (req, res) => {
    const upstream = httpRequest({ host: "127.0.0.1", port: target, method: req.method, path: req.url, headers: forward(req) }, (answer) => {
      res.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  server.on("upgrade", (req: IncomingMessage, socket, head: Buffer) => {
    const upstream = connect(target, "127.0.0.1", () => {
      const lines = Object.entries(forward(req)).map(([name, value]) => `${name}: ${String(value)}`);
      upstream.write(`${req.method} ${req.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
      upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    for (const end of [socket, upstream]) end.on("error", () => { socket.destroy(); upstream.destroy(); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  later(() => { server.closeAllConnections(); server.close(); });
  return { url: `https://${HOST}:${(server.address() as AddressInfo).port}`, to: (port: number) => { target = port; } };
}
