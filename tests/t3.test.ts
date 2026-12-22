import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerT3Routes } from "../src/api/t3.routes.js";
import { loadConfig } from "../src/config/env.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { ProjectService } from "../src/services/project.service.js";
import { ServiceStatusService, type ServiceStatusDeps } from "../src/services/service-status.service.js";
import { createT3Service, type T3Service } from "../src/services/t3/t3.service.js";
import { buildT3Tools } from "../src/tools/t3.tools.js";
import type { ToolExecutionContext } from "../src/tools/registry.js";

const URL_T3 = "http://127.0.0.1:3773";
const LONG_ID = `mcp:launch:${"a".repeat(120)}`;

/** Follows the rules seen on a real T3 0.1.17: routing headers, one project per folder, 401 after a revoke. */
class FakeT3 {
  projects: Array<{ id: string; title: string; workspaceRoot: string }> = [];
  threads: Array<Record<string, unknown>> = [];
  tokens = new Set<string>();
  calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  tokenDays = 30;
  down = false;
  private challenge = "";
  private access = "";
  private issued = 0;

  fetch: typeof fetch = async (input, init = {}) => {
    if (this.down) throw new TypeError("fetch failed");
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    expect(init.redirect).toBe("error");
    const json = (data: unknown, status = 200) => Response.json(data, { status });
    if (url.pathname === "/.well-known/t3/environment") return json({ environmentId: "env", serverVersion: "0.1.17" });
    if (url.pathname === "/oauth/mcp/register") return json({ client_id: "client" });
    if (url.pathname === "/oauth/mcp/decision") {
      const { authorization, decision } = JSON.parse(String(init.body));
      expect(authorization).toMatchObject({ resource: `${URL_T3}/mcp`, code_challenge_method: "S256" });
      if (decision.code !== "GOOD") return json({ _tag: "AuthMcpApprovalError", message: "That pairing code is not valid." }, 400);
      this.challenge = authorization.code_challenge;
      this.access = decision.access;
      return json({ redirectTo: `${authorization.redirect_uri}?code=c1&state=${authorization.state}` });
    }
    if (url.pathname === "/oauth/mcp/token") {
      const form = new URLSearchParams(String(init.body));
      expect(createHash("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(this.challenge);
      const token = `token-${++this.issued}`;
      this.tokens.add(token);
      return json({ access_token: token, expires_in: this.tokenDays * 86_400 });
    }
    if (url.pathname === "/oauth/mcp/revoke") {
      this.tokens.delete(new URLSearchParams(String(init.body)).get("token")!);
      return new Response(null, { status: 200 });
    }
    if (!this.tokens.has(headers.get("authorization")?.replace("Bearer ", "") ?? "")) return json({ error: "unauthorized" }, 401);
    const { id, method, params } = JSON.parse(String(init.body));
    if (headers.get("mcp-method") !== method || headers.get("mcp-name") !== params.name) {
      return json({ jsonrpc: "2.0", id, error: { code: -32020, message: "Mcp-Name header does not match request parameters" } }, 400);
    }
    this.calls.push({ tool: params.name, args: params.arguments });
    const outcome = this.run(params.name, params.arguments);
    const failed = "code" in outcome;
    const reply = {
      jsonrpc: "2.0", id,
      result: { content: [{ type: "text", text: JSON.stringify(outcome) }], isError: failed, ...(failed ? {} : { structuredContent: outcome }) },
    };
    // T3 may answer as a stream too
    return params.name === "t3_thread_read"
      ? new Response(`event: message\ndata: ${JSON.stringify(reply)}\n\n`, { headers: { "content-type": "text/event-stream" } })
      : json(reply);
  };

  private run(tool: string, args: Record<string, any>): Record<string, unknown> {
    if (tool === "t3_project_list") {
      const next = args.cursor + 1;
      return { projects: this.projects.slice(args.cursor, next), nextCursor: next < this.projects.length ? next : null };
    }
    if (tool === "t3_project_create") {
      if (this.access !== "full-access") return { code: "capability_denied", message: "Needs a full-access client." };
      if (this.projects.some((p) => p.workspaceRoot === args.workspaceRoot)) return { code: "invalid_request", message: "Already registered" };
      const project = { id: `p${this.projects.length + 1}`, title: args.title, workspaceRoot: args.workspaceRoot };
      this.projects.push(project);
      return project;
    }
    if (tool === "t3_thread_list") {
      const threads = this.threads.filter((t) => args.allProjects || t.projectId === args.projectId);
      return { threads, total: threads.length, nextCursor: null };
    }
    const thread = this.threads.find((t) => t.threadId === args.threadId);
    if (!thread) return { code: "thread_not_found", message: "Thread is no longer available." };
    return {
      thread: { ...thread, branch: "main", worktreePath: null, archived: false },
      items: [
        { position: 4, type: "assistant_message", text: "Done", textTruncated: false, updatedAt: "t2" },
        { position: 3, type: "user_message", text: "Fix it", textTruncated: false, updatedAt: "t1" },
      ],
      earlierPosition: 3,
    };
  }
}

const thread = (threadId: string, projectId: string, status = "running") => ({
  threadId, projectId, title: `Thread ${threadId.slice(0, 5)}`, status, providerInstanceId: "codex", model: "m",
  runtimeMode: "full-access", createdAt: "t0", updatedAt: "t2", internal: "not shown",
});

describe("T3 Code", () => {
  let dir: string;
  let db: ToroDatabase;
  let fake: FakeT3;
  let projects: ProjectService;
  let t3: T3Service;
  let sessionFile: string;
  const service = (env: Record<string, string> = {}) =>
    createT3Service(loadConfig({ TORO_DB_PATH: ":memory:", T3_URL: URL_T3, ...env }), projects, { sessionFile, fetchImpl: fake.fetch })!;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-t3-"));
    sessionFile = path.join(dir, "private", "session.json");
    for (const name of ["toro", "other", "study"]) fs.mkdirSync(path.join(dir, name));
    db = createDatabase(":memory:");
    projects = new ProjectService(db, "read-only");
    projects.registerProject({ slug: "toro", name: "Toro", rootPath: path.join(dir, "toro") });
    projects.registerProject({ slug: "other", rootPath: path.join(dir, "other") });
    fake = new FakeT3();
    fake.projects = [
      { id: "p1", title: "Study", workspaceRoot: path.join(dir, "study") },
      { id: "p2", title: "toro in T3", workspaceRoot: `${path.join(dir, "toro")}/` },
    ];
    fake.threads = [thread("one", "p1", "completed"), thread(LONG_ID, "p2")];
    t3 = service();
  });

  afterEach(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("signs in with a pairing code, keeps the token private and replaces it on renewal", async () => {
    await expect(t3.auth.signIn("BAD")).rejects.toThrow("That pairing code is not valid.");
    expect(fs.existsSync(sessionFile)).toBe(false);

    await t3.auth.signIn(" GOOD ");
    expect(fs.statSync(sessionFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(sessionFile)).mode & 0o777).toBe(0o700);
    expect(await t3.listProjects()).toHaveLength(3);

    await t3.auth.signIn("GOOD");
    expect([...fake.tokens]).toEqual(["token-2"]);
    expect(await t3.auth.signOut()).toBe(true);
    expect(fake.tokens.size).toBe(0);
    expect(t3.auth.session()).toBeNull();
  });

  it("never uses a sign-in that others can read, has expired or belongs to another server", async () => {
    await t3.auth.signIn("GOOD");
    expect(service({ T3_URL: "https://t3.example.test" }).auth.session()).toBeNull();
    fs.chmodSync(sessionFile, 0o644);
    expect(() => t3.auth.accessToken()).toThrow("damaged or readable by others");
    fs.chmodSync(sessionFile, 0o600);
    fs.writeFileSync(sessionFile, JSON.stringify({ url: URL_T3, accessToken: "token-1", expiresAt: "2020-01-01T00:00:00Z" }));
    const before = fake.calls.length;
    await expect(t3.listProjects()).rejects.toMatchObject({ kind: "signed_out", statusCode: 503 });
    expect(fake.calls).toHaveLength(before);
  });

  it("matches projects by folder and adds a missing one only once", async () => {
    await t3.auth.signIn("GOOD");
    expect((await t3.listProjects()).map((p) => [p.slug, p.name, p.t3ProjectId])).toEqual([
      [null, "Study", "p1"], ["toro", "Toro", "p2"], ["other", "other", null],
    ]);
    expect(await t3.linkProject("toro")).toMatchObject({ created: false, t3ProjectId: "p2" });
    expect(await t3.linkProject("other")).toMatchObject({ created: true, t3ProjectId: "p3" });
    expect(await t3.linkProject("other")).toMatchObject({ created: false, t3ProjectId: "p3" });
    await expect(t3.linkProject("nope")).rejects.toThrow("Project not found in Toro: nope");
  });

  it("reads threads live, whoever started them", async () => {
    await t3.auth.signIn("GOOD");
    const all = await t3.listThreads({ statuses: ["running"], title: " Thread " });
    expect(fake.calls.at(-1)?.args).toEqual({ allProjects: true, statuses: ["running"], titleContains: "Thread", limit: 20 });
    expect(all.threads.map((t) => [t.projectSlug, t.projectName, t.status])).toEqual([[null, "Study", "completed"], ["toro", "Toro", "running"]]);
    expect(all.threads[0]).not.toHaveProperty("internal");
    expect((await t3.listThreads({ projectSlug: "toro" })).total).toBe(1);
    // Known to Toro, not to T3
    expect(await t3.listThreads({ projectSlug: "other" })).toEqual({ threads: [], total: 0, nextCursor: null });

    fake.threads.push(thread("new", "p2"));
    expect((await t3.listThreads({ projectSlug: "toro" })).total).toBe(2);
    expect(await t3.getThread("one")).toMatchObject({
      messages: [{ from: "user", text: "Fix it" }, { from: "agent", text: "Done" }], earlierPosition: 3,
    });
  });

  it("serves the same data over REST, with clear error codes", async () => {
    const app = Fastify({ routerOptions: { maxParamLength: 500 } });
    registerT3Routes(app, t3);
    expect((await app.inject("/api/t3/status")).json()).toEqual({ url: URL_T3, signedIn: false });
    expect((await app.inject("/api/t3/projects")).statusCode).toBe(503);

    await t3.auth.signIn("GOOD");
    expect((await app.inject("/api/t3/status")).json()).toMatchObject({ signedIn: true, version: "0.1.17", projectCount: 2 });
    expect((await app.inject("/api/t3/status")).body).not.toContain("token-");
    expect((await app.inject("/api/t3/threads?projectSlug=toro&status=running,waiting&limit=5")).json().total).toBe(1);
    expect(fake.calls.at(-1)?.args).toMatchObject({ projectId: "p2", statuses: ["running", "waiting"], limit: 5 });
    expect((await app.inject(`/api/t3/threads/${encodeURIComponent(LONG_ID)}`)).json().threadId).toBe(LONG_ID);
    expect((await app.inject("/api/t3/threads/gone")).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/api/t3/projects/nope/link" })).statusCode).toBe(404);
    fake.down = true;
    expect((await app.inject("/api/t3/threads")).statusCode).toBe(503);
    await app.close();
  });

  it("keeps project mode inside its project", async () => {
    await t3.auth.signIn("GOOD");
    const tools = Object.fromEntries(buildT3Tools(t3).map((t) => [t.name, t]));
    const own = projects.getProjectBySlug("toro")!;
    const ctx: ToolExecutionContext = {
      source: "brain", createdPendingActions: [], spawnedCodexTasks: [], projectScope: { id: own.id, slug: own.slug, rootPath: own.rootPath },
    };
    expect(await tools.list_t3_threads.execute({}, ctx)).toMatchObject({ total: 1 });
    await expect(async () => tools.list_t3_threads.execute({ project_slug: "other" }, ctx)).rejects.toThrow("Project mode is active");
    expect(await tools.get_t3_thread.execute({ thread_id: LONG_ID }, ctx)).toMatchObject({ projectSlug: "toro" });
    await expect(tools.get_t3_thread.execute({ thread_id: "gone" }, ctx)).rejects.toThrow("T3 does not have this thread");
    await expect(tools.get_t3_thread.execute({ thread_id: "one" }, ctx)).rejects.toThrow('does not belong to project "toro"');
  });

  it("shows T3 in /status and asks for a renewal before the sign-in ends", async () => {
    const check = async (t3Service: T3Service | undefined) => {
      const checks = await new ServiceStatusService({
        config: loadConfig({ TORO_DB_PATH: ":memory:", WHATSAPP_ENABLED: "false" }),
        aiProvider: { healthCheck: async () => ({ ok: true, details: "" }) },
        codexLoggedIn: async () => true,
        emailService: { listAccounts: () => [] },
        telegramUserService: { getSessionString: () => null },
        t3Service,
      } as unknown as ServiceStatusDeps).check();
      return checks.find((c) => c.name === "T3 Code");
    };
    expect(await check(undefined)).toMatchObject({ state: "off" });
    expect(await check(t3)).toMatchObject({ state: "off" });
    await t3.auth.signIn("GOOD");
    expect(await check(t3)).toMatchObject({ state: "ok", detail: expect.stringMatching(/^0\.1\.17, 2 projects, signed in for (29|30) days$/) });
    fake.tokenDays = 3;
    await t3.auth.signIn("GOOD");
    expect(await check(t3)).toMatchObject({ state: "down", detail: expect.stringContaining("t3 connect") });
    fake.tokens.clear();
    expect(await check(t3)).toMatchObject({ state: "down", detail: expect.stringContaining("no longer accepts") });
    fake.down = true;
    expect(await check(t3)).toMatchObject({ state: "down", detail: `T3 is not running at ${URL_T3}` });
  });

  it("accepts only addresses that keep the sign-in private", () => {
    const url = (T3_URL: string) => loadConfig({ TORO_DB_PATH: ":memory:", T3_URL }).resolvedT3Url;
    expect(url("off")).toBeNull();
    expect(url("http://localhost:3773/")).toBe("http://localhost:3773");
    expect(url("https://t3.example.test/x")).toBe("https://t3.example.test");
    for (const bad of ["http://192.168.1.5:3773", "http://127.0.0.1.example.test", "ftp://127.0.0.1", "t3"]) expect(() => url(bad)).toThrow("T3_URL");
  });
});
