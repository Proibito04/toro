import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { request } from "node:https";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import Fastify from "fastify";
import { WebSocket } from "ws";
import { expect, test, vi } from "vitest";
import { SiteSession } from "../src/automations/browser/session.js";
import { createAutomationRuntime } from "../src/automations/runtime.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase } from "../src/db/client.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { EmailService } from "../src/services/email.service.js";
import { JobTrackerService } from "../src/services/job-tracker.service.js";
import { createLogger } from "../src/utils/logger.js";
import { closers, describeLive, root } from "./automation-browser-live.js";
import {
  prepareTestSiteHandler,
  SITE_ID,
  SITE_LOGIN,
  sitePdf,
  startSiteFixture,
} from "./automation-site-fixture.js";

describeLive("daemon handoff to a private Android-protocol viewer", () => {
  test.each([false, true])("MFA reconnect preserves one session and never approves delivery (temporary 503: %s)", async transient => {
    let requests = 0;
    const siteServer = await startSiteFixture(sitePdf(), (req, res) => {
      if (req.url !== "/document.pdf") return false;
      requests++;
      if (!transient || requests > 1) return false;
      res.writeHead(503).end();
      return true;
    });
    closers.push(() => siteServer.close());
    const key = join(root, "key.pem");
    const cert = join(root, "cert.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
      "-keyout", key, "-out", cert], { stdio: "ignore" });
    const ca = readFileSync(cert);
    const app = Fastify({ https: { key: readFileSync(key), cert: ca } });
    const config = loadConfig({
      TORO_DB_PATH: join(root, "toro.db"), TORO_AUTOMATIONS_ENABLED: "true", TORO_AUTOMATION_BROWSER: "true",
      TORO_PRIVATE_URL: "https://127.0.0.1", TORO_API_KEY: randomUUID(), TORO_AUTOMATION_DIR: join(root, "private"),
    });
    const database = createDatabase(config.resolvedDbPath);
    closers.push(() => database.close());
    const logger = createLogger("silent");
    const approvalService = new ApprovalService(database);
    const emailService = new EmailService(database, approvalService, logger);
    const send = vi.fn();
    const card = vi.fn(async () => {});
    approvalService.registerHandler("send_whatsapp_message", send);
    const testSite = prepareTestSiteHandler({
      database,
      archiveRoot: join(root, "private", "archive"),
      useLearning: false,
    });
    const runtime = await createAutomationRuntime({ database, approvalService, emailService, config, logger, whatsAppReady: () => false }, new JobTrackerService());
    testSite.bind(runtime, siteServer.origin);
    closers.push(() => app.close(), () => runtime.stop(), () => vi.restoreAllMocks());
    const launches = vi.spyOn(SiteSession.prototype, "start");
    const input = vi.spyOn(SiteSession.prototype, "input");
    const originalView = SiteSession.prototype.view;
    const steps: string[] = [];
    vi.spyOn(SiteSession.prototype, "view").mockImplementation(async function (this: SiteSession, send) {
      const stop = await originalView.call(this, send);
      return async () => { await stop(); steps.push("viewer_stopped"); };
    });
    const originalAutomate = SiteSession.prototype.automate;
    const downloads = vi.spyOn(SiteSession.prototype, "automate").mockImplementation(function (this: SiteSession, signal, work) {
      steps.push("download");
      return originalAutomate.call(this, signal, work);
    });
    runtime.register(app, { notifyApproval: card });
    const base = await app.listen({ host: "127.0.0.1", port: 0 });
    runtime.start();
    const { controls } = runtime;
    const draft = controls.create({
      name: "Synthetic portal", handler: "site_doc", mode: "live", trigger: { kind: "manual" },
      parameters: { siteId: SITE_ID, account: "DEMO-001", recipient: "390000000001@s.whatsapp.net" },
    });
    controls.change(draft.id, 1, "resume");
    const run = controls.submit(draft.id, 1, false);
    await vi.waitFor(() => expect(runtime.logins!.list()).toMatchObject([{ runId: run.id }]), 15_000);
    const other = controls.create({ name: "While waiting", handler: "heartbeat", trigger: { kind: "manual" } });
    controls.submit(other.id, 1, true);
    await vi.waitFor(() => expect(controls.inspect(other.id).last?.status).toBe("succeeded"), 5000);
    expect(controls.inspect(draft.id).last?.status).toBe("waiting_for_login");
    const deviceId = randomUUID();
    const headers = { host: "127.0.0.1", authorization: "Bearer " + config.TORO_API_KEY };
    const connect = async () => {
      const grant = await new Promise<string>((resolve, reject) => {
        const req = request(base + "/api/automations/logins/" + run.id + "/grant", {
          ca, method: "POST", headers: { ...headers, "content-type": "application/json" },
        }, res => {
          let body = "";
          res.on("data", chunk => body += chunk);
          res.on("end", () => res.statusCode === 200 ? resolve(JSON.parse(body).grant) : reject(Error("Grant " + res.statusCode)));
        });
        req.on("error", reject);
        req.end(JSON.stringify({ deviceId }));
      });
      const ws = new WebSocket(base.replace("https:", "wss:") + "/api/automations/viewer", {
        ca, headers: { ...headers, "x-toro-run": run.id, "x-toro-device": deviceId, "x-toro-grant": grant },
      });
      closers.push(() => ws.terminate());
      const [jpeg] = await once(ws, "message", { signal: AbortSignal.timeout(8000) });
      expect(jpeg.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
      return ws;
    };
    const first = await connect();
    for (const event of [{ type: "text", text: SITE_LOGIN.user }, { type: "key", key: "Tab" },
      { type: "text", text: SITE_LOGIN.password }, { type: "key", key: "Enter" }]) first.send(JSON.stringify(event));
    await vi.waitFor(() => expect(input).toHaveBeenCalledTimes(4), 5000);
    await sleep(500);
    first.close();
    await once(first, "close");
    expect(downloads).not.toHaveBeenCalled();
    const second = await connect();
    const closed = once(second, "close", { signal: AbortSignal.timeout(12000) });
    second.send(JSON.stringify({ type: "text", text: SITE_LOGIN.code }));
    second.send(JSON.stringify({ type: "key", key: "Enter" }));
    expect((await closed)[0]).toBe(1000);
    if (transient) {
      await vi.waitFor(() => expect(controls.inspect(draft.id).last).toMatchObject({
        status: "queued", result: "portal_unavailable",
      }), 10_000);
      expect(requests).toBe(1);
      expect(runtime.logins!.list()).toEqual([]);
      // Advance the persisted retry deadline without changing the browser clock.
      database.sqlite.prepare("UPDATE automation_dispatches SET available_at = ? WHERE run_id = ?")
        .run(new Date().toISOString(), run.id);
    }
    await vi.waitFor(() => expect(card).toHaveBeenCalledTimes(1), 10000);
    expect(runtime.logins!.list()).toEqual([]);
    expect(controls.inspect(draft.id).last).toMatchObject({ id: run.id, attempts: transient ? 3 : 2, status: "waiting_for_approval" });
    expect(steps).toEqual(["viewer_stopped", "viewer_stopped", "download", ...(transient ? ["download"] : [])]);
    expect(launches).toHaveBeenCalledOnce();
    expect(requests).toBe(transient ? 2 : 1);
    expect(downloads).toHaveBeenCalledTimes(requests);
    for (const session of downloads.mock.instances) expect(session).toBe(launches.mock.instances[0]);
    expect(approvalService.listPendingActions()).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
  });
});
