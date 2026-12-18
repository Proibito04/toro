import type { DavClient } from "../src/services/dav/dav-client.js";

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
