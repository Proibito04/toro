import { categoryKey, categoryLabel } from "./categories.js";
import { projectSlugOfNotebook, type NoteService } from "./note.service.js";

/** Legacy notebook aliases are local category labels. They never select a CalDAV collection. */
export class NotebookCatalog {
  constructor(private readonly notes: NoteService) {}

  nameOf(slug: string | null): string {
    if (!slug) return "Senza categoria";
    return categoryLabel(projectSlugOfNotebook(slug) ?? slug);
  }

  async notebooks() {
    return this.notes.notebooksInUse().map(({ notebookSlug, count }) => ({
      slug: notebookSlug,
      name: this.nameOf(notebookSlug),
      projectSlug: projectSlugOfNotebook(notebookSlug),
      count,
    }));
  }

  async resolve(query: string): Promise<{ slug: string | null }> {
    const key = categoryKey(query);
    return { slug: !key || ["toro notes", "senza categoria"].includes(key) ? null : key };
  }
}
