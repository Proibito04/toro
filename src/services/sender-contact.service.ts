import { createHash } from "node:crypto";
import type { ToroDatabase } from "../db/client.js";
import type { MessageRow, senderContacts } from "../db/schema.js";
import type { Logger } from "../utils/logger.js";
import type { ContactService } from "./contact.service.js";
import { phoneDigits } from "./dav/icalendar.js";

/** Only this subset of a card travels with an incoming message. */
export interface SenderContact {
  id: string;
  name: string;
  organization?: string;
}

export type ChatMessage = MessageRow & { contact?: SenderContact };
type Identity = typeof senderContacts.$inferSelect;
type Sender = Pick<MessageRow, "role" | "senderId">;

export function senderLabel(message: Pick<ChatMessage, "senderName" | "contact">): string | null {
  const c = message.contact;
  if (!c) return message.senderName;
  return c.organization ? `${c.name} (${c.organization})` : c.name;
}

// Telegram user IDs and WhatsApp LIDs are never phone numbers. A device
// suffix is not part of a WhatsApp account's identity.
function senderKey(source: string, sender: Sender): string | null {
  const id = sender.senderId;
  if (sender.role !== "member" || !id) return null;
  if (source === "telegram_user") return /^[1-9]\d*$/.test(id) ? id : null;
  if (source !== "whatsapp") return null;
  const match = /^(\d+)(?::\d+)?@(lid|s\.whatsapp\.net)$/.exec(id);
  return match ? `${match[1]}@${match[2]}` : null;
}

function phoneKey(value: string): string | null {
  // Ignore extensions, short codes and partial/suffix matches. Keep the
  // extra number provided by the platform out of message metadata.
  const text = value.trim().replace(/^tel:/i, "");
  if (!/^\+?[\d\s().-]+$/.test(text)) return null;
  const digits = phoneDigits(text);
  if (!/^[1-9]\d{6,14}$/.test(digits)) return null;
  return createHash("sha256").update(digits).digest("hex");
}

function label(value: string): string {
  return value.replace(/\s+/gu, " ").trim().slice(0, 100);
}

export function trackedSenders(database: ToroDatabase): { source: string; senderId: string }[] {
  return database.sqlite.prepare(`
    SELECT DISTINCT c.source, m.sender_id AS senderId FROM messages m
    JOIN conversations c ON c.id = m.conversation_id
    WHERE m.role = 'member' AND c.source IN ('whatsapp', 'telegram_user') AND m.sender_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM chat_exclusions x WHERE x.source = c.source AND x.external_id = c.external_id)
  `).all() as { source: string; senderId: string }[];
}

/** A sender may still be active in another tracked chat. Keep explicit choices. */
export function pruneSenderPhones(database: ToroDatabase): void {
  const known = database.sqlite.prepare("SELECT source, sender_id AS id FROM sender_contacts WHERE phone_key IS NOT NULL")
    .all() as { source: string; id: string }[];
  if (!known.length) return;
  const active = new Set(trackedSenders(database).map(({ source, senderId }) =>
    `${source}:${senderKey(source, { role: "member", senderId })}`
  ));
  const clear = database.sqlite.prepare("UPDATE sender_contacts SET phone_key = NULL WHERE source = ? AND sender_id = ?");
  for (const { source, id } of known) {
    if (!active.has(`${source}:${id}`)) clear.run(source, id);
  }
  database.sqlite.prepare("DELETE FROM sender_contacts WHERE mode = 'auto' AND phone_key IS NULL").run();
}

/** CardDAV reads run in the background. Chat ingestion and notification timers never wait on DAV. */
export class SenderContactService {
  private byId = new Map<string, SenderContact>();
  private byPhone = new Map<string, SenderContact | null>();
  private refreshing?: Promise<boolean>;
  private timer?: NodeJS.Timeout;
  private loaded = false;

  constructor(
    private readonly database: ToroDatabase,
    private readonly contacts: Pick<ContactService, "allContacts">,
    private readonly logger: Logger
  ) {}

  start(): void {
    if (this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), 60_000);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** False when the address book did not answer. */
  refresh(): Promise<boolean> {
    this.refreshing ??= this.load().then(() => true, () => {
      this.logger.warn("Cannot refresh CardDAV sender names. Keeping the last successful lookup.");
      return false;
    }).finally(() => { this.refreshing = undefined; });
    return this.refreshing;
  }

  private async load(): Promise<void> {
    const cards = await this.contacts.allContacts();
    const byId = new Map<string, SenderContact>();
    const byPhone = new Map<string, SenderContact | null>();
    for (const card of cards) {
      const organization = label(card.organization);
      const contact = { id: card.id, name: label(card.fullName), ...(organization ? { organization } : {}) };
      byId.set(card.id, contact);
      for (const phone of card.phones) {
        const key = phoneKey(phone.value);
        if (!key) continue;
        const previous = byPhone.get(key);
        // Repeated fields on one card are fine, two distinct cards are ambiguous.
        byPhone.set(key, previous === undefined || previous?.id === card.id ? contact : null);
      }
    }
    this.byId = byId;
    this.byPhone = byPhone;
    this.loaded = true;
  }

  /** A cold start without DAV must not hide a reminder's saved attribution. */
  get ready(): boolean {
    return this.loaded;
  }

  /** Whether the last successful lookup has this contact. */
  has(contactId: string): boolean {
    return this.byId.has(contactId);
  }

  /** Record only numbers supplied by the messaging client, never names or text from a message. */
  observePhone(source: string, sender: Sender, phone: string): void {
    const id = senderKey(source, sender);
    const key = phoneKey(phone);
    if (!id || !key || id.endsWith("@s.whatsapp.net")) return;
    this.database.sqlite.prepare(`
      INSERT INTO sender_contacts (source, sender_id, phone_key) VALUES (?, ?, ?)
      ON CONFLICT(source, sender_id) DO UPDATE SET phone_key = excluded.phone_key
      WHERE phone_key IS NOT excluded.phone_key
    `).run(source, id, key);
  }

  /** Baileys can resolve these opaque IDs from its local mapping store on reconnect. */
  whatsappLids(): string[] {
    return trackedSenders(this.database)
      .filter(({ source, senderId }) => source === "whatsapp" && /^\d+(?::\d+)?@lid$/.test(senderId))
      .map(({ senderId }) => senderId);
  }

  resolve(source: string, sender: Sender): SenderContact | undefined {
    const id = senderKey(source, sender);
    if (!id) return;
    const link = this.database.sqlite.prepare(`
      SELECT mode, contact_id AS contactId, phone_key AS phoneKey
      FROM sender_contacts WHERE source = ? AND sender_id = ?
    `).get(source, id) as Pick<Identity, "mode" | "contactId" | "phoneKey"> | undefined;
    if (link?.mode === "off") return;
    if (link?.mode === "manual") return this.byId.get(link.contactId!);
    const key = id.endsWith("@s.whatsapp.net") ? phoneKey(id.split("@")[0]) : link?.phoneKey;
    return key ? this.byPhone.get(key) ?? undefined : undefined;
  }

  setLink(source: string, sender: Sender, mode: Identity["mode"], contactId?: string): SenderContact | undefined {
    const id = senderKey(source, sender);
    if (!id) throw new Error("Choose an incoming WhatsApp or Telegram message with an identifiable sender.");
    if (mode === "manual" && (!contactId || !this.has(contactId))) {
      throw new Error("Choose an existing contact_id from search_contacts.");
    }
    this.database.sqlite.prepare(`
      INSERT INTO sender_contacts (source, sender_id, mode, contact_id) VALUES (?, ?, ?, ?)
      ON CONFLICT(source, sender_id) DO UPDATE SET mode = excluded.mode, contact_id = excluded.contact_id
    `).run(source, id, mode, mode === "manual" ? contactId : null);
    return this.resolve(source, sender);
  }
}
