import type { ToroDatabase } from "../db/client.js";
import type { ProjectRow } from "../db/schema.js";
import type { ApiServerDeps } from "./server.js";

export function mobileError(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), { statusCode });
}

export function requireService<T>(service: T | undefined): T {
  return service ?? mobileError(503, "Servizio non configurato.");
}

export function requireProject(deps: ApiServerDeps, slug: string) {
  return deps.codexService.getProjectBySlug(slug) ?? mobileError(404, "Progetto non trovato.");
}

// Keep ordinary project folders shared with the bot. Reserve "general" for
// unscoped uploads and avoid aliasing slugs normalized by AttachmentService.
export function attachmentScope(project?: ProjectRow) {
  if (!project) return "general";
  return project.slug === "general" || project.slug.startsWith("proj_") || !/^[a-z0-9_-]{1,80}$/.test(project.slug)
    ? project.id : project.slug;
}

/**
 * A receipt outlives the HTTP request. Never repeat a turn that may already
 * have called a tool, even after a crash. Store no prompt, reply or file bytes.
 */
export class MobileReceipts {
  private readonly active = new Map<string, string>();

  constructor(private readonly database?: ToroDatabase) {
    database?.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS mobile_receipts (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL,
        project_slug TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS messages_conversation_idx ON messages(conversation_id);
    `);
  }

  busy(scope?: string): boolean {
    return scope ? this.active.has(scope) : this.active.size !== 0;
  }

  begin(id: string, kind: "chat" | "reminders", scope: string, projectSlug?: string) {
    if (this.busy(scope)) mobileError(409, "Operazione in corso.");
    const claim = requireService(this.database).sqlite.prepare(`
      INSERT INTO mobile_receipts (id, kind, scope, project_slug, status, created_at)
      VALUES (?, ?, ?, ?, 'running', ?) ON CONFLICT(id) DO NOTHING
    `).run(id, kind, scope, projectSlug ?? null, new Date().toISOString());
    if (!claim.changes) mobileError(409, "Richiesta già ricevuta. Verifica lo stato.");
    this.active.set(scope, id);
  }

  finish(id: string, scope: string, status: "completed" | "failed") {
    this.active.delete(scope);
    requireService(this.database).sqlite.prepare("UPDATE mobile_receipts SET status = ? WHERE id = ?").run(status, id);
  }

  status(id: string, kind: "chat" | "reminders") {
    const row = requireService(this.database).sqlite.prepare(`
      SELECT scope, project_slug AS projectSlug, status FROM mobile_receipts WHERE id = ? AND kind = ?
    `).get(id, kind) as { scope: string; projectSlug: string | null; status: string } | undefined;
    if (!row) return { status: "unknown" };
    const interrupted = row.status === "running" && this.active.get(row.scope) !== id;
    return { status: interrupted ? "unknown" : row.status, projectSlug: row.projectSlug };
  }
}
