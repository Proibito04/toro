import { XMLParser } from "fast-xml-parser";

/**
 * Minimal WebDAV / CalDAV / CardDAV client (RFC 4918, 4791, 6352), enough for Radicale:
 * discovery, collections, objects with ETags and address books.
 */

export interface DavClientOptions {
  /** Server root, e.g. http://127.0.0.1:5232 */
  baseUrl: string;
  username: string;
  password: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export type DavCollectionKind = "calendar" | "addressbook";

export interface DavCollection {
  href: string;
  kind: DavCollectionKind;
  displayName: string;
  /** CalDAV components the collection accepts (VEVENT, VTODO, ...); empty for address books */
  components: string[];
  color: string | null;
  /** Changes on every write to the collection (Radicale: getctag) */
  ctag: string | null;
}

export interface DavObject {
  href: string;
  etag: string | null;
  data: string;
}

export class DavError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly method: string,
    readonly href: string
  ) {
    super(message);
    this.name = "DavError";
  }
}

const NS = {
  dav: "DAV:",
  caldav: "urn:ietf:params:xml:ns:caldav",
  carddav: "urn:ietf:params:xml:ns:carddav",
  cs: "http://calendarserver.org/ns/",
  ical: "http://apple.com/ns/ical/",
};

const xmlParser = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  parseTagValue: false,
  trimValues: false,
  isArray: (name) => ["response", "propstat", "comp", "href"].includes(name),
});

type XmlNode = Record<string, unknown>;

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function textOf(node: unknown): string | null {
  if (node === undefined || node === null) return null;
  if (typeof node === "string") return node;
  if (typeof node === "number" || typeof node === "boolean") return String(node);
  if (Array.isArray(node)) return textOf(node[0]);
  if (typeof node === "object") {
    const t = (node as XmlNode)["#text"];
    return t === undefined ? "" : String(t);
  }
  return null;
}

function firstHref(node: unknown): string | null {
  if (!node || typeof node !== "object") return null;
  return textOf(asArray((node as XmlNode).href)[0])?.trim() || null;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

interface MultistatusEntry {
  href: string;
  /** Props found with a 2xx propstat */
  props: XmlNode;
}

function parseMultistatus(xml: string): MultistatusEntry[] {
  const doc = xmlParser.parse(xml) as XmlNode;
  const multistatus = doc.multistatus as XmlNode | undefined;
  if (!multistatus) return [];
  const out: MultistatusEntry[] = [];
  for (const response of asArray(multistatus.response as XmlNode[])) {
    const href = textOf(asArray(response.href)[0])?.trim();
    if (!href) continue;
    const props: XmlNode = {};
    for (const propstat of asArray(response.propstat as XmlNode[])) {
      const status = textOf(propstat.status) ?? "";
      if (!/\s2\d\d\s/.test(` ${status} `)) continue;
      Object.assign(props, (propstat.prop as XmlNode) ?? {});
    }
    out.push({ href, props });
  }
  return out;
}

function hrefPath(href: string): string {
  try {
    return decodeURIComponent(new URL(href, "http://x").pathname);
  } catch {
    return href;
  }
}

/** Collections compare by path: servers may return them encoded or with a host. */
export function hrefKey(href: string): string {
  return hrefPath(href).replace(/\/+$/, "");
}

export function sameHref(a: string, b: string): boolean {
  return hrefKey(a) === hrefKey(b);
}

/** Match the first resource, just as a linear sameHref search would. */
export function indexResources<T extends { href: string }>(resources: T[]) {
  const index = new Map<string, T>();
  for (const resource of resources) {
    const key = hrefKey(resource.href);
    if (!index.has(key)) index.set(key, resource);
  }
  return (href: string) => index.get(hrefKey(href));
}

/** Parses an object when first asked, once: most items on the phone did not change since the last sync. */
export function parsedOnce<T>(parse: () => T | null): () => T | null {
  let value: T | null | undefined;
  return () => {
    if (value === undefined) {
      value = null; // stays null when the parser throws
      value = parse();
    }
    return value;
  };
}

export class DavClient {
  private readonly fetchImpl: typeof fetch;
  private readonly authHeader: string;
  private readonly timeoutMs: number;
  private homeHrefs: { calendar: string; addressbook: string } | null = null;

  constructor(private readonly options: DavClientOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.authHeader = `Basic ${Buffer.from(`${options.username}:${options.password}`).toString("base64")}`;
    this.timeoutMs = options.timeoutMs ?? 15000;
  }

  /** Absolute URL of an href (server-absolute path or full URL on the configured origin) */
  urlOf(href: string): string {
    const base = new URL(this.options.baseUrl.replace(/\/*$/, "/"));
    const resolved = new URL(href, base);
    if (resolved.origin !== base.origin) {
      throw new Error("Refusing cross-origin DAV href");
    }
    return resolved.toString();
  }

  /** Object ids must name a single file in an allowed collection. */
  objectParent(id: string, extension: "ics" | "vcf"): string | null {
    if (/[?#\\]/.test(id)) return null;
    try {
      this.urlOf(id);
      const start = id.lastIndexOf("/") + 1;
      const name = decodeURIComponent(id.slice(start));
      if (/[\/\\\0]/.test(name) || !name.toLowerCase().endsWith("." + extension)) return null;
      return id.slice(0, start);
    } catch {
      return null;
    }
  }

  async request(
    method: string,
    href: string,
    init: { body?: string; headers?: Record<string, string>; okStatuses?: number[] } = {}
  ): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: this.authHeader,
      ...(init.body !== undefined ? { "Content-Type": "application/xml; charset=utf-8" } : {}),
      ...init.headers,
    };
    const signal = AbortSignal.timeout(this.timeoutMs);
    let url = this.urlOf(href);
    let res: Response;
    for (let redirects = 0; ; redirects++) {
      res = await this.fetchImpl(url, { method, headers, body: init.body, signal, redirect: "manual" });
      const location = res.headers.get("location");
      if (!location || ![301, 302, 307, 308].includes(res.status)) break;
      await res.body?.cancel().catch(() => undefined);
      if (redirects >= 5) throw new Error("Too many DAV redirects");
      url = this.urlOf(new URL(location, url).href);
    }
    const ok = init.okStatuses ? init.okStatuses.includes(res.status) : res.ok;
    if (!ok) {
      const text = await res.text().catch(() => "");
      const hint =
        res.status === 401
          ? " (wrong CALDAV_USERNAME / CALDAV_PASSWORD?)"
          : res.status === 412
            ? " (the item changed on the server in the meantime)"
            : "";
      throw new DavError(
        `${method} ${hrefPath(href)} failed: HTTP ${res.status}${hint}${text ? ` - ${text.slice(0, 200)}` : ""}`,
        res.status,
        method,
        href
      );
    }
    return res;
  }

  private async propfind(href: string, depth: "0" | "1", propXml: string): Promise<MultistatusEntry[]> {
    const body =
      `<?xml version="1.0" encoding="utf-8"?>` +
      `<d:propfind xmlns:d="${NS.dav}" xmlns:c="${NS.caldav}" xmlns:card="${NS.carddav}" xmlns:cs="${NS.cs}" xmlns:ic="${NS.ical}">` +
      `<d:prop>${propXml}</d:prop></d:propfind>`;
    const res = await this.request("PROPFIND", href, { body, headers: { Depth: depth } });
    return parseMultistatus(await res.text());
  }

  /** Calendar and address-book home sets of the logged-in user (cached). */
  async discoverHomes(): Promise<{ calendar: string; addressbook: string }> {
    if (this.homeHrefs) return this.homeHrefs;
    const root = await this.propfind("/", "0", "<d:current-user-principal/>");
    const principal =
      firstHref(root[0]?.props["current-user-principal"]) ?? `/${encodeURIComponent(this.options.username)}/`;
    const homes = await this.propfind(principal, "0", "<c:calendar-home-set/><card:addressbook-home-set/>");
    const props = homes[0]?.props ?? {};
    this.homeHrefs = {
      calendar: firstHref(props["calendar-home-set"]) ?? principal,
      addressbook: firstHref(props["addressbook-home-set"]) ?? principal,
    };
    return this.homeHrefs;
  }

  async listCollections(): Promise<DavCollection[]> {
    const homes = await this.discoverHomes();
    const hrefs = sameHref(homes.calendar, homes.addressbook)
      ? [homes.calendar]
      : [homes.calendar, homes.addressbook];
    const out: DavCollection[] = [];
    for (const home of hrefs) {
      const entries = await this.propfind(
        home,
        "1",
        "<d:resourcetype/><d:displayname/><c:supported-calendar-component-set/><ic:calendar-color/><cs:getctag/>"
      );
      for (const entry of entries) {
        if (sameHref(entry.href, home)) continue;
        const resourcetype = (entry.props.resourcetype ?? {}) as XmlNode;
        const kind: DavCollectionKind | null =
          "calendar" in resourcetype ? "calendar" : "addressbook" in resourcetype ? "addressbook" : null;
        if (!kind) continue;
        const compSet = entry.props["supported-calendar-component-set"] as XmlNode | undefined;
        const components = asArray(compSet?.comp as XmlNode[])
          .map((c) => String(c["@_name"] ?? "").toUpperCase())
          .filter(Boolean);
        const segment = hrefPath(entry.href).replace(/\/+$/, "").split("/").pop() ?? entry.href;
        out.push({
          href: entry.href,
          kind,
          displayName: textOf(entry.props.displayname)?.trim() || segment,
          components: kind === "calendar" && components.length === 0 ? ["VEVENT", "VTODO", "VJOURNAL"] : components,
          color: textOf(entry.props["calendar-color"])?.trim() || null,
          ctag: textOf(entry.props.getctag)?.trim() || null,
        });
      }
    }
    return out;
  }

  /** Calendar objects of one component type, optionally only those overlapping [start, end). */
  async listCalendarObjects(
    collectionHref: string,
    component: "VEVENT" | "VTODO" | "VJOURNAL",
    range?: { start: Date; end: Date }
  ): Promise<DavObject[]> {
    const toIcalUtc = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const timeRange = range
      ? `<c:time-range start="${toIcalUtc(range.start)}" end="${toIcalUtc(range.end)}"/>`
      : "";
    const body =
      `<?xml version="1.0" encoding="utf-8"?>` +
      `<c:calendar-query xmlns:d="${NS.dav}" xmlns:c="${NS.caldav}">` +
      `<d:prop><d:getetag/><c:calendar-data/></d:prop>` +
      `<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="${component}">${timeRange}</c:comp-filter></c:comp-filter></c:filter>` +
      `</c:calendar-query>`;
    const res = await this.request("REPORT", collectionHref, { body, headers: { Depth: "1" } });
    return parseMultistatus(await res.text())
      .map((e) => ({
        href: e.href,
        etag: textOf(e.props.getetag)?.trim() || null,
        data: textOf(e.props["calendar-data"]) ?? "",
      }))
      .filter((o) => o.data.includes("BEGIN:"));
  }

  async listAddressObjects(collectionHref: string): Promise<DavObject[]> {
    const body =
      `<?xml version="1.0" encoding="utf-8"?>` +
      `<card:addressbook-query xmlns:d="${NS.dav}" xmlns:card="${NS.carddav}">` +
      `<d:prop><d:getetag/><card:address-data/></d:prop>` +
      `</card:addressbook-query>`;
    // Node 22's fetch can abort the process in Parser.finish when Radicale
    // closes a large compressed response while the decompressor is paused.
    const res = await this.request("REPORT", collectionHref, {
      body, headers: { Depth: "1", "Accept-Encoding": "identity" },
    });
    return parseMultistatus(await res.text())
      .map((e) => ({
        href: e.href,
        etag: textOf(e.props.getetag)?.trim() || null,
        data: textOf(e.props["address-data"]) ?? "",
      }))
      .filter((o) => o.data.includes("BEGIN:"));
  }

  async getObject(href: string): Promise<DavObject | null> {
    const res = await this.request("GET", href, { okStatuses: [200, 404] });
    if (res.status === 404) return null;
    return { href, etag: res.headers.get("etag"), data: await res.text() };
  }

  /**
   * Writes an object: by default only if it does not exist yet; with ifMatch only if it still
   * has that ETag; with overwrite in any case. Returns the new ETag when the server sends one.
   */
  async putObject(
    href: string,
    data: string,
    contentType: "text/calendar" | "text/vcard",
    options: { ifMatch?: string; overwrite?: boolean } = {}
  ): Promise<string | null> {
    const headers: Record<string, string> = { "Content-Type": `${contentType}; charset=utf-8` };
    if (options.ifMatch) headers["If-Match"] = options.ifMatch;
    else if (!options.overwrite) headers["If-None-Match"] = "*";
    const res = await this.request("PUT", href, { body: data, headers });
    const etag = res.headers.get("etag");
    await res.body?.cancel().catch(() => undefined);
    if (etag) return etag;
    const fresh = await this.propfind(href, "0", "<d:getetag/>");
    return textOf(fresh[0]?.props.getetag)?.trim() || null;
  }

  async deleteObject(href: string, ifMatch?: string): Promise<void> {
    const res = await this.request("DELETE", href, {
      headers: ifMatch ? { "If-Match": ifMatch } : {},
      okStatuses: [200, 204, 404],
    });
    await res.body?.cancel().catch(() => undefined);
  }

  /** Inventory with ETags, including any resources that a component-specific REPORT would omit. */
  async inventory(href: string) {
    const entries = await this.propfind(href, "1", "<d:getetag/>");
    const resources = entries.map((entry) => ({
      href: entry.href,
      etag: textOf(entry.props.getetag)?.trim() || null,
    }));
    const collection = resources.find((item) => sameHref(item.href, href));
    if (!collection) throw new Error(`Incomplete inventory for ${href}`);
    const items = resources.filter((item) => item !== collection);
    if (items.some((item) => !sameHref(item.href.replace(/[^/]+$/, ""), href) || !item.etag)) {
      throw new Error(`Unsafe or unversioned resources in ${href}`);
    }
    return { etag: collection.etag, items };
  }

  async makeAddressBook(href: string, displayName: string): Promise<void> {
    const body =
      `<?xml version="1.0" encoding="utf-8"?>` +
      `<d:mkcol xmlns:d="${NS.dav}" xmlns:card="${NS.carddav}"><d:set><d:prop>` +
      `<d:resourcetype><d:collection/><card:addressbook/></d:resourcetype>` +
      `<d:displayname>${xmlEscape(displayName)}</d:displayname>` +
      `</d:prop></d:set></d:mkcol>`;
    const res = await this.request("MKCOL", href, { body, okStatuses: [201] });
    await res.body?.cancel().catch(() => undefined);
  }
}
