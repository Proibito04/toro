import type { DavClient, DavObject } from "../src/services/dav/dav-client.js";
import { buildTask, parseTask, type TaskChanges } from "../src/services/dav/icalendar.js";

/** Only integration tests provision calendars. Names and components are fixture constants. */
export async function makeCalendar(client: DavClient, href: string, name: string, components: string[]) {
  const comps = components.map((c) => `<c:comp name="${c}"/>`).join("");
  await client.request("MKCALENDAR", href, {
    body: `<c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:set><d:prop>` +
      `<d:displayname>${name}</d:displayname><c:supported-calendar-component-set>${comps}</c:supported-calendar-component-set>` +
      `</d:prop></d:set></c:mkcalendar>`,
    okStatuses: [201],
  });
}

/** A phone reads and changes VTODOs directly on the server, independently of Toro's sync. */
export function phoneTasks(client: DavClient, calendarHref: string) {
  function decode(obj: DavObject) {
    const task = parseTask(obj.data);
    if (!task) throw new Error(`Expected a VTODO at ${obj.href}`);
    return { ...obj, ...task };
  }

  async function read(href: string) {
    const obj = await client.getObject(href);
    if (!obj) throw new Error(`Missing phone task at ${href}`);
    return decode(obj);
  }

  return {
    read,
    async list() {
      return (await client.listCalendarObjects(calendarHref, "VTODO")).map(decode);
    },
    async add(uid: string, fields: TaskChanges) {
      await client.putObject(`${calendarHref}${uid}.ics`, buildTask(null, uid, fields), "text/calendar");
    },
    async edit(href: string, changes: TaskChanges) {
      const { data, uid, etag } = await read(href);
      await client.putObject(href, buildTask(data, uid, changes), "text/calendar", { ifMatch: etag ?? "*" });
    },
    async remove(href: string) {
      await client.deleteObject(href, (await read(href)).etag ?? undefined);
    },
  };
}
