import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { request } from "node:https";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { chromium, type BrowserContext, type Page } from "playwright";
import { expect, vi } from "vitest";
import { WebSocket as NodeWebSocket } from "ws";
import { dashboardSessions } from "../src/api/dashboard-session.js";
import { VIEW } from "../src/automations/browser/index.js";
import { chromiumEnvironment } from "../src/automations/browser/sandbox.js";
import { SiteSession } from "../src/automations/browser/session.js";
import type { ViewerInput } from "../src/automations/contracts.js";
import { createAutomationRuntime } from "../src/automations/runtime.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { EmailService } from "../src/services/email.service.js";
import { JobTrackerService } from "../src/services/job-tracker.service.js";
import { createLogger } from "../src/utils/logger.js";
import { closers, root } from "./automation-browser-live.js";
import {
  prepareTestSiteHandler,
  SITE_ID,
  SITE_LOGIN,
  sitePdf,
  startSiteFixture,
} from "./automation-site-fixture.js";

/** The private HTTPS address with a certificate made for the test. */
export function certificate() {
  const key = join(root, "key.pem");
  const cert = join(root, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
    "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
    "-keyout", key, "-out", cert], { stdio: "ignore" });
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

export const secureApp = (tls: ReturnType<typeof certificate>) => Fastify({ https: tls }) as unknown as FastifyInstance;

/** The network between the PC and Toro. Its port is the private address, and the test can cut it. */
export async function wire() {
  let target = 0;
  let cut = false;
  const open = new Set<Socket>();
  const server = createServer((near) => {
    if (cut || !target) return void near.destroy();
    const far = connect(target, "127.0.0.1");
    for (const [one, other] of [[near, far], [far, near]]) {
      open.add(one);
      one.on("error", () => undefined);
      one.on("close", () => {
        open.delete(one);
        other.destroy();
      });
      one.pipe(other);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const drop = () => {
    for (const socket of open) socket.destroy();
  };
  closers.push(() => new Promise((resolve) => {
    server.close(resolve);
    drop();
  }));
  return {
    origin: `https://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async lead(app: FastifyInstance) {
      await app.listen({ host: "127.0.0.1", port: 0 });
      target = (app.server.address() as AddressInfo).port;
    },
    cut() {
      cut = true;
      drop();
    },
    mend() {
      cut = false;
    },
  };
}

/** The owner's PC: a real Chromium with a new profile, its own home and no display of this machine. */
export async function computer(name = "pc"): Promise<BrowserContext & { profile: string }> {
  const profile = join(root, name);
  const home = join(root, `${name}-home`);
  mkdirSync(home, { recursive: true });
  const context = await chromium.launchPersistentContext(profile, {
    channel: "chromium", headless: true, chromiumSandbox: true, ignoreHTTPSErrors: true, locale: "it-IT",
    viewport: { width: 1280, height: 900 }, env: chromiumEnvironment({ HOME: home, PATH: process.env.PATH ?? "", LANG: "C.UTF-8" }),
  });
  closers.push(() => context.close().catch(() => undefined));
  return Object.assign(context, { profile });
}

/** Toro's own daemon parts with the neutral test site, a mocked approval notification and no messaging. */
export async function daemon(net: Awaited<ReturnType<typeof wire>>, tls: ReturnType<typeof certificate>, hold?: () => Promise<void>) {
  const calls: string[] = [];
  const docPdf = sitePdf();
  const siteServer = await startSiteFixture(docPdf, (req, res) => {
    calls.push(`${req.method} ${req.url}`);
    if (hold && req.url === "/document.pdf") {
      const wait = hold;
      hold = undefined;
      void wait().then(() => res.writeHead(200, { "Content-Type": "application/pdf" }).end(docPdf));
      return true;
    }
    return false;
  });
  const config = loadConfig({
    TORO_DB_PATH: join(root, "toro.db"), TORO_AUTOMATIONS_ENABLED: "true", TORO_AUTOMATION_BROWSER: "true",
    TORO_AUTOMATION_LEARNING: "false", TORO_PRIVATE_URL: net.origin, TORO_API_KEY: "owner-key-marker", TORO_AUTOMATION_DIR: join(root, "private"),
  });
  const logs: string[] = [];
  const logger = createLogger("trace", { write: (line: string) => void logs.push(line) });
  const database = createDatabase(config.resolvedDbPath);
  const approvals = new ApprovalService(database);
  const emailService = new EmailService(database, approvals, logger);
  const send = vi.fn();
  const card = vi.fn(async () => {});
  approvals.registerHandler("send_whatsapp_message", send);
  const testSite = prepareTestSiteHandler({
    database,
    archiveRoot: join(root, "private", "archive"),
    useLearning: false,
  });
  let runtime: Awaited<ReturnType<typeof createAutomationRuntime>>;
  try {
    runtime = await createAutomationRuntime(
      { database, approvalService: approvals, emailService, config, logger, whatsAppReady: () => false },
      new JobTrackerService(),
    );
  } catch (error) {
    testSite.restore();
    await siteServer.close();
    throw error;
  }
  testSite.bind(runtime, siteServer.origin);
  const app = secureApp(tls);
  // The dashboard mounts its session first, before any of the automation routes.
  dashboardSessions(app, config.TORO_API_KEY!, net.origin);
  // Same HTTPS origin as the dashboard, without relying on a previously built frontend.
  app.get("/harness", (_req, reply) => reply.type("text/html").send("<!doctype html><title>Toro</title>"));
  runtime.register(app, { notifyApproval: card });
  await net.lead(app);
  runtime.start();
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= (async () => {
    await runtime.stop();
    await siteServer.close();
    await app.close();
    database.close();
  })();
  closers.push(stop);

  const { controls } = runtime;
  return {
    app, runtime, controls, database, config, approvals, send, card, calls, logs, stop,
    downloads: () => calls.filter((call) => call === "GET /document.pdf").length,
    /** A site sync run that needs sign-in. Resolves once it waits for its owner. */
    async sync() {
      const draft = controls.create({
        name: "Test document sync", handler: "site_doc", mode: "live", trigger: { kind: "manual" },
        parameters: { siteId: SITE_ID, account: "DEMO-001", recipient: "390000000001@s.whatsapp.net" },
      });
      controls.change(draft.id, 1, "resume");
      const { id } = controls.submit(draft.id, 1, false);
      await vi.waitFor(() => expect(runtime.logins!.list()).toMatchObject([{ runId: id }]), 15_000);
      return { id, run: () => controls.inspect(draft.id).last! };
    },
    /** The phone, with the headers the Android app sends. */
    phone(runId: string, deviceId: string = randomUUID()) {
      const headers = { authorization: `Bearer ${config.TORO_API_KEY}` };
      const grant = () => new Promise<{ status: number; body: { grant: string } }>((resolve, reject) => {
        const req = request(`${net.origin}/api/automations/logins/${runId}/grant`, {
          ca: tls.cert, method: "POST", headers: { ...headers, "content-type": "application/json" },
        }, (res) => {
          let body = "";
          res.on("data", (chunk) => body += chunk);
          res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(body) }));
        });
        req.on("error", reject);
        req.end(JSON.stringify({ deviceId }));
      });
      return {
        grant,
        async open() {
          const { body } = await grant();
          const socket = new NodeWebSocket(`${net.origin.replace("https:", "wss:")}/api/automations/viewer`, {
            ca: tls.cert, headers: { ...headers, "x-toro-run": runId, "x-toro-device": deviceId, "x-toro-grant": body.grant },
          });
          closers.push(() => socket.terminate());
          const closed = once(socket, "close").then(([code]) => code as number);
          const [jpeg] = await once(socket, "message", { signal: AbortSignal.timeout(10_000) }) as [Buffer];
          expect(jpeg.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
          return { socket, closed, send: (...events: ViewerInput[]) => events.forEach((event) => socket.send(JSON.stringify(event))) };
        },
      };
    },
  };
}

export type Daemon = Awaited<ReturnType<typeof daemon>>;

/** What the test may look at inside the portal's browser: counts, input and the real page. */
export function spies() {
  const start = vi.spyOn(SiteSession.prototype, "start");
  const input = vi.spyOn(SiteSession.prototype, "input");
  const automate = vi.spyOn(SiteSession.prototype, "automate");
  closers.push(() => vi.restoreAllMocks());
  return {
    start, input, automate,
    page: () => (start.mock.instances.at(-1) as unknown as { page: Page }).page,
    typed: () => input.mock.calls.map(([event]) => event),
  };
}

/** Browser APIs exercised over TLS. Keep credentials, event payloads and grants out of DOM, URLs and storage. */
export async function tab(pc: BrowserContext, origin: string) {
  const page = await pc.newPage();
  await page.goto(origin + "/harness");
  const session = "/api/dashboard/session";
  const request = (url: string, method = "GET", data?: object, secret?: string) =>
    page.evaluate(async ({ url, method, data, secret }) => {
      const response = await fetch(url, {
        method, cache: "no-store",
        headers: {
          "X-Toro-Dashboard": "1",
          ...(secret && { authorization: "Bearer " + secret }),
          ...(data && { "content-type": "application/json" }),
        },
        body: data && JSON.stringify(data),
      });
      return { status: response.status, data: await response.json() };
    }, { url, method, data, secret });
  let choice: { runId: string; origin: string; maskedAccount: string; job: string; provider: string };
  let opening: string | undefined;
  const path = () => "/accessi/api/requests/" + choice.runId;
  const start = (claim: { runId: string; grant: string; opening: string }) => page.evaluateHandle((claim) => {
    const socket = new WebSocket("wss://" + location.host + "/accessi/viewer");
    const state = { socket, frames: 0, closed: 0 };
    socket.binaryType = "arraybuffer";
    socket.onopen = () => socket.send(JSON.stringify(claim));
    socket.onmessage = ({ data }) => {
      const jpeg = new Uint8Array(data);
      if (jpeg[0] === 255 && jpeg[1] === 216) state.frames++;
    };
    socket.onclose = ({ code }) => { state.closed = code; };
    return state;
  }, claim);
  let stream: Awaited<ReturnType<typeof start>>;
  const send = (...events: ViewerInput[]) => stream.evaluate(({ socket }, events) => {
    for (const event of events) socket.send(JSON.stringify(event));
  }, events);
  const closed = (code: number) => expect.poll(() => stream.evaluate((s) => s.closed), { timeout: 15_000 }).toBe(code);
  const click = async (remote: Page, selector: string) => {
    const box = (await remote.locator(selector).boundingBox())!;
    const x = (box.x + box.width / 2) / VIEW.width;
    const y = (box.y + box.height / 2) / VIEW.height;
    await send({ type: "move", x, y }, { type: "tap", x, y });
  };
  return {
    page, request, send, closed, click,
    async login(secret: string) {
      expect((await request(session, "POST", undefined, secret)).data.signedIn).toBe(true);
    },
    logout: () => request(session, "DELETE"),
    signedIn: async () => (await request(session)).data.signedIn,
    async choose() {
      const { data } = await request("/accessi/api/requests");
      [choice] = data.items;
      expect(choice).toBeTruthy();
      return choice;
    },
    async open(reconnect = false) {
      const { data } = await request(path() + "/open", "POST", { origin: choice.origin, ...(reconnect && { opening }) });
      expect(data.grant).toBeTruthy();
      opening = data.opening;
      stream = await start({ runId: choice.runId, grant: data.grant, opening: data.opening });
      await expect.poll(() => stream.evaluate((s) => s.frames), { timeout: 10_000 }).toBeGreaterThan(0);
    },
    close: () => stream.evaluate(({ socket }) => socket.close(1000)),
    progress: async () => (await request(path())).data,
    cancel: (confirmed: boolean) => request(path() + "/cancel", "POST", { confirmed }),
    async credentials(remote: Page, user: string = SITE_LOGIN.user) {
      await click(remote, "input[name=user]");
      await send({ type: "text", text: user }, { type: "key", key: "Tab" },
        { type: "text", text: SITE_LOGIN.password }, { type: "key", key: "Enter" });
      await remote.waitForURL("**/mfa", { timeout: 8_000 });
      await remote.locator("input[name=code]:focus").waitFor({ timeout: 5_000 });
    },
    secondFactor: () => send({ type: "text", text: SITE_LOGIN.code }, { type: "key", key: "Enter" }),
  };
}

export const files = (dir: string): string[] => existsSync(dir)
  ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)) : [];
export const pdfs = () => files(join(root, "private", "archive")).filter((file) => readFileSync(file).subarray(0, 5).toString() === "%PDF-");

/** Verifies the document was archived once and proposed for approval without sending any message. */
export async function finished(toro: Daemon, run: () => { status: string }) {
  await vi.waitFor(() => expect(run().status).toBe("waiting_for_approval"), 15_000);
  await vi.waitFor(() => expect(toro.card).toHaveBeenCalledTimes(1), 5_000);
  expect(pdfs()).toHaveLength(1);
  expect(toro.approvals.listPendingActions()).toHaveLength(1);
  expect(toro.send).not.toHaveBeenCalled();
}

export async function setup(hold?: () => Promise<void>) {
  const net = await wire();
  const tls = certificate();
  const watch = spies();
  const toro = await daemon(net, tls, hold);
  const pc = await computer();
  return { net, tls, watch, toro, pc };
}
