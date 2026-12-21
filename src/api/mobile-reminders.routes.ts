import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { reminders } from "../db/schema.js";
import { isOpenReminder } from "../services/reminder.service.js";
import { nowIso } from "../utils/ids.js";
import { parseQuickReminder } from "../services/reminder-time.js";
import { senderLabel } from "../services/sender-contact.service.js";
import type { ApiServerDeps } from "./server.js";
import { mobileError, requireProject, requireService, type MobileReceipts } from "./mobile-support.js";

const quick = z.object({
  text: z.string().trim().min(1).max(12000),
  projectSlug: z.string().trim().min(1).optional(),
  requestId: z.string().uuid().optional(),
});

interface ReminderTransition {
  operation: "complete" | "reopen";
  updatedAt: string;
  nextId: string | null;
  nextFingerprint: string | null;
  previousStatus: string;
  previousCompletedAt: string | null;
  previousNotifiedAt: string | null;
}

function reminderFingerprint(r: {
  title: string;
  notes: string;
  dueAt: string | null;
  recurrence: string;
  categories: string[];
  status: string;
  updatedAt: string;
}): string {
  return JSON.stringify([r.title, r.notes, r.dueAt, r.recurrence, r.categories, r.status, r.updatedAt]);
}

function changeReminder(deps: ApiServerDeps, id: string, operation: ReminderTransition["operation"], version: string) {
  const { sqlite } = requireService(deps.database);
  const service = deps.memoryService.reminders;
  return sqlite.transaction(() => {
    const before = service.require(id);
    if (before.updatedAt !== version || (operation === "complete" ? !isOpenReminder(before) : before.status !== "done")) {
      mobileError(409, "Il promemoria è cambiato. Aggiorna l'elenco.");
    }
    const result = operation === "complete" ? service.complete(id) : service.reopen(id);
    const updated = "completed" in result ? result.completed : result;
    const nextReminder = "completed" in result ? result.nextReminder ?? null : null;
    const nextId = nextReminder?.id ?? null;
    const nextFingerprint = nextReminder ? reminderFingerprint(nextReminder) : null;
    // Keep the exact occurrence identity and content fingerprint. Two writes can
    // share the same millisecond, so timestamps alone are unsafe.
    sqlite.prepare(`
      INSERT OR REPLACE INTO mobile_reminder_transitions (
        reminder_id, operation, updated_at, next_id, next_fingerprint, previous_status, previous_completed_at, previous_notified_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, operation, updated.updatedAt, nextId, nextFingerprint, before.status, before.completedAt, before.notifiedAt);
    return result;
  }).immediate();
}

function undoReminder(deps: ApiServerDeps, id: string, operation: ReminderTransition["operation"], version: string, nextId?: string) {
  const { db, sqlite } = requireService(deps.database);
  const service = deps.memoryService.reminders;
  const restored = sqlite.transaction(() => {
    const event = sqlite.prepare(`
      SELECT operation, updated_at AS updatedAt, next_id AS nextId, next_fingerprint AS nextFingerprint,
             previous_status AS previousStatus, previous_completed_at AS previousCompletedAt,
             previous_notified_at AS previousNotifiedAt
      FROM mobile_reminder_transitions WHERE reminder_id = ?
    `).get(id) as ReminderTransition | undefined;
    const current = service.require(id);
    if (!event || event.operation !== operation || event.updatedAt !== version || current.updatedAt !== version ||
        current.status !== (operation === "complete" ? "done" : "pending") || event.nextId !== (nextId ?? null)) {
      mobileError(409, "Il promemoria è cambiato. Annullamento non disponibile.");
    }
    if (event.nextId) {
      const next = service.require(event.nextId);
      const changed = event.nextFingerprint
        ? reminderFingerprint(next) !== event.nextFingerprint
        : next.updatedAt !== version;
      if (next.status !== "pending" || changed || current.taskHref) {
        mobileError(409, "La prossima ricorrenza è cambiata.");
      }
      if (next.taskHref) {
        // Transfer ownership of the same VTODO back, avoiding a remote delete/recreate.
        db.update(reminders).set({ taskHref: null, taskEtag: null, taskSyncedHash: null }).where(eq(reminders.id, next.id)).run();
        db.update(reminders).set({
          taskHref: next.taskHref, taskEtag: next.taskEtag, taskSyncedHash: next.taskSyncedHash,
        }).where(eq(reminders.id, id)).run();
      }
      service.delete(next.id);
    }
    // Restoring done directly avoids creating a *second* future occurrence when
    // undoing a reopen. No timestamp or status is accepted from the client.
    db.update(reminders).set({
      status: event.previousStatus, completedAt: event.previousCompletedAt,
      notifiedAt: event.previousNotifiedAt, updatedAt: nowIso(),
    }).where(eq(reminders.id, id)).run();
    sqlite.prepare("DELETE FROM mobile_reminder_transitions WHERE reminder_id = ?").run(id);
    return service.require(id);
  }).immediate();
  service.notify({ kind: operation === "complete" ? "reopened" : "completed", reminderId: id, origin: "local" });
  return restored;
}

export function registerMobileReminderRoutes(app: FastifyInstance, deps: ApiServerDeps, receipts: MobileReceipts) {
  app.post("/api/mobile/reminders/parse", async (req) => {
    const { text } = quick.parse(req.body);
    if (text.includes("\n")) mobileError(400, "Inserisci una sola riga.");
    return parseQuickReminder(text);
  });

  app.post("/api/mobile/reminders/quick", async (req) => {
    const { text, projectSlug, requestId } = quick.parse(req.body);
    const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length > 30) mobileError(400, "Inserisci fino a 30 promemoria alla volta.");
    const project = projectSlug ? requireProject(deps, projectSlug) : undefined;
    const entries = lines.map((line) => parseQuickReminder(line));
    const scope = "reminders";
    const sqlite = requireService(deps.database).sqlite;
    return sqlite.transaction(() => {
      if (requestId) receipts.begin(requestId, "reminders", scope, project?.slug);
      try {
        const created = entries.map((entry) => deps.memoryService.reminders.create({
          ...entry, projectId: project?.id, source: "app",
        }));
        if (requestId) receipts.finish(requestId, scope, "completed");
        return { reminders: created };
      } catch (error) {
        if (requestId) receipts.finish(requestId, scope, "failed");
        throw error;
      }
    }).immediate();
  });

  app.get<{ Params: { requestId: string } }>("/api/mobile/reminders/requests/:requestId", async (req) =>
    receipts.status(req.params.requestId, "reminders"));

  deps.database?.sqlite.exec(`
    CREATE TABLE IF NOT EXISTS mobile_reminder_transitions (
      reminder_id TEXT PRIMARY KEY REFERENCES reminders(id) ON DELETE CASCADE,
      operation TEXT NOT NULL, updated_at TEXT NOT NULL,
      next_id TEXT REFERENCES reminders(id) ON DELETE CASCADE,
      next_fingerprint TEXT,
      previous_status TEXT NOT NULL,
      previous_completed_at TEXT, previous_notified_at TEXT
    );
  `);
  if (deps.database) {
    const cols = deps.database.sqlite
      .prepare("PRAGMA table_info(mobile_reminder_transitions)")
      .all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "next_fingerprint")) {
      deps.database.sqlite.exec("ALTER TABLE mobile_reminder_transitions ADD COLUMN next_fingerprint TEXT;");
    }
  }
  for (const operation of ["complete", "reopen"] as const) {
    const version = z.object({ updatedAt: z.string().datetime() });
    app.post<{ Params: { id: string } }>("/api/mobile/reminders/:id/" + operation, async (req) =>
      changeReminder(deps, req.params.id, operation, version.parse(req.body).updatedAt));
    app.post<{ Params: { id: string } }>("/api/mobile/reminders/:id/undo-" + operation, async (req) => {
      const body = version.extend({ nextReminderId: z.string().min(1).optional() }).strict().parse(req.body);
      return undoReminder(deps, req.params.id, operation, body.updatedAt, body.nextReminderId);
    });
  }

  app.get<{ Params: { id: string } }>("/api/mobile/messages/:id", async (req) => {
    const message = deps.conversationService.getMessage(req.params.id);
    if (!message) mobileError(404, "Messaggio non più disponibile.");
    const { id, conversationId, sentAt, content } = message;
    return { id, conversationId, sentAt, content, senderName: senderLabel(message) };
  });
}
