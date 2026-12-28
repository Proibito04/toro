import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ToroDatabase } from "../db/client.js";
import { projects, type ProjectRow } from "../db/schema.js";
import { newId, nowIso } from "../utils/ids.js";

export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export interface RegisterProjectInput {
  slug: string;
  name?: string;
  rootPath: string;
  description?: string;
  defaultSandbox?: CodexSandboxMode;
  defaultWorktree?: boolean;
}

/** The projects Toro knows: a short name for a folder, which chats, notes and reminders link to. */
export class ProjectService {
  constructor(
    private readonly database: ToroDatabase,
    private readonly defaultSandbox: CodexSandboxMode
  ) {}

  registerProject(input: RegisterProjectInput): ProjectRow {
    const slug = input.slug.trim().toLowerCase();
    if (!slug) {
      throw new Error("Project slug is required");
    }
    const resolvedPath = path.resolve(input.rootPath);
    if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isDirectory()) {
      throw new Error(`Project directory does not exist: ${resolvedPath}`);
    }

    const existing = this.getProjectBySlug(slug);
    const ts = nowIso();
    if (existing) {
      this.database.db
        .update(projects)
        .set({
          name: input.name ?? existing.name,
          rootPath: resolvedPath,
          description: input.description ?? existing.description,
          defaultSandbox: input.defaultSandbox ?? existing.defaultSandbox,
          defaultWorktree:
            input.defaultWorktree !== undefined ? input.defaultWorktree : existing.defaultWorktree,
          updatedAt: ts,
        })
        .where(eq(projects.id, existing.id))
        .run();
      return this.getProjectById(existing.id)!;
    }

    const row: ProjectRow = {
      id: newId("proj"),
      slug,
      name: input.name ?? slug,
      rootPath: resolvedPath,
      description: input.description ?? "",
      defaultSandbox: input.defaultSandbox ?? this.defaultSandbox,
      defaultWorktree: input.defaultWorktree ?? false,
      createdAt: ts,
      updatedAt: ts,
    };
    this.database.db.insert(projects).values(row).run();
    return row;
  }

  listProjects(): ProjectRow[] {
    return this.database.db.select().from(projects).orderBy(projects.slug).all();
  }

  getProjectBySlug(slug: string): ProjectRow | null {
    return (
      this.database.db
        .select()
        .from(projects)
        .where(eq(projects.slug, slug.trim().toLowerCase()))
        .get() ?? null
    );
  }

  getProjectById(id: string): ProjectRow | null {
    return this.database.db.select().from(projects).where(eq(projects.id, id)).get() ?? null;
  }

  removeProject(slug: string): boolean {
    const res = this.database.db
      .delete(projects)
      .where(eq(projects.slug, slug.trim().toLowerCase()))
      .run();
    return res.changes > 0;
  }
}
