import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { dashboardSessions } from "../../api/dashboard-session.js";
import type { ToroDatabase } from "../../db/client.js";
import { PrivateAccess } from "../login/access.js";
import { VIEWER_CLOSE } from "../login/index.js";
import { FIELDS } from "../tasks/fields.js";
import type { BrowserTasks } from "../tasks/index.js";
import { TaskError, type Field, type TaskView } from "../tasks/types.js";
import { receipt, recordReceipt } from "./reconciliation.js";
import { ownerOrigin, stale, TaskScreens } from "./screen.js";

const BASE = "/api/browser-tasks";
/** Where M10 pauses, cancels and retries a run. Linked only if this server has it */
const MONITOR_PATH = "/attivita";
const LIST_LIMIT = 50;

/** Open work first, then the latest results. */
const LIST_COLUMNS = `r.id, r.created_at AS createdAt, r.updated_at AS updatedAt`;
const LIST_FROM = `FROM automation_runs r
  JOIN automation_revisions v ON v.automation_id = r.automation_id AND v.revision = r.revision`;
const CLOSED = `r.status IN ('succeeded', 'failed', 'cancelled', 'rejected', 'expired')`;
const LIST_ORDER = `ORDER BY ${CLOSED}, r.created_at DESC, r.rowid DESC`;
const LIST_SQL = `SELECT ${LIST_COLUMNS} ${LIST_FROM} WHERE v.handler = 'browser_task' ${LIST_ORDER} LIMIT ?`;
const PAGE_FROM = `${LIST_FROM}
  JOIN automation_tasks t ON t.run_id = r.id
  WHERE v.handler = 'browser_task'
    AND (@status = 'all' OR @status = CASE
      WHEN ${CLOSED} THEN 'closed'
      WHEN r.status IN ('review', 'uncertain') OR (r.status IN ('waiting_for_login', 'waiting_for_approval')
        AND json_extract(t.pending_json, '$.kind') <> 'browser') THEN 'waiting'
      ELSE 'active' END)
    AND (@search = '' OR instr(lower(t.goal), lower(@search)) OR instr(t.kind, lower(@search)) OR instr(lower(r.id), lower(@search)))`;
const pageRequest = z.object({
  page: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  size: z.number().int().min(1).max(LIST_LIMIT),
  search: z.string().trim().max(1024).default(""),
  status: z.enum(["all", "waiting", "active", "closed"]).default("all"),
}).strict();
interface ListRow { id: string; createdAt: string; updatedAt: string }

const revision = z.number().int().positive();
const empty = z.object({}).strict();
/** The engine reads each field by its own rules. This only bounds it */
const words = z.string().min(1).max(4_000);
const id = z.string().min(1).max(200);

/** What the owner may also do from a chat. None of it lets anything leave Toro. */
const response = z.discriminatedUnion("action", [
  z.object({
    revision, action: z.literal("answer"),
    input: z.union([
      z.object({ text: words }).strict(),
      z.object({
        values: z.record(z.string().regex(/^[\w.-]{1,64}$/), z.union([words, z.boolean()]))
          .refine((values) => Object.keys(values).length > 0 && Object.keys(values).length <= 40),
      }).strict(),
    ]),
  }).strict(),
  z.object({ revision, action: z.literal("choose"), input: z.object({ option: id }).strict() }).strict(),
  z.object({ revision, action: z.enum(["reject", "keep_draft", "returned"]), input: empty }).strict(),
]);

/** What only this surface may do: one reviewed thing per call. A list is refused, so there is no bulk approval. */
const decision = z.discriminatedUnion("action", [
  z.object({
    revision, action: z.literal("approve"),
    input: z.object({ effectId: id, hash: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
  }).strict(),
  z.object({ revision, action: z.literal("accept_review"), input: z.object({ checkpoint: id }).strict() }).strict(),
]);

const opening = z.object({ revision, origin: z.string().url().max(300) }).strict();

type Tasks = Pick<BrowserTasks, "inspect" | "respond" | "handoff" | "document">;

/** What the owner may correct in this kind of task, whether or not Toro is asking for it. */
const corrections = ({ kind }: TaskView): Field[] => Object.entries(FIELDS[kind]).map(([name, { label }]) =>
  name === "returnTrip" ? { name, label, type: "boolean" }
    : name === "amountBasis" ? { name, label, type: "choice", options: [{ id: "total", label: "Totale finale" }, { id: "fee", label: "Compenso prima di altre voci" }] }
      : { name, label, type: "text" });

/**
 * The dashboard authenticates the owner before delegating these requests. Direct API callers
 * need the owner's bearer key. Both paths enforce the private HTTPS address.
 */
export function registerTaskOwner(
  app: FastifyInstance, database: ToroDatabase, tasks: Tasks, apiKey: string, privateUrl: string,
): void {
  const access = new PrivateAccess(apiKey, privateUrl);
  const sessions = dashboardSessions(app, apiKey, privateUrl);
  const screens = new TaskScreens(tasks, sessions);
  screens.register(app, access);

  const protect = (reply: FastifyReply) => {
    // The API opens itself to every web page; this part does not
    for (const name of ["origin", "methods", "headers"]) reply.removeHeader(`Access-Control-Allow-${name}`);
    reply.removeHeader("Access-Control-Expose-Headers");
    reply.headers({
      "Cache-Control": "no-store",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });
  };

  const options = {
    bodyLimit: 128 * 1024,
    onRequest: async (req: FastifyRequest, reply: FastifyReply) => {
      protect(reply);
      const refusal = access.refuse(req.raw);
      if (refusal) return reply.code(refusal.status).send({ error: refusal.error });
      if (req.method === "POST" && !/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) {
        return reply.code(415).send({ error: "json_required" });
      }
    },
    // Own messages only: another error can quote the task or the page
    errorHandler: (error: unknown, _req: FastifyRequest, reply: FastifyReply) => {
      if (error instanceof TaskError) return void reply.code(error.statusCode).send({ error: "refused", message: error.message });
      const status = error instanceof z.ZodError ? 400 : (error as { statusCode?: number } | null)?.statusCode ?? 500;
      void reply.code(status).send(status < 500
        ? { error: "invalid_request", message: "Questa operazione non è possibile ora. Ricontrolla la richiesta." }
        : { error: "tasks_unavailable", message: "Toro non riesce a rispondere. Riprova tra poco." });
    },
  };
  type OneTask = { Params: { runId: string } };

  /** `screen` = the page the owner can open now, and its address to check first. */
  const present = (view: TaskView) => {
    const browser = screens.available(view);
    const origin = browser && ownerOrigin(browser);
    return {
      ...view, screen: origin ? { origin } : null, corrections: corrections(view),
      monitor: app.hasRoute({ method: "GET", url: MONITOR_PATH }) ? `${MONITOR_PATH}#${encodeURIComponent(view.runId)}` : null,
    };
  };

  const act = async (runId: string, seen: number, action: string, input: Record<string, unknown>) => {
    // A refused request must not take the page away from the owner
    if (tasks.inspect(runId).revision !== seen) throw stale();
    // The owner's hands off the page first: Toro never acts while their input can still arrive
    await screens.release(VIEWER_CLOSE.notWaiting, runId);
    return present(tasks.respond(runId, seen, action, input));
  };

  const summaries = (rows: ListRow[]) => rows.flatMap(({ id: runId, createdAt, updatedAt }) => {
    try {
      const { kind, goal, status, result, phase, summary, pending } = tasks.inspect(runId);
      return [{
        runId, kind, goal, status, result, phase, summary, createdAt, updatedAt,
        pending: pending && { kind: pending.kind, question: pending.question },
      }];
    } catch (error) {
      if (error instanceof TaskError && error.statusCode === 404) return [];
      throw error;
    }
  });
  app.get(BASE, options, async () => ({
    items: summaries(database.sqlite.prepare(LIST_SQL).all(LIST_LIMIT) as ListRow[]),
  }));
  // Keep the search text out of URLs. Filter and page in SQLite before reading
  // private task details, so the cost of inspection is bounded by the page size.
  app.post(`${BASE}/page`, options, async (req) => {
    const { page: requested, size, ...filters } = pageRequest.parse(req.body);
    const db = database.sqlite;
    const total = db.prepare(`SELECT count(*) ${PAGE_FROM}`).pluck().get(filters) as number;
    const page = Math.min(requested, Math.max(1, Math.ceil(total / size)));
    const rows = db.prepare(`SELECT ${LIST_COLUMNS} ${PAGE_FROM} ${LIST_ORDER} LIMIT @size OFFSET @offset`)
      .all({ ...filters, size, offset: (page - 1) * size }) as ListRow[];
    return { page, total, items: summaries(rows) };
  });
  app.get<OneTask>(`${BASE}/:runId`, options, async (req) => present(tasks.inspect(req.params.runId)));
  app.get<{ Params: { runId: string; id: string } }>(`${BASE}/:runId/documents/:id`, options, async (req, reply) => {
    const { name, bytes } = tasks.document(req.params.runId, req.params.id);
    const pdf = bytes.subarray(0, 5).toString("latin1") === "%PDF-";
    // A file from a site is only ever saved, never opened as a page of Toro
    return reply.headers({
      "Content-Disposition": `attachment; filename="${name.replace(/[^\w.-]+/g, "_").slice(-100)}"`,
      "Content-Security-Policy": "default-src 'none'; sandbox",
    }).type(pdf ? "application/pdf" : "application/octet-stream").send(bytes);
  });
  app.post<OneTask>(`${BASE}/:runId/respond`, options, async (req) => {
    const body = response.parse(req.body);
    return act(req.params.runId, body.revision, body.action, body.input);
  });
  app.post<OneTask>(`${BASE}/:runId/decision`, options, async (req) => {
    const body = decision.parse(req.body);
    return act(req.params.runId, body.revision, body.action, body.input);
  });
  app.post<OneTask>(`${BASE}/:runId/receipt`, options, async (req) => {
    const body = receipt.parse(req.body);
    recordReceipt(database, req.params.runId, body);
    return present(tasks.inspect(req.params.runId));
  });
  app.post<OneTask>(`${BASE}/:runId/screen`, options, async (req, reply) => {
    const body = opening.parse(req.body);
    const session = sessions.find(req.raw);
    if (req.headers["x-toro-dashboard"] === "1" && !session) return reply.code(401).send({ error: "session_required" });
    return screens.open(req.params.runId, body.revision, body.origin, session);
  });
}
