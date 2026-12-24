import type { FastifyInstance } from "fastify";
import { reminderSourceOfMessage, type ReminderRecurrence, type ReminderStatusFilter } from "../services/reminder.service.js";
import { resolveProjectId } from "./project-id.js";
import type { ApiServerDeps } from "./server.js";

export function registerReminderRoutes(app: FastifyInstance, deps: ApiServerDeps): void {
  const projectIdOf = (slug: string | null | undefined) => resolveProjectId(deps.codexService, slug);

  // ---- Reminders (TODOs): the same ReminderService the Telegram buttons and the tools use ----
  const reminders = deps.memoryService.reminders;
  const listSlugOf = async (list: string | null | undefined) => {
    if (list === undefined) return undefined;
    if (list === null || list === "") return null;
    return deps.reminderLists ? (await deps.reminderLists.resolve(list)).slug : list;
  };
  type ReminderBody = {
    title?: string;
    sourceMessageId?: string;
    dueAt?: string | null;
    notes?: string;
    recurrence?: ReminderRecurrence;
    list?: string | null;
    categories?: string[];
    projectSlug?: string | null;
    goalId?: string;
  };

  app.get<{
    Querystring: { status?: ReminderStatusFilter; list?: string; category?: string; projectSlug?: string; contactId?: string; dueBefore?: string; q?: string; limit?: string };
  }>("/api/reminders", async (req) =>
    reminders.list({
      status: req.query.status ?? "open",
      contactId: req.query.contactId,
      listSlug: await listSlugOf(req.query.list),
      category: req.query.category,
      projectId: projectIdOf(req.query.projectSlug) ?? undefined,
      dueBefore: req.query.dueBefore,
      query: req.query.q,
      limit: req.query.limit ? Number(req.query.limit) : undefined,
    })
  );

  app.get("/api/reminder-categories", async () => reminders.categoriesInUse());
  app.get("/api/reminder-lists", async () =>
    deps.reminderLists ? deps.reminderLists.lists() : reminders.categoriesInUse()
  );

  app.get<{ Params: { id: string } }>("/api/reminders/:id", async (req) => reminders.require(req.params.id));

  app.post<{ Body: ReminderBody }>("/api/reminders", async (req, reply) => {
    const body = req.body ?? {};
    const created = reminders.create({
      title: body.title ?? "",
      dueAt: body.dueAt ?? null,
      notes: body.notes,
      recurrence: body.recurrence,
      categories: body.categories,
      listSlug: (await listSlugOf(body.list)) ?? null,
      projectId: projectIdOf(body.projectSlug) ?? null,
      goalId: body.goalId ?? null,
      ...(body.sourceMessageId !== undefined
        ? reminderSourceOfMessage(deps.conversationService, body.sourceMessageId)
        : { source: "api" as const }),
    });
    reply.code(201);
    return created;
  });

  app.patch<{ Params: { id: string }; Body: ReminderBody }>("/api/reminders/:id", async (req) => {
    const body = req.body ?? {};
    return reminders.update(req.params.id, {
      title: body.title,
      dueAt: body.dueAt,
      notes: body.notes,
      recurrence: body.recurrence,
      categories: body.categories,
      listSlug: await listSlugOf(body.list),
      projectId: projectIdOf(body.projectSlug),
    });
  });

  app.post<{ Params: { id: string } }>("/api/reminders/:id/complete", async (req) => reminders.complete(req.params.id));

  app.post<{ Params: { id: string } }>("/api/reminders/:id/reopen", async (req) => reminders.reopen(req.params.id));

  app.post<{ Params: { id: string }; Body: { minutes?: number; until?: string } }>(
    "/api/reminders/:id/snooze",
    async (req) =>
      req.body?.until
        ? reminders.snoozeUntil(req.params.id, req.body.until)
        : reminders.snooze(req.params.id, req.body?.minutes ?? 60)
  );

  app.delete<{ Params: { id: string } }>("/api/reminders/:id", async (req) => reminders.delete(req.params.id));
}
