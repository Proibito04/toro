import type Database from "better-sqlite3";

/** CATEGORIES are labels, never calendar paths. Keep the first spelling, including accents. */
export function categoryKey(value: string): string {
  return value.trim().replace(/^#+/, "").trim().normalize("NFC").toLowerCase();
}

export function normalizeCategories(values: readonly string[] = []): string[] {
  const unique = new Map<string, string>();
  for (const raw of values) {
    const name = raw.trim().replace(/^#+/, "").trim().normalize("NFC");
    if (name && !unique.has(categoryKey(name))) unique.set(categoryKey(name), name);
  }
  return [...unique.values()];
}

export function categoryLabel(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** Hashtags in Telegram titles are additive. Preserve embedded URL fragments and dates. */
export function taggedTitle(input: string, existing: string[] = []) {
  const names: string[] = [];
  const text = input.replace(/(^|\s)#([\p{L}\p{M}\p{N}_-]+)/gu, (_, space: string, tag: string) => {
    names.push(categoryLabel(tag));
    return space;
  });
  const title = names.length ? text.replace(/\s+/g, " ").trim() || input.trim() : input.trim();
  return { title, categories: normalizeCategories([...existing, ...names]) };
}

/**
 * The categories of an item with `names` added, or undefined when it has them all. An update that names the same
 * categories chooses a project again, also after the project was cleared.
 */
export function addedCategories(current: string[], names: string[]): string[] | undefined {
  const categories = normalizeCategories([...current, ...names]);
  return categories.length > normalizeCategories(current).length ? categories : undefined;
}

export function categoryForSlug(slug: string, kind: "task" | "note"): string {
  const prefix = kind === "task" ? "project-" : "notes-project-";
  return categoryLabel(slug.startsWith(prefix) ? slug.slice(prefix.length) : slug);
}

interface CategorySelection {
  categories: string[];
  slug: string | null;
  projectId: string | null;
}

/**
 * Legacy list/notebook inputs now select a category. Replacing categories (including
 * from the phone) can add or remove a project link. Changing just the project keeps
 * the other categories. An explicit project takes precedence over other matches.
 */
export function selectCategories(
  sqlite: Database.Database,
  kind: "task" | "note",
  patch: Partial<CategorySelection>,
  current?: CategorySelection
): CategorySelection {
  const prefix = kind === "task" ? "project-" : "notes-project-";
  const projects = sqlite.prepare("SELECT id, slug FROM projects").all() as { id: string; slug: string }[];
  const explicit = projects.find((p) => p.id === patch.projectId);
  let values = patch.categories ?? current?.categories ?? [];
  if (!patch.categories && current && (patch.slug !== undefined || patch.projectId !== undefined)) {
    const previous = projects.find((p) => p.id === current.projectId)?.slug;
    const replaced = previous ?? (patch.slug !== undefined && current.slug ? categoryForSlug(current.slug, kind) : "");
    values = values.filter((name) => categoryKey(name) !== categoryKey(replaced));
  }
  const categories = normalizeCategories([
    ...(explicit ? [categoryLabel(explicit.slug)] : []),
    ...(patch.slug ? [categoryForSlug(patch.slug, kind)] : []),
    ...values,
  ]);
  const keys = categories.map(categoryKey);
  const matches = projects.filter((p) => keys.includes(categoryKey(p.slug)));
  const project = explicit ?? matches.find((p) => p.id === current?.projectId)
    ?? (matches.length === 1 ? matches[0] : undefined);
  // Legacy clients display a primary label. It never determines the DAV destination.
  const slug = project ? prefix + project.slug : keys[0] ?? null;
  return { categories, slug, projectId: project?.id ?? null };
}
