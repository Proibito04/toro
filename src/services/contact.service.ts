import { randomUUID } from "node:crypto";
import { errorMessage } from "../utils/text.js";
import type { DavClient, DavCollection } from "./dav/dav-client.js";
import { sameHref } from "./dav/dav-client.js";
import {
  buildContact,
  ensureContactUid,
  objectFileName,
  parseContact,
  phoneDigits,
  splitVcards,
  type ContactChanges,
  type ContactData,
} from "./dav/icalendar.js";
import { collectionSlug } from "./calendar.service.js";

/** Edoardo's address books on his CardDAV server (Radicale). Contact ids are their server paths. */

export interface ContactItem extends ContactData {
  id: string;
  addressBook: string;
}

export interface ContactImportResult {
  addressBook: string;
  total: number;
  written: number;
  failed: Array<{ name: string; error: string }>;
}

function normalize(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .trim();
}

export class ContactService {
  /** Contacts per address book, refreshed when the book's ctag changes */
  private readonly cache = new Map<string, { ctag: string | null; contacts: ContactItem[] }>();
  private collectionsCache: { at: number; value: DavCollection[] } | null = null;

  constructor(
    private readonly client: DavClient,
    private readonly options: { defaultAddressBookSlug: string; defaultAddressBookName?: string }
  ) {}

  async listAddressBooks(force = false): Promise<DavCollection[]> {
    if (!force && this.collectionsCache && Date.now() - this.collectionsCache.at < 15_000) {
      return this.collectionsCache.value;
    }
    const value = (await this.client.listCollections()).filter((c) => c.kind === "addressbook");
    this.collectionsCache = { at: Date.now(), value };
    return value;
  }

  async ensureAddressBook(slug = this.options.defaultAddressBookSlug, name?: string): Promise<DavCollection> {
    let book = (await this.listAddressBooks()).find((c) => collectionSlug(c) === slug);
    if (book) return book;
    const homes = await this.client.discoverHomes();
    const href = `${homes.addressbook.replace(/\/*$/, "/")}${encodeURIComponent(slug)}/`;
    await this.client.makeAddressBook(href, name ?? this.options.defaultAddressBookName ?? "Contatti");
    book = (await this.listAddressBooks(true)).find((c) => collectionSlug(c) === slug);
    if (!book) throw new Error(`Could not create the address book "${slug}"`);
    return book;
  }

  async resolveAddressBook(query?: string): Promise<DavCollection> {
    if (!query?.trim()) return this.ensureAddressBook();
    const q = normalize(query);
    const all = await this.listAddressBooks();
    const match =
      all.find((c) => sameHref(c.href, query)) ??
      all.find((c) => normalize(collectionSlug(c)) === q) ??
      all.find((c) => normalize(c.displayName) === q);
    if (!match) {
      throw new Error(
        `No address book matches "${query}". Available: ${all.map((c) => `${c.displayName} (${collectionSlug(c)})`).join(", ") || "none"}`
      );
    }
    return match;
  }

  private async contactsOf(book: DavCollection): Promise<ContactItem[]> {
    const cached = this.cache.get(book.href);
    if (cached && book.ctag && cached.ctag === book.ctag) return cached.contacts;
    const contacts: ContactItem[] = [];
    for (const obj of await this.client.listAddressObjects(book.href)) {
      const contact = parseContact(obj.data);
      if (contact) contacts.push({ ...contact, id: obj.href, addressBook: book.displayName });
    }
    contacts.sort((a, b) => a.fullName.localeCompare(b.fullName));
    this.cache.set(book.href, { ctag: book.ctag, contacts });
    return contacts;
  }

  async allContacts(addressBook?: string): Promise<ContactItem[]> {
    const books = addressBook ? [await this.resolveAddressBook(addressBook)] : await this.listAddressBooks(true);
    if (!addressBook) {
      const active = new Set(books.map((b) => b.href));
      for (const href of this.cache.keys()) {
        if (!active.has(href)) this.cache.delete(href);
      }
    }
    const out: ContactItem[] = [];
    for (const book of books) out.push(...(await this.contactsOf(book)));
    return out;
  }

  /**
   * Finds contacts by name (every word must match, accents ignored), email, organization
   * or phone number (the last 8+ digits are compared, so +39 333… matches 333…).
   */
  async search(query: string, options: { addressBook?: string; limit?: number } = {}): Promise<ContactItem[]> {
    const q = normalize(query);
    if (!q) return [];
    const digits = phoneDigits(query);
    const words = q.split(/\s+/).filter(Boolean);
    const scored: Array<{ contact: ContactItem; score: number }> = [];

    for (const contact of await this.allContacts(options.addressBook)) {
      const name = normalize(`${contact.fullName} ${contact.givenName} ${contact.familyName}`);
      let score = 0;
      if (normalize(contact.fullName) === q) score = 100;
      else if (words.every((w) => name.includes(w))) score = 60 + (name.startsWith(words[0]!) ? 10 : 0);
      if (contact.emails.some((e) => normalize(e.value).includes(q))) score = Math.max(score, 80);
      if (contact.organization && normalize(contact.organization).includes(q)) score = Math.max(score, 40);
      if (digits.length >= 6) {
        const tail = digits.slice(-Math.min(digits.length, 9));
        if (contact.phones.some((p) => phoneDigits(p.value).endsWith(tail))) score = Math.max(score, 90);
      }
      if (score > 0) scored.push({ contact, score });
    }
    scored.sort((a, b) => b.score - a.score || a.contact.fullName.localeCompare(b.contact.fullName));
    return scored.slice(0, options.limit ?? 10).map((s) => s.contact);
  }

  private async bookOf(id: string): Promise<DavCollection> {
    const parent = this.client.objectParent(id, "vcf");
    if (parent === null) throw new Error(`Not a contact id: ${id}`);
    const book = (await this.listAddressBooks(true)).find((c) => sameHref(c.href, parent));
    if (!book) throw new Error(`Not a contact id: ${id}`);
    return book;
  }

  async get(id: string): Promise<ContactItem> {
    const book = await this.bookOf(id);
    const obj = await this.client.getObject(id);
    const contact = obj ? parseContact(obj.data) : null;
    if (!contact) throw new Error(`Contact not found: ${id}`);
    return { ...contact, id, addressBook: book.displayName };
  }

  async create(input: ContactChanges & { addressBook?: string }): Promise<ContactItem> {
    if (!input.fullName?.trim() && !input.givenName?.trim() && !input.familyName?.trim()) {
      throw new Error("A contact needs a name");
    }
    const book = await this.resolveAddressBook(input.addressBook);
    const uid = randomUUID();
    const href = `${book.href.replace(/\/*$/, "/")}${objectFileName(uid, "vcf")}`;
    const data = buildContact(null, uid, input);
    await this.client.putObject(href, data, "text/vcard");
    this.cache.delete(book.href);
    return { ...parseContact(data)!, id: href, addressBook: book.displayName };
  }

  async update(id: string, changes: ContactChanges): Promise<ContactItem> {
    const book = await this.bookOf(id);
    const obj = await this.client.getObject(id);
    if (!obj) throw new Error(`Contact not found: ${id}`);
    if (!parseContact(obj.data)) throw new Error(`Not a contact: ${id}`);
    const data = buildContact(obj.data, "", changes);
    await this.client.putObject(id, data, "text/vcard", { ifMatch: obj.etag ?? "*" });
    this.cache.delete(book.href);
    return { ...parseContact(data)!, id, addressBook: book.displayName };
  }

  /** Imports a .vcf export (one or many vCards). Re-importing the same file overwrites, never duplicates. */
  async importVcf(
    text: string,
    options: { addressBook?: string; onProgress?: (done: number, total: number) => void } = {}
  ): Promise<ContactImportResult> {
    const book = options.addressBook ? await this.resolveAddressBook(options.addressBook) : await this.ensureAddressBook();
    const cards = splitVcards(text);
    const result: ContactImportResult = { addressBook: book.displayName, total: cards.length, written: 0, failed: [] };
    let done = 0;
    for (const raw of cards) {
      const { uid, vcard } = ensureContactUid(raw);
      const name = parseContact(vcard)?.fullName ?? uid;
      try {
        const href = `${book.href.replace(/\/*$/, "/")}${objectFileName(uid, "vcf")}`;
        await this.client.putObject(href, vcard, "text/vcard", { overwrite: true });
        result.written++;
      } catch (err) {
        result.failed.push({ name, error: errorMessage(err) });
      }
      options.onProgress?.(++done, cards.length);
    }
    this.cache.delete(book.href);
    return result;
  }
}
