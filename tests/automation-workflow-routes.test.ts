import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerWorkflowRoutes } from "../src/api/workflows.routes.js";
import { AutomationStore } from "../src/automations/store.js";
import { WorkflowEngine } from "../src/automations/workflow/engine.js";
import { WorkflowRecoveryStore } from "../src/automations/workflow/recovery.js";
import { WorkflowStudio } from "../src/automations/workflow/studio.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import type { Logger } from "../src/utils/logger.js";

const base = "/api/automations/workflows";
const headers = { authorization: "owner" };
const definition = { name: "Quick check", trigger: { kind: "manual" }, checklist: [{ id: "wait", action: "control.wait", seconds: 2 }] };

describe("Owner workflow routes", () => {
  let db: ToroDatabase;
  let studio: WorkflowStudio;
  let app: FastifyInstance;
  const warn = vi.fn();

  beforeEach(async () => {
    db = createDatabase(":memory:");
    const store = new AutomationStore(db);
    const engine = new WorkflowEngine({ store, recovery: new WorkflowRecoveryStore(db.sqlite), services: {} });
    studio = new WorkflowStudio(db, store, engine);
    app = Fastify();
    registerWorkflowRoutes(app, studio, {
      logger: { warn } as unknown as Logger,
      async requireOwner(request, reply) {
        if (request.headers.authorization !== headers.authorization) {
          await reply.code(403).send({ error: "Owner only" });
        }
      },
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
    vi.restoreAllMocks();
    warn.mockClear();
  });

  it("authenticates every endpoint before parsing and sends no-store even on denied requests", async () => {
    const paths = {
      GET: ["/catalog", "/drafts", "/drafts/id", "/auto/versions"],
      POST: ["/drafts", "/drafts/id/discard", "/assist", "/validate", "/drafts/id/simulate", "/drafts/id/publish"],
    };
    for (const method of ["GET", "POST"] as const) {
      for (const path of paths[method]) {
        const response = await app.inject({
          method, url: base + path,
          ...(method === "POST" && { headers: { "content-type": "application/json" }, payload: "{malformed" }),
        });
        expect(response.statusCode).toBe(403);
        expect(response.headers["cache-control"]).toBe("no-store");
      }
    }
    expect(studio.list()).toEqual([]);
  });

  it("uses the same persisted drafts and one-time reviews on REST and in-process clients", async () => {
    const get = (path: string) => app.inject({ method: "GET", headers, url: base + path });
    const post = (path: string, payload: object) => app.inject({ method: "POST", headers, url: base + path, payload });
    const catalog = await get("/catalog");
    expect(catalog.headers["cache-control"]).toBe("no-store");
    expect(catalog.json().actions).toContainEqual(expect.objectContaining({ id: "ai.filter", available: false }));
    expect((await post("/assist", { definition, message: "Help" })).statusCode).toBe(409);
    expect((await post("/validate", { definition })).json().valid).toBe(true);
    const saved = await post("/drafts", { definition });
    expect(saved.statusCode).toBe(200);
    expect(saved.headers["cache-control"]).toBe("no-store");
    const { id, revision } = saved.json();
    expect((await get("/drafts")).json()).toEqual([studio.get(id)]);
    const preview = await post(`/drafts/${id}/simulate`, { revision });
    expect(preview.json().simulation.valid).toBe(true);
    const approval = { revision, reviewId: preview.json().reviewId };
    expect((await get(`/drafts/${id}`)).json()).not.toHaveProperty("reviewId");
    expect((await post(`/drafts/${id}/publish`, { ...approval, definition: { ...definition, name: "Injected" } })).statusCode).toBe(400);
    const active = await post(`/drafts/${id}/publish`, approval);
    expect(active.json()).toMatchObject({ name: definition.name, enabled: true, mode: "live" });
    expect((await get(`/${active.json().id}/versions`)).json()).toEqual(studio.versions(active.json().id));
    expect((await post(`/drafts/${id}/publish`, approval)).statusCode).toBe(409);
    expect((await get(`/drafts/${id}`)).statusCode).toBe(404);

    const other = studio.save({ definition });
    const stale = await post(`/drafts/${other.id}/discard`, { revision: 2 });
    expect(stale.statusCode).toBe(409);
    expect(stale.headers["cache-control"]).toBe("no-store");
    expect((await post(`/drafts/${other.id}/discard`, { revision: 1 })).json()).toEqual({ ok: true });
    expect(studio.list()).toEqual([]);
  });

  it("keeps request data and internal exceptions out of error responses and logs", async () => {
    const secret = "private-payload-for-log-test";
    const unsafe = await app.inject({
      method: "POST", headers, url: base + "/drafts",
      payload: { definition: { ...definition, parameters: { password: secret } } },
    });
    expect(unsafe.statusCode).toBe(400);
    const malformed = await app.inject({
      method: "POST", url: base + "/assist", headers: { ...headers, "content-type": "application/json" }, payload: `{"${secret}"`,
    });
    expect(malformed.statusCode).toBe(400);
    vi.spyOn(studio, "get").mockImplementation(() => { throw new Error(secret); });
    const unexpected = await app.inject({ method: "GET", headers, url: base + "/drafts/" + secret });
    expect(unexpected.statusCode).toBe(500);
    for (const response of [unsafe, malformed, unexpected]) {
      expect(response.body).not.toContain(secret);
      expect(response.headers["cache-control"]).toBe("no-store");
    }
    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
  });
});
