import { categoryKey, categoryLabel } from "./categories.js";
import { projectSlugOfList, type ReminderService } from "./reminder.service.js";

/** Compatibility view for list_reminder_lists and /api/reminder-lists. No DAV calls. */
export interface ReminderList {
  slug: string | null;
  name: string;
  open: number;
}

export class ReminderListCatalog {
  constructor(private readonly reminders: ReminderService) {}

  nameOf(slug: string | null): string {
    return slug ? categoryLabel(projectSlugOfList(slug) ?? slug) : "Senza categoria";
  }

  async lists(): Promise<ReminderList[]> {
    const counts = this.reminders.categoriesInUse();
    return [
      { slug: null, name: this.nameOf(null), open: counts.find((c) => c.name === null)?.open ?? 0 },
      ...counts.flatMap(({ name, open }) => name ? [{ slug: categoryKey(name), name, open }] : []),
    ];
  }

  async resolve(query: string): Promise<{ slug: string | null }> {
    const key = categoryKey(query);
    return { slug: key === categoryKey(this.nameOf(null)) ? null : key || null };
  }
}
