import type { CodexService } from "../services/codex.service.js";
import { InvalidInputError } from "../utils/errors.js";
import type { OperationContext } from "./define.js";

type Slug = string | null | undefined;

/** The name of a project helps to find a typo. Anything else can be private text, and errors are logged (E5). */
const unknownProject = (slug: string) =>
  new InvalidInputError(/^[\w-]{1,32}$/.test(slug) ? `Unknown project: ${slug}` : "Unknown project.");

/** How every operation reads `projectSlug`: absent stays absent, null clears, unknown is an error (O7). */
export function projectReferences(projects: Pick<CodexService, "getProjectBySlug" | "getProjectById">) {
  const projectId = (slug: Slug) => {
    if (slug == null) return slug;
    const project = projects.getProjectBySlug(slug);
    if (!project) throw unknownProject(slug);
    return project.id;
  };
  /** In project mode, new and listed items belong to the active project unless another is given. */
  const scopedProjectId = (slug: Slug, ctx: OperationContext) => {
    if (slug !== undefined || !ctx.projectScope) return projectId(slug);
    // The project can be removed while the turn runs
    if (!projects.getProjectById(ctx.projectScope.id)) {
      throw new InvalidInputError("Unknown project. It may have been removed.");
    }
    return ctx.projectScope.id;
  };
  /** Project mode never creates or proposes an item outside a project (P4). */
  const newProjectId = (slug: Slug, ctx: OperationContext) => {
    if (slug === null && ctx.projectScope) {
      throw new InvalidInputError(
        `This chat works on the project ${ctx.projectScope.slug}. Leave projectSlug out, or name another project.`
      );
    }
    return scopedProjectId(slug, ctx);
  };
  return { projectId, scopedProjectId, newProjectId };
}
