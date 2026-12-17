import type { AppConfig } from "../config/env.js";
import type { ApprovalService } from "./approval.service.js";
import { CalendarService, createDavClient, isDavConfigured } from "./calendar.service.js";
import { ContactService } from "./contact.service.js";

export interface PersonalDataServices {
  calendarService?: CalendarService;
  contactService?: ContactService;
}

/** Calendar/tasks/contacts services when CALDAV_* is configured, else none (the tools stay hidden). */
export function createPersonalDataServices(
  config: AppConfig,
  approvalService?: ApprovalService,
  fetchImpl?: typeof fetch
): PersonalDataServices {
  if (!isDavConfigured(config)) return {};
  const client = createDavClient(config, fetchImpl);
  const calendarService = new CalendarService(client, {
    reminderListSlug: config.CALDAV_REMINDER_LIST,
    reminderListName: "Toro",
    defaultEventCalendar: config.CALDAV_EVENT_CALENDAR,
  });
  const contactService = new ContactService(client, {
    defaultAddressBookSlug: config.CARDDAV_ADDRESS_BOOK,
    defaultAddressBookName: "Contatti",
  });
  approvalService?.registerHandler("delete_calendar_event", async (payload) =>
    calendarService.deleteEvent(String(payload.eventId))
  );
  return { calendarService, contactService };
}
