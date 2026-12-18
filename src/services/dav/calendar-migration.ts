import ICAL from "ical.js";
import { eq, isNotNull } from "drizzle-orm";
import type { ToroDatabase } from "../../db/client.js";
import { notes, reminders } from "../../db/schema.js";
import { collectionSlug, type CalendarService } from "../calendar.service.js";
import { categoryForSlug, categoryKey, selectCategories } from "../categories.js";
import { fieldsOfReminder, fieldsOfTask, hashFields } from "../reminder-task-sync.service.js";
import { hashNoteFields } from "../note-sync.service.js";
import { toNote } from "../note.service.js";
import { sameHref, type DavClient, type DavCollection, type DavObject } from "./dav-client.js";
import { parseJournal, parseTask } from "./icalendar.js";

type Component = InstanceType<typeof ICAL.Component>;

/** Compare the whole resource, including alarms and exceptions, irrespective of line folding/order. */
function canonical(component: Component): string {
  return JSON.stringify([
    component.name,
    component.getAllProperties().map((p) => p.toICALString()).sort(),
    component.getAllSubcomponents().map(canonical).sort(),
  ]);
}

function describe(data: string) {
  const calendar = new ICAL.Component(ICAL.parse(data));
  const parts = calendar.getAllSubcomponents().filter((c) => c.name !== "vtimezone");
  const master = parts.find((c) => !c.hasProperty("recurrence-id")) ?? parts[0];
  const uid = master?.getFirstPropertyValue("uid");
  if (calendar.name !== "vcalendar" || !master || typeof uid !== "string" || !uid ||
      parts.some((c) => c.name !== master.name || c.getFirstPropertyValue("uid") !== uid)) {
    throw new Error("Missing or inconsistent UID in a calendar resource");
  }
  return { calendar, master, uid };
}

async function snapshot(client: DavClient, collection: DavCollection) {
  const { items } = await client.inventory(collection.href);
  const objects: DavObject[] = [];
  for (const { href, etag } of items) {
    const obj = await client.getObject(href);
    if (!obj || !etag || obj.etag !== etag) throw new Error(`Resource changed during inventory: ${href}`);
    objects.push(obj);
  }
  return { collection, objects };
}

interface Transfer {
  source: DavObject;
  href: string;
  uid: string;
  data: string;
  existing: boolean;
}

/** Read-only preflight. Only explicitly named, single-purpose old collections are eligible. */
export async function planCalendarMigration(service: CalendarService, slugs: string[]) {
  const target = await service.primaryCalendar(true);
  const all = await service.listCollections();
  const sources = [...new Set(slugs)].map((slug) => {
    const c = all.find((item) => collectionSlug(item) === slug);
    if (!c || sameHref(target.href, c.href) || c.components.length !== 1 || !["VTODO", "VJOURNAL"].includes(c.components[0]!)) {
      throw new Error(`Not a dedicated task or note collection: ${slug}`);
    }
    return c;
  });
  const primary = await snapshot(service.client, target);
  const originals = [];
  const occupied = new Map(primary.objects.map((obj) => [describe(obj.data).uid, obj]));
  const transfers: Transfer[] = [];
  for (const collection of sources) {
    const original = await snapshot(service.client, collection);
    originals.push(original);
    const slug = collectionSlug(collection);
    const kind = collection.components[0] === "VTODO" ? "task" : "note";
    const category = slug === (kind === "task" ? "toro" : "notes") ? null
      : slug.startsWith(kind === "task" ? "project-" : "notes-project-") ? categoryForSlug(slug, kind)
      : collection.displayName;
    for (const source of original.objects) {
      const { calendar, master, uid } = describe(source.data);
      if (master.name.toUpperCase() !== collection.components[0] || transfers.some((t) => t.uid === uid)) {
        throw new Error(`Unexpected component or duplicate source UID at ${source.href}`);
      }
      const categories = master.getAllProperties("categories").flatMap((p) => p.getValues().map(String));
      let data = source.data;
      if (category && !categories.some((c) => categoryKey(c) === categoryKey(category))) {
        const prop = new ICAL.Property("categories");
        prop.setValues([category]);
        master.addProperty(prop);
        data = calendar.toString() + "\r\n";
      }
      const href = target.href.replace(/\/*$/, "/") + source.href.split("/").pop()!;
      const existing = occupied.get(uid);
      if ((existing && (!sameHref(existing.href, href) || canonical(describe(existing.data).calendar) !== canonical(calendar))) ||
          (!existing && primary.objects.some((o) => sameHref(o.href, href))) ||
          transfers.some((t) => sameHref(t.href, href))) {
        throw new Error(`Destination conflict for ${source.href}. No resources overwritten.`);
      }
      transfers.push({ source, href, uid, data, existing: !!existing });
    }
  }
  return { primary, originals, transfers };
}

type Plan = Awaited<ReturnType<typeof planCalendarMigration>>;

/** Preserve IDs, source, status, timestamps and project links. Abort on unmerged edits. */
function relink(database: ToroDatabase, plan: Plan, verified: Map<string, DavObject>) {
  const find = (href: string) => {
    const transfer = plan.transfers.find((t) => sameHref(t.source.href, href));
    if (transfer) return verified.get(transfer.href)!;
    if (!plan.primary.objects.some((o) => sameHref(href, o.href))) throw new Error(`Unaccounted local link: ${href}`);
    return null;
  };
  database.sqlite.transaction(() => {
    for (const row of database.db.select().from(reminders).where(isNotNull(reminders.taskHref)).all()) {
      const obj = find(row.taskHref!);
      if (!obj) continue;
      const task = parseTask(obj.data);
      if (!task || (task.toroReminderId && task.toroReminderId !== row.id) ||
          row.status === "cancelled" || task.status === "cancelled" ||
          hashFields({ ...fieldsOfReminder(row), categories: task.categories }) !== hashFields(fieldsOfTask(task))) {
        throw new Error(`Resolve pending edits to task ${row.id} before migration`);
      }
      const c = selectCategories(database.sqlite, "task", { categories: task.categories },
        { categories: row.categories, projectId: row.projectId, slug: row.listSlug });
      database.db.update(reminders).set({
        taskHref: obj.href, taskEtag: obj.etag, taskSyncedHash: hashFields(fieldsOfTask(task)),
        categories: c.categories, listSlug: c.slug, projectId: c.projectId,
      }).where(eq(reminders.id, row.id)).run();
    }
    for (const row of database.db.select().from(notes).where(isNotNull(notes.davHref)).all()) {
      const obj = find(row.davHref!);
      if (!obj) continue;
      const journal = parseJournal(obj.data);
      const note = toNote(row);
      if (!journal || (journal.toroNoteId && journal.toroNoteId !== note.id) || note.status === "deleted" ||
          journal.status === "cancelled" || journal.title !== note.title || journal.body !== note.body || journal.date !== note.date) {
        throw new Error(`Resolve pending edits to note ${row.id} before migration`);
      }
      const c = selectCategories(database.sqlite, "note", { categories: journal.categories },
        { categories: note.tags, projectId: row.projectId, slug: row.notebookSlug });
      database.db.update(notes).set({
        davHref: obj.href, davUid: journal.uid, davEtag: obj.etag, davSyncedHash: hashNoteFields({ ...note, tags: c.categories }),
        tagsJson: JSON.stringify(c.categories), notebookSlug: c.slug, projectId: c.projectId,
      }).where(eq(notes.id, row.id)).run();
    }
  })();
}

/** Copy without overwriting, read back every copy and check the sources again before committing. */
export async function applyCalendarMigration(database: ToroDatabase, client: DavClient, plan: Plan, cleanup: boolean) {
  const verified = new Map<string, DavObject>();
  for (const t of plan.transfers) {
    if (!t.existing) await client.putObject(t.href, t.data, "text/calendar");
    const copy = await client.getObject(t.href);
    if (!copy?.etag || canonical(describe(copy.data).calendar) !== canonical(describe(t.data).calendar)) {
      throw new Error(`Could not verify copy at ${t.href}`);
    }
    verified.set(t.href, copy);
  }
  for (const { collection, objects } of [plan.primary, ...plan.originals]) {
    const { items } = await client.inventory(collection.href);
    const expected = collection === plan.primary.collection ? [...objects, ...verified.values()] : objects;
    if (expected.some((o) => !items.some((i) => sameHref(i.href, o.href) && i.etag === o.etag)) ||
        (collection !== plan.primary.collection && items.length !== objects.length)) {
      throw new Error(`Calendar changed during migration: ${collection.displayName}`);
    }
  }
  relink(database, plan, verified);
  if (!cleanup) return;
  for (const { collection, objects } of plan.originals) {
    for (const obj of objects) await client.deleteObject(obj.href, obj.etag!);
    const empty = await client.inventory(collection.href);
    if (empty.items.length || !empty.etag) throw new Error(`Cannot safely remove collection ${collection.displayName}`);
    await client.deleteObject(collection.href, empty.etag);
  }
}
