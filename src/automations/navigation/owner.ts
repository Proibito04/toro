import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ToroDatabase } from "../../db/client.js";
import { forgetProfile } from "../browser/profile.js";
import type { BrowserFactory, Controls } from "../contracts.js";
import { PrivateAccess } from "../login/access.js";
import { maskAccount } from "../login/index.js";
import { browserPlan } from "../workflow/browser-scope.js";
import type { SiteRegistry } from "../shared/sites.js";
import { accountKey, allowance, NavigationBudget, NavigationStop } from "./budget.js";
import type { BrowserChat } from "./chat.js";
import type { SupportProcedures } from "./procedures.js";
import type { Teaching } from "./teaching.js";

export interface SiteAccountRef {
  siteId: string;
  account: string;
}

export interface OwnerServices {
  controls: Controls;
  database: ToroDatabase;
  budget: NavigationBudget;
  root: string;
  teaching: Teaching;
  chat?: BrowserChat;
  procedures?: SupportProcedures;
  learning?: { command(action: string, input: unknown): unknown };
  sites?: SiteRegistry;
  factory?: BrowserFactory;
  stopAccount?: (siteId: string, account: string) => Promise<void>;
}

/** Extracts `(siteId, account)` from automation parameters when present. */
export function siteAccountOf(parameters: Record<string, unknown>): SiteAccountRef | null {
  if (Object.hasOwn(parameters, "checklist")) {
    const plan = browserPlan(parameters);
    return plan && { siteId: plan.siteId, account: plan.account };
  }
  const siteId = typeof parameters.siteId === "string"
    ? parameters.siteId
    : typeof parameters.provider === "string"
      ? parameters.provider
      : null;
  const account = typeof parameters.account === "string" ? parameters.account : null;
  if (!siteId?.trim() || !account?.trim()) return null;
  return { siteId, account };
}

export function verifiedAccount(database: ToroDatabase, ref: SiteAccountRef) {
  database.sqlite
    .prepare(
      `INSERT INTO browser_accounts VALUES(?,?)
    ON CONFLICT(scope) DO UPDATE SET verified_at=excluded.verified_at`,
    )
    .run(accountKey(ref.siteId, ref.account), Date.now());
}

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const base = z.object({ automationId: id, revision: z.number().int().positive() });
const request = z.discriminatedUnion("op", [
  z.object({ op: z.literal("list") }).strict(),
  base.extend({ op: z.literal("check") }).strict(),
  base
    .extend({ op: z.literal("start"), mode: z.enum(["teach", "learn"]), selection: z.enum(["latest", "requested"]) })
    .strict(),
  base.extend({ op: z.literal("forget"), confirmed: z.literal(true) }).strict(),
  base.extend({ op: z.literal("enable_repair"), confirmed: z.literal(true) }).strict(),
  z.object({ op: z.literal("usage"), runId: id }).strict(),
  z.object({ op: z.literal("demo"), runId: id }).strict(),
  z
    .object({ op: z.literal("extend"), runId: id, expectedCount: z.number().int().nonnegative(), addition: allowance })
    .strict(),
  z.object({ op: z.literal("workflow"), action: z.string().regex(/^[a-zA-Z_-]{1,40}$/), input: z.unknown() }).strict(),
  z.object({ op: z.literal("teach"), runId: id, input: z.unknown() }).strict(),
  z.object({ op: z.literal("preview_task"), runId: id }).strict(),
  z
    .object({
      op: z.literal("save_task"),
      runId: id,
      review: z.string().regex(/^[a-f0-9]{64}$/),
      version: z.number().int().positive().nullable().optional(),
      confirmed: z.literal(true),
    })
    .strict(),
  z.object({ op: z.literal("reject_task"), id: z.string().uuid() }).strict(),
  z.object({ op: z.literal("accept_task"), id: z.string().uuid() }).strict(),
]);

export function registerNavigation(app: FastifyInstance, svc: OwnerServices, key: string, url: string) {
  const { controls, database, budget, root, teaching, learning, chat } = svc;
  const db = database.sqlite;
  const access = new PrivateAccess(key, url);
  const privateHeaders = {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy":
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  };
  app.post(
    "/api/browser-owner",
    {
      bodyLimit: 16 * 1024,
      onRequest: async (req, reply) => {
        for (const name of ["Origin", "Headers", "Methods"]) reply.removeHeader("Access-Control-Allow-" + name);
        reply.headers(privateHeaders);
        const refusal = access.refuse(req.raw);
        if (refusal) return reply.code(refusal.status).send({ error: refusal.error });
        if (!req.headers["content-type"]?.startsWith("application/json")) return reply.code(415).send();
      },
      errorHandler(error, _req, reply) {
        const status = error instanceof z.ZodError ? 400 : 409;
        void reply.code(status).send({ error: "Operazione non disponibile. Aggiorna i dati e riprova." });
      },
    },
    async (req) => {
      const body = request.parse(req.body);
      if (body.op === "list") {
        const accounts = learning
          ? controls
              .list()
              .filter((a) => !a.retired && a.handler !== "heartbeat" && a.handler !== "browser_task")
              .flatMap((a) => {
                const ref = siteAccountOf(a.parameters);
                if (!ref) return [];
                const scope = accountKey(ref.siteId, ref.account);
                const verifiedAt =
                  db.prepare("SELECT verified_at FROM browser_accounts WHERE scope=?").pluck().get(scope) ?? null;
                return [
                  {
                    automationId: a.id,
                    revision: a.revision,
                    name: a.name,
                    provider: ref.siteId,
                    maskedAccount: maskAccount(ref.account),
                    verifiedAt,
                    suspended: budget.suspended(scope),
                    runs: controls
                      .history(a.id)
                      .slice(0, 10)
                      .map((r) => ({
                        id: r.id,
                        status: r.status,
                        step: r.step,
                        result: r.result,
                        demo: teaching.view(r.id),
                        usage: budget.usage(r.id),
                      })),
                  },
                ];
              })
          : [];
        const taskStops = chat
          ? (
              db
                .prepare(
                  `SELECT t.run_id AS id, r.status
        FROM automation_tasks t JOIN automation_runs r ON r.id=t.run_id JOIN browser_budgets b ON b.run_id=t.run_id
        WHERE r.status='review' ORDER BY r.updated_at DESC LIMIT 50`,
                )
                .all() as { id: string; status: string }[]
            )
              .map((row) => ({ ...row, usage: budget.usage(row.id) }))
              .filter((row) => row.usage?.stop)
          : [];
        return {
          accounts,
          taskStops,
          proposals: chat?.proposals() ?? [],
          workflows: learning?.command("list", {}) ?? [],
          candidates: learning?.command("review", {}) ?? [],
        };
      }
      if (body.op === "preview_task" && svc.procedures) return svc.procedures.preview(body.runId);
      if (body.op === "save_task" && svc.procedures)
        return svc.procedures.approve(body.runId, body.review, body.version);
      if (body.op === "reject_task" && chat) return chat.reject(body.id);
      if (body.op === "accept_task" && chat) return chat.accept(body.id);
      if (body.op === "usage") return { usage: budget.usage(body.runId) };
      if (body.op === "demo") return { demo: teaching.view(body.runId) };
      if (body.op === "extend") {
        return db
          .transaction(() => {
            const run = controls.inspectRun?.(body.runId).run;
            if (run?.status !== "review") throw new NavigationStop("blocked");
            const usage = budget.extend(run.id, body.expectedCount, body.addition);
            controls.retry(run.id);
            budget.resolve(run.id);
            return { usage };
          })
          .immediate();
      }
      if (!learning) throw new NavigationStop("blocked");
      if (body.op === "workflow") return { result: await learning.command(body.action, body.input) };
      if (body.op === "teach") return { demo: await teaching.control(body.runId, body.input) };
      if (!("automationId" in body)) throw new NavigationStop("blocked");
      const config = controls.inspect(body.automationId).config;
      const ref = siteAccountOf(config.parameters);
      if (config.revision !== body.revision || config.retired || !ref) throw new NavigationStop("blocked");
      const scope = accountKey(ref.siteId, ref.account);
      if (body.op === "start") {
        return db
          .transaction(() => {
            learning.command(body.mode, { automationId: config.id, selection: body.selection });
            return { runId: controls.submit(config.id, config.revision, false).id };
          })
          .immediate();
      }
      if (body.op === "enable_repair") {
        budget.repair(scope, "owner-" + crypto.randomUUID(), true);
        return { enabled: true };
      }
      if (body.op === "check") {
        if (!svc.factory || !svc.sites) throw new NavigationStop("blocked");
        const site = svc.sites.sessionConfig(ref.siteId, ref.account);
        const session = await svc.factory(site, AbortSignal.timeout(90_000));
        try {
          const status = await session.check();
          if (status === "signed_in") verifiedAccount(database, ref);
          return { status };
        } finally {
          await session.close();
        }
      }
      // Cancel only live, unfinished work for this site/account, under its ledger fence.
      const affected = db
        .prepare(
          `SELECT r.id, v.parameters_json AS parameters FROM automation_runs r JOIN automation_revisions v
      ON r.automation_id=v.automation_id AND r.revision=v.revision
      WHERE r.status IN ('queued','running','waiting_for_login') AND r.preview=0`,
        )
        .all() as { id: string; parameters: string }[];
      for (const row of affected) {
        const scope = siteAccountOf(JSON.parse(row.parameters));
        if (scope?.siteId === ref.siteId && scope.account === ref.account) controls.cancel(row.id);
      }
      await svc.stopAccount?.(ref.siteId, ref.account);
      await forgetProfile(join(root, "profiles"), ref.siteId, ref.account);
      db.prepare("DELETE FROM browser_accounts WHERE scope=?").run(scope);
      return { forgotten: true };
    },
  );
}
