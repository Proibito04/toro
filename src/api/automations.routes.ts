import type { FastifyInstance, FastifyReply, FastifyRequest, onRequestAsyncHookHandler } from "fastify";
import { z } from "zod";
import type { Automation, Controls, Run } from "../automations/contracts.js";
import {
  AutomationError,
  automationError,
  automationId,
  definitionInput,
  keepDisabled,
} from "../tools/automations.js";
import type { Logger } from "../utils/logger.js";

/**
 * The owner manages automations here. AI clients get the read/propose tools instead.
 *
 *   GET   /api/automations
 *   POST  /api/automations                      a definition; saved disabled
 *   GET   /api/automations/:id                  config, last run and what to review: { revision, mode, next }
 *   PATCH /api/automations/:id                  { revision, definition }; saved disabled
 *   GET   /api/automations/:id/history
 *   POST  /api/automations/:id/pause | retire   { revision }
 *   POST  /api/automations/:id/resume           the review
 *   POST  /api/automations/:id/preview          { revision }
 *   POST  /api/automations/:id/run              the review; live and enabled only
 *   GET   /api/automations/runs/:runId         run and attempt history
 *   POST  /api/automations/runs/:runId/cancel
 *   POST  /api/automations/runs/:runId/retry    the review + automationId
 *   POST  /api/automations/runs/:runId/reconcile  owner-checked delivery decision (registerReconciliation)
 *
 * /api/automations/logins and /api/automations/viewer belong to the sign-in broker.
 */
const revision = z.number().int().min(0);
const revised = z.object({ revision }).strict();
const review = z.object({
  revision,
  mode: z.enum(["preview", "live"]),
  /** Exactly the occurrences GET /:id returned; [] when the trigger is not a schedule. */
  next: z.array(z.string().max(40)).max(3),
}).strict();
type Review = z.infer<typeof review>;

const CHANGED = "The automation changed or its next occurrences moved on. Reload and review it again.";
const conflict = (message: string): never => {
  throw new AutomationError(409, message);
};

// The event key can hold a message ID
const ownerRun = ({ eventKey: _eventKey, ...run }: Run) => run;

export function registerAutomationRoutes(
  app: FastifyInstance,
  controls: Controls,
  options: {
    requireOwner: onRequestAsyncHookHandler;
    logger: Logger;
    monitor?: import("../automations/workflow/monitor.js").WorkflowMonitor;
    supervision?: Pick<import("../automations/supervision/index.js").Supervision, "find">;
  }
): void {
  const base = "/api/automations";
  const guarded = {
    // Per route, so an encoded path cannot get around it
    onRequest: [options.requireOwner],
    errorHandler: (err: unknown, req: FastifyRequest, reply: FastifyReply) => {
      const { statusCode, message } = automationError(err);
      // Error details can quote parameters: log the kind only
      options.logger.warn({ statusCode, error: err instanceof Error ? err.name : "unknown", route: req.routeOptions.url }, "Automation request failed");
      void reply.code(statusCode).header("Cache-Control", "no-store").send({ error: message });
    },
    preHandler: async (_req: FastifyRequest, reply: FastifyReply) => {
      reply.header("Cache-Control", "no-store");
    },
  };

  type Item = { Params: { id: string } };
  type RunItem = { Params: { runId: string } };
  const idOf = (value: string) => {
    const parsed = automationId.safeParse(value);
    if (!parsed.success) throw new AutomationError(404, "Automation not found.");
    return parsed.data;
  };
  const load = (value: string) => {
    const found = controls.inspect(idOf(value));
    return { ...found, next: found.next.slice(0, 3) };
  };

  /** The current configuration, if it is still the revision the owner saw. */
  const current = (id: string, seen: number) => {
    const found = load(id);
    if (found.config.retired) conflict("This automation is retired.");
    if (found.config.revision !== seen) conflict(CHANGED);
    return found;
  };

  /** The owner saw this revision, its mode and its next three occurrences. */
  const reviewed = (id: string, seen: Review): Automation => {
    const { config, next } = current(id, seen.revision);
    if (config.mode !== seen.mode || next.length !== seen.next.length || next.some((at, i) => at !== seen.next[i])) {
      conflict(CHANGED);
    }
    if (config.trigger.kind === "cron" && next.length === 0) conflict("This schedule has no next occurrence to review.");
    return config;
  };

  app.get(base, guarded, async () => controls.list());

  const { monitor } = options;
  if (monitor) {
    const run = base + "/runs/:runId/";
    app.get<RunItem>(run + "checklist", guarded, async req => monitor.inspect(idOf(req.params.runId)));
    app.get<{ Params: { runId: string; id: string; version: string } }>(
      run + "attachment/:id/:version", guarded, async (req, reply) => {
        const { runId, id, version } = req.params;
        const file = monitor.attachment(idOf(runId), { id, version });
        return reply.type("application/octet-stream")
          .header("Content-Disposition", "attachment; filename*=UTF-8''" + encodeURIComponent(file.filename).replace(/'/g, "%27"))
          .header("X-Content-Type-Options", "nosniff")
          .header("Content-Security-Policy", "default-src 'none'; sandbox")
          .send(file.content);
      },
    );
    for (const op of ["pause", "resume"] as const) {
      app.post<RunItem>(run + op, guarded, async req => monitor[op](idOf(req.params.runId)));
    }
    for (const op of ["answer", "approve", "reject"] as const) {
      app.post<RunItem>(run + op, guarded, async req => monitor[op](idOf(req.params.runId), req.body));
    }
  }

  app.post(base, guarded, async (req, reply) => {
    const saved = keepDisabled(controls, controls.create(definitionInput.parse(req.body)));
    reply.code(201);
    return saved;
  });

  app.get<Item>(`${base}/:id`, guarded, async (req) => {
    const { config, next, last, warning } = load(req.params.id);
    return {
      automation: config, warning,
      last: last && ownerRun(last),
      review: { revision: config.revision, mode: config.mode, next } satisfies Review,
    };
  });

  app.patch<Item>(`${base}/:id`, guarded, async (req) => {
    const body = z.object({ revision, definition: definitionInput }).strict().parse(req.body);
    const { config } = current(req.params.id, body.revision);
    return keepDisabled(controls, controls.update(config.id, body.revision, body.definition));
  });

  app.get<Item>(`${base}/:id/history`, guarded, async (req) => controls.history(load(req.params.id).config.id).map(ownerRun));

  for (const state of ["pause", "retire"] as const) {
    app.post<Item>(`${base}/:id/${state}`, guarded, async (req) => {
      const body = revised.parse(req.body);
      return controls.change(current(req.params.id, body.revision).config.id, body.revision, state);
    });
  }

  app.post<Item>(`${base}/:id/resume`, guarded, async (req) => {
    const config = reviewed(req.params.id, review.parse(req.body));
    return controls.change(config.id, config.revision, "resume");
  });

  const submit = (req: FastifyRequest, config: Automation, preview: boolean) => {
    const key = z.string().uuid().optional().parse(req.headers["idempotency-key"]);
    return ownerRun(key ? controls.submit(config.id, config.revision, preview, key.toLowerCase())
      : controls.submit(config.id, config.revision, preview));
  };

  app.post<Item>(`${base}/:id/preview`, guarded, async (req, reply) => {
    const body = revised.parse(req.body);
    const { config } = current(req.params.id, body.revision);
    reply.code(202);
    return submit(req, config, true);
  });

  app.post<Item>(`${base}/:id/run`, guarded, async (req, reply) => {
    const config = reviewed(req.params.id, review.parse(req.body));
    if (config.mode !== "live") conflict("This automation is in preview mode. Use preview, or review and activate it as live.");
    if (!config.enabled) conflict("This automation is not active. Review and resume it first.");
    reply.code(202);
    return submit(req, config, false);
  });

  app.get<RunItem>(`${base}/runs/:runId`, guarded, async req => {
    const details = controls.inspectRun?.(idOf(req.params.runId));
    if (!details) throw new AutomationError(404, "Run not found.");
    return { run: ownerRun(details.run), attempts: details.attempts };
  });

  app.post<RunItem>(`${base}/runs/:runId/cancel`, guarded, async (req) => ownerRun(controls.cancel(idOf(req.params.runId))));

  app.post<RunItem>(`${base}/runs/:runId/retry`, guarded, async (req, reply) => {
    const { automationId: owner, ...seen } = review.extend({ automationId }).parse(req.body);
    const runId = idOf(req.params.runId);
    const config = reviewed(owner, seen);
    const run = controls.inspectRun?.(runId).run ?? controls.history(config.id).find((item) => item.id === runId);
    if (run?.automationId !== config.id) throw new AutomationError(404, "Run not found in this automation.");
    // An external action may have gone out: only Edoardo can verify the target directly
    if (run.status === "uncertain" || options.supervision?.find(runId)?.state === "unverified") {
      conflict("The outcome is uncertain, so it cannot be retried. Verify the external target first.");
    }
    if (run.revision !== config.revision) conflict("This run used an older configuration. Start a new run instead.");
    if (run.preview) conflict("Start a fresh preview instead of retrying.");
    if (!config.enabled) conflict("This automation is not active. Review and resume it first.");
    reply.code(202);
    return ownerRun(controls.retry(run.id));
  });
}
