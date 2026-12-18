import { z } from "zod";
import type { ApprovalService } from "../services/approval.service.js";
import type { CalendarService, EventItem } from "../services/calendar.service.js";
import type { ContactItem, ContactService } from "../services/contact.service.js";
import type { ConversationService } from "../services/conversation.service.js";
import type { SimpleRecurrence } from "../services/dav/icalendar.js";
import { defineTool, type ToolDefinition } from "./define.js";

/**
 * Calendar and contact tools (Edoardo's Radicale CalDAV/CardDAV server). TODOs are reminders
 * (reminder.tools.ts): their task lists are synced with the phone by ReminderTaskSyncService.
 * Exposed to the Telegram brain and over MCP like every other registry tool.
 */

export interface PersonalDataToolServices {
  conversationService?: ConversationService;
  calendarService?: CalendarService;
  contactService?: ContactService;
  approvalService: ApprovalService;
}

const RECURRENCE = z.enum(["none", "daily", "weekly", "monthly"]);
function compactEvent(e: EventItem) {
  return {
    id: e.id,
    title: e.title,
    start: e.start,
    end: e.end,
    ...(e.allDay ? { allDay: true } : {}),
    ...(e.location ? { location: e.location } : {}),
    ...(e.description ? { description: e.description.slice(0, 500) } : {}),
    ...(e.recurring ? { recurring: true, rrule: e.rrule } : {}),
    ...(e.status && e.status !== "CONFIRMED" ? { status: e.status } : {}),
    calendar: e.calendar,
  };
}

function compactContact(c: ContactItem) {
  return {
    id: c.id,
    name: c.fullName,
    ...(c.emails.length ? { emails: c.emails.map((e) => (e.types.length ? `${e.value} (${e.types.join(",")})` : e.value)) } : {}),
    ...(c.phones.length ? { phones: c.phones.map((p) => (p.types.length ? `${p.value} (${p.types.join(",")})` : p.value)) } : {}),
    ...(c.organization ? { organization: c.organization } : {}),
    ...(c.birthday ? { birthday: c.birthday } : {}),
    ...(c.note ? { note: c.note.slice(0, 300) } : {}),
    ...(c.addresses.length ? { addresses: c.addresses } : {}),
    addressBook: c.addressBook,
  };
}

const DATE_OR_DATETIME =
  "ISO-8601 date-time with offset (e.g. 2026-12-18T15:00:00+01:00) or YYYY-MM-DD for all-day. Convert relative times ('domani alle 15') using the current time, Europe/Rome.";

const CONTACT_VALUES = z
  .array(z.object({ value: z.string().min(1), types: z.array(z.string()).optional() }))
  .optional();

export function buildPersonalDataTools(services: PersonalDataToolServices): ToolDefinition[] {
  const { calendarService, contactService, approvalService, conversationService } = services;
  const tools: ToolDefinition[] = [];

  if (calendarService) {

    tools.push(
      defineTool({
        name: "list_calendars",
        category: "calendar",
        kind: "read",
        description:
          "List Edoardo's calendars on his CalDAV server (Radicale), shown on his phone. For TODOs use the reminder tools (list_reminders, list_reminder_lists).",
        shape: {},
        execute: async () => calendarService.listCalendars(),
      }),

      // ---------------- events
      defineTool({
        name: "list_calendar_events",
        category: "calendar",
        kind: "read",
        description:
          "List calendar events (recurring ones expanded into occurrences) between from and to. Use for 'cosa ho domani?', 'sono libero giovedì?', 'quando è la riunione con X?'.",
        shape: {
          from: z.string().min(1).describe("ISO-8601 start of the range"),
          to: z.string().min(1).describe("ISO-8601 end of the range"),
          calendar: z.string().optional().describe("Calendar name or slug; default all calendars"),
          query: z.string().optional().describe("Only events whose title/location/description contain this"),
          limit: z.number().int().min(1).max(500).optional(),
        },
        execute: async (args) =>
          (await calendarService.listEvents({ from: args.from, to: args.to, calendar: args.calendar, query: args.query, limit: args.limit })).map(compactEvent),
      }),

      defineTool({
        name: "create_calendar_event",
        category: "calendar",
        kind: "safe_write",
        description: "Create an event in Edoardo's calendar (default calendar unless one is named). Without end it lasts 1 hour (or 1 day if all-day).",
        shape: {
          title: z.string().min(1),
          start: z.string().min(1).describe(DATE_OR_DATETIME),
          end: z.string().optional().describe("Same format as start; for all-day events the day after the last day"),
          location: z.string().optional(),
          description: z.string().optional(),
          recurrence: RECURRENCE.optional(),
          calendar: z.string().optional(),
        },
        execute: async (args) =>
          compactEvent(
            await calendarService.createEvent({
              title: args.title,
              start: args.start,
              end: args.end,
              location: args.location,
              description: args.description,
              recurrence: args.recurrence as SimpleRecurrence | undefined,
              calendar: args.calendar,
            })
          ),
      }),

      defineTool({
        name: "update_calendar_event",
        category: "calendar",
        kind: "safe_write",
        description:
          "Change an event (id from list_calendar_events). Changing only start keeps its duration. For a recurring event this changes the whole series.",
        shape: {
          event_id: z.string().min(1),
          title: z.string().optional(),
          start: z.string().optional().describe(DATE_OR_DATETIME),
          end: z.string().optional(),
          location: z.string().optional().describe("Empty string removes it"),
          description: z.string().optional().describe("Empty string removes it"),
          recurrence: RECURRENCE.optional(),
        },
        execute: async (args) =>
          compactEvent(
            await calendarService.updateEvent(args.event_id, {
              title: args.title,
              start: args.start,
              end: args.end,
              location: args.location,
              description: args.description,
              recurrence: args.recurrence as SimpleRecurrence | undefined,
            })
          ),
      }),

      defineTool({
        name: "delete_calendar_event",
        category: "calendar",
        kind: "permission_required",
        description: "Propose deleting an event (whole series if recurring). Edoardo approves it with a button before it is deleted.",
        shape: { event_id: z.string().min(1) },
        execute: async (args, ctx) => {
          const event = await calendarService.getEvent(args.event_id);
          const when = event.allDay ? event.start : new Date(event.start).toLocaleString("it-IT", { timeZone: "Europe/Rome" });
          const action = approvalService.createPendingAction({
            actionType: "delete_calendar_event",
            sourceConversationId: ctx.conversationId ?? null,
            payload: { eventId: args.event_id },
            previewText: `Eliminare l'evento "${event.title}" (${when}${event.recurring ? ", tutta la serie" : ""}) dal calendario ${event.calendar}?`,
            requestedBy: ctx.source,
            ttlMinutes: 240,
          });
          ctx.createdPendingActions.push(action);
          return { status: "pending_confirmation", actionId: action.id, preview: action.previewText };
        },
      })
    );
  }

  const senders = conversationService?.senderContacts;
  if (senders && conversationService) {
    tools.push(defineTool({
      name: "get_contact_messages",
      category: "contacts",
      kind: "read",
      description:
        "Recent incoming messages from one saved contact across Telegram and WhatsApp DMs and groups. Each result identifies the original chat. Use list_reminders with the same contact_id for related tasks.",
      shape: {
        contact_id: z.string().min(1).describe("Exact contact id from search_contacts"),
        limit: z.number().int().min(1).max(100).optional(),
      },
      execute: async (args) => {
        if (!senders.ready) await senders.refresh();
        return conversationService.getRecentMessagesAcrossAll(args.limit ?? 20, args.contact_id);
      },
    }));

    tools.push(defineTool({
      name: "set_sender_contact",
      category: "contacts",
      kind: "safe_write",
      description:
        "Only on Edoardo's request, associate a WhatsApp or Telegram sender with a CardDAV contact in every chat on that platform. Read the specific incoming message and search_contacts first. If either is ambiguous, ask Edoardo. Never match by display name alone.",
      shape: {
        message_id: z.string().min(1).describe("Toro message ID from read_whatsapp_chat, read_telegram_chat or search_conversations"),
        mode: z.enum(["manual", "off", "auto"]).describe("manual links the sender, off unlinks and prevents matching, auto restores phone matching"),
        contact_id: z.string().min(1).optional().describe("Required for manual mode, from search_contacts"),
      },
      execute: async (args) => {
        if (args.mode === "manual") await senders.refresh();
        const message = conversationService.getMessage(args.message_id);
        const chat = message && conversationService.getConversationById(message.conversationId);
        if (!message || !chat) throw new Error("Message unavailable. Choose a stored incoming message.");
        const contact = senders.setLink(chat.source, message, args.mode, args.contact_id);
        return { mode: args.mode, source: chat.source, sender: message.senderName, contact: contact ?? null };
      },
    }));
  }

  if (contactService) {
    tools.push(
      defineTool({
        name: "search_contacts",
        category: "contacts",
        kind: "read",
        description:
          "Find Edoardo's contacts (CardDAV address book) by name (accents and word order ignored), email, company or phone number (+39 333 1234567 matches 3331234567). Use it to get someone's email/phone or to put a name on a number.",
        shape: {
          query: z.string().min(1),
          limit: z.number().int().min(1).max(50).optional(),
          address_book: z.string().optional(),
        },
        execute: async (args) =>
          (await contactService.search(args.query, { limit: args.limit, addressBook: args.address_book })).map(compactContact),
      }),

      defineTool({
        name: "get_contact",
        category: "contacts",
        kind: "read",
        description: "Read one contact by id (from search_contacts).",
        shape: { contact_id: z.string().min(1) },
        execute: async (args) => compactContact(await contactService.get(args.contact_id)),
      }),

      defineTool({
        name: "create_contact",
        category: "contacts",
        kind: "safe_write",
        description: "Add a contact to Edoardo's address book (synced to his phone). Search first to avoid duplicates.",
        shape: {
          full_name: z.string().min(1),
          given_name: z.string().optional(),
          family_name: z.string().optional(),
          emails: CONTACT_VALUES.describe("e.g. [{value:'a@b.it', types:['work']}]"),
          phones: CONTACT_VALUES.describe("e.g. [{value:'+39 333 1234567', types:['cell']}]"),
          organization: z.string().optional(),
          birthday: z.string().optional().describe("YYYY-MM-DD"),
          note: z.string().optional(),
          address_book: z.string().optional(),
        },
        execute: async (args) =>
          compactContact(
            await contactService.create({
              fullName: args.full_name,
              givenName: args.given_name,
              familyName: args.family_name,
              emails: args.emails?.map((e) => ({ value: e.value, types: e.types ?? [] })),
              phones: args.phones?.map((p) => ({ value: p.value, types: p.types ?? [] })),
              organization: args.organization,
              birthday: args.birthday,
              note: args.note,
              addressBook: args.address_book,
            })
          ),
      }),

      defineTool({
        name: "update_contact",
        category: "contacts",
        kind: "safe_write",
        description:
          "Change a contact (id from search_contacts). emails/phones replace the whole list: pass the existing ones too when adding one.",
        shape: {
          contact_id: z.string().min(1),
          full_name: z.string().optional(),
          given_name: z.string().optional(),
          family_name: z.string().optional(),
          emails: CONTACT_VALUES,
          phones: CONTACT_VALUES,
          organization: z.string().optional(),
          birthday: z.string().nullable().optional(),
          note: z.string().optional(),
        },
        execute: async (args) =>
          compactContact(
            await contactService.update(args.contact_id, {
              fullName: args.full_name,
              givenName: args.given_name,
              familyName: args.family_name,
              emails: args.emails?.map((e) => ({ value: e.value, types: e.types ?? [] })),
              phones: args.phones?.map((p) => ({ value: p.value, types: p.types ?? [] })),
              organization: args.organization,
              birthday: args.birthday,
              note: args.note,
            })
          ),
      })
    );
  }

  return tools;
}
