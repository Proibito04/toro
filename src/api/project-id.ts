import type { CodexService } from "../services/codex.service.js";

/** Omit to keep the current project, clear explicitly, or resolve a named project. */
export function resolveProjectId(projects: Pick<CodexService, "getProjectBySlug">, slug: string | null | undefined) {
  if (slug === undefined) return undefined;
  if (slug === null || slug === "") return null;
  const project = projects.getProjectBySlug(slug);
  if (!project) throw Object.assign(new Error(`Unknown project: ${slug}`), { statusCode: 400 });
  return project.id;
}
