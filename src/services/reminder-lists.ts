import type { CalendarService } from "./calendar.service.js";
import { collectionSlug } from "./calendar.service.js";
import { projectSlugOfList, type ReminderService } from "./reminder.service.js";

/**
 * Task lists reminders are organized in: the default list (Toro), one per project
 * ("project-<slug>", shown as "📂 <slug>"), and any list Edoardo makes on his phone or with #tag.
 */

export interface ReminderList {
  /** null = the default list */
  slug: string | null;
  name: string;
  projectSlug: string | null;
  open: number;
}

function normalize(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function slugifyListName(name: string): string {
  return normalize(name).replace(/\s+/g, "-").slice(0, 40) || "lista";
}

/** Display name of a list Toro creates on the server for a slug. */
export function displayNameForNewList(slug: string): string {
  const project = projectSlugOfList(slug);
  if (project) return `📂 ${project}`;
  const words = slug.replace(/[-_]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export class ReminderListCatalog {
  /** slug -> name, from the last server listing */
  private names = new Map<string, string>();

  constructor(
    private readonly reminderService: ReminderService,
    private readonly options: {
      defaultSlug: string;
      defaultName?: string;
      calendarService?: CalendarService;
    }
  ) {}

  get defaultSlug(): string {
    return this.options.defaultSlug;
  }

  /** Name of a list (null = default), from the server when known. */
  nameOf(slug: string | null): string {
    if (!slug || slug === this.options.defaultSlug) return this.options.defaultName ?? "Toro";
    return this.names.get(slug) ?? displayNameForNewList(slug);
  }

  /** Every list with its open count: server lists first (so empty phone lists show), then local-only ones. */
  async lists(): Promise<ReminderList[]> {
    const counts = new Map(this.reminderService.listsInUse().map((l) => [l.listSlug ?? "", l.open]));
    const out: ReminderList[] = [];
    const seen = new Set<string>();
    const push = (slug: string | null, name: string) => {
      const key = slug ?? "";
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ slug, name, projectSlug: projectSlugOfList(slug), open: counts.get(key) ?? 0 });
    };

    push(null, this.nameOf(null));
    if (this.options.calendarService) {
      try {
        const collections = (await this.options.calendarService.listCollections()).filter((c) => c.components.includes("VTODO"));
        for (const c of collections) {
          const slug = collectionSlug(c);
          if (slug === this.options.defaultSlug) continue;
          this.names.set(slug, c.displayName);
          push(slug, c.displayName);
        }
      } catch {
        // server down: local lists only
      }
    }
    for (const [key] of counts) if (key) push(key, this.nameOf(key));
    return out;
  }

  /**
   * The list a #tag or a typed name means: an existing list by slug or name (accents and case
   * ignored), else a new list slug (created on the server by the sync on first use).
   */
  async resolve(query: string): Promise<{ slug: string | null; name: string; isNew: boolean }> {
    const q = normalize(query.replace(/^#/, ""));
    if (!q) return { slug: null, name: this.nameOf(null), isNew: false };
    const lists = await this.lists();
    const match =
      lists.find((l) => (l.slug ?? this.options.defaultSlug) === query) ??
      lists.find((l) => normalize(l.slug ?? this.options.defaultSlug) === q) ??
      lists.find((l) => normalize(l.name) === q) ??
      lists.find((l) => l.projectSlug && normalize(l.projectSlug) === q) ??
      lists.find((l) => normalize(l.name).startsWith(q));
    if (match) return { slug: match.slug, name: match.name, isNew: false };
    const slug = slugifyListName(query);
    return { slug, name: displayNameForNewList(slug), isNew: true };
  }
}
