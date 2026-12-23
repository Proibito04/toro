import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { expect, vi } from "vitest";
import { WebSocket } from "ws";
import { registerDesktop } from "../src/automations/login/desktop.js";
import { API_KEY, fixture, HEADERS, later, PRIVATE_URL, PROXY, serve, type Fixture } from "./automation-login-fixture.js";

export const SAME = { ...PROXY, origin: PRIVATE_URL };
export const SESSION = "/api/dashboard/session";

export interface Peer {
  socket: WebSocket;
  frames: Buffer[];
  closed: Promise<[number, string]>;
  send(event: unknown): void;
}

/** Resolves with the open socket, or with the HTTP status that refused it. */
export async function dial(app: FastifyInstance, path: string, headers: Record<string, string>): Promise<Peer | number> {
  if (!app.server.listening) await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as AddressInfo;
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
  later(() => socket.terminate());
  const frames: Buffer[] = [];
  socket.on("message", (data) => frames.push(data as Buffer));
  const closed = new Promise<[number, string]>((resolve) => {
    socket.on("close", (code, reason) => resolve([code, reason.toString()]));
  });
  return new Promise((resolve, reject) => {
    socket.on("open", () => resolve({ socket, frames, closed, send: (event) => socket.send(JSON.stringify(event)) }));
    socket.on("unexpected-response", (req, res) => {
      resolve(res.statusCode!);
      req.destroy();
    });
    socket.on("error", reject);
  });
}

export interface Opened {
  grant: string;
  opening: string;
  origin: string;
  expiresAt: string;
}

/** Desktop access beside the phone's routes, in front of fake browsers. */
export function desk(f: Fixture = fixture(), url = PRIVATE_URL) {
  const state = { on: true };
  const app = Fastify();
  const access = registerDesktop(app, API_KEY, f.broker, url, () => state.on);
  const phone = serve(f, app);
  const ask = (method: "GET" | "POST", path: string, payload?: object, headers: Record<string, string> = SAME) =>
    app.inject({ method, url: `/accessi${path}`, headers, ...(payload && { payload }) });

  const login = async (previous?: string) => {
    const answer = await app.inject({ method: "POST", url: SESSION,
      headers: { ...SAME, ...HEADERS, ...(previous && { cookie: previous }) } });
    expect(answer.statusCode).toBe(200);
    const cookie = String(answer.headers["set-cookie"]).split(";")[0];
    const headers = { ...SAME, cookie, "x-toro-dashboard": "1" };
    const get = (path: string) => ask("GET", `/api${path}`, undefined, { ...PROXY, cookie });
    const post = (path: string, body: object = {}) => ask("POST", `/api${path}`, body, headers);
    const socket = () => dial(app, "/accessi/viewer", { ...SAME, cookie });
    const open = async (runId: string, origin = "https://portal.fixture.test", opening?: string) =>
      (await post(`/requests/${runId}/open`, { origin, ...(opening && { opening }) })).json() as Opened;
    const redeem = async (runId: string, { grant, opening }: Opened) => {
      const peer = await socket() as Peer;
      peer.send({ runId, opening, grant });
      return peer;
    };
    return {
      cookie, headers, get, post, socket, open, redeem,
      status: () => app.inject({ method: "GET", url: SESSION, headers }),
      logout: () => app.inject({ method: "DELETE", url: SESSION, headers }),
      async view(runId: string, origin?: string, opening?: string) {
        const grant = await open(runId, origin, opening);
        const peer = await redeem(runId, grant);
        await vi.waitFor(() => expect(peer.frames.length).toBeGreaterThan(0));
        return { ...peer, opening: grant.opening };
      },
    };
  };

  const dialPhone = (runId: string, grant: string, deviceId: string) => dial(app, "/api/automations/viewer",
    { ...HEADERS, "x-toro-device": deviceId, "x-toro-grant": grant, "x-toro-run": runId });
  const viewOnPhone = async (runId: string, deviceId: string) => {
    const { grant } = (await phone.grant(runId, deviceId)).json() as { grant: string };
    const peer = await dialPhone(runId, grant, deviceId) as Peer;
    await vi.waitFor(() => expect(peer.frames.length).toBeGreaterThan(0));
    return peer;
  };
  return { ...f, f, app, access, state, phone, ask, login, dialPhone, viewOnPhone, tick: f.tick };
}

/** A run waiting for its sign-in and an authenticated PC that has seen the list. */
export async function waiting() {
  const d = desk();
  d.store.add("a");
  await d.f.work("a");
  await d.tick();
  const pc = await d.login();
  expect((await pc.get("/requests")).json().items).toHaveLength(1);
  return { ...d, pc, browser: d.browsers[0] };
}
