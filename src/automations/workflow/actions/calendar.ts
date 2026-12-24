import { z } from "zod";
import {
  WorkflowStepError,
  type ActionDefinition,
  type WorkflowActionContext,
} from "../types.js";

function requireCalendar(ctx: WorkflowActionContext) {
  if (!ctx.services.calendar) {
    throw new WorkflowStepError("missing_integration", "Calendar service is not configured.");
  }
  return ctx.services.calendar;
}

function defaultRange(from?: string, to?: string, days = 7): { from: string; to: string } {
  const start = from ? new Date(from) : new Date();
  const end = to ? new Date(to) : new Date(start.getTime() + days * 24 * 3600_000);
  return { from: start.toISOString(), to: end.toISOString() };
}

const calendarDate = z.string().trim()
  .pipe(z.union([z.string().date(), z.string().datetime({ offset: true, local: true })]))
  .refine(value => Number.isFinite(Date.parse(value)), "Use an ISO date or timestamp.");

function validWindow({ from, to }: { from?: string; to?: string }) {
  return !to || Date.parse(to) > (from ? Date.parse(from) : Date.now());
}

const calendarReadSchema = z
  .object({
    from: calendarDate.optional(),
    to: calendarDate.optional(),
    days: z.number().int().min(1).max(365).default(7),
    calendar: z.string().trim().max(120).optional(),
    limit: z.number().int().min(1).max(200).default(100),
  })
  .strict().refine(validWindow, { path: ["to"], message: "The calendar window must end after it starts." });

const calendarSearchSchema = z
  .object({
    query: z.string().trim().min(1).max(200),
    from: calendarDate.optional(),
    to: calendarDate.optional(),
    days: z.number().int().min(1).max(365).default(30),
    calendar: z.string().trim().max(120).optional(),
    limit: z.number().int().min(1).max(200).default(50),
  })
  .strict().refine(validWindow, { path: ["to"], message: "The calendar window must end after it starts." });

const calendarCreateSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    start: calendarDate,
    end: calendarDate.optional(),
    allDay: z.boolean().optional(),
    location: z.string().trim().max(240).optional(),
    description: z.string().trim().max(2000).optional(),
    calendar: z.string().trim().max(120).optional(),
  })
  .strict()
  .refine(({ start, end }) => !end || (start.length === 10) === (end.length === 10), {
    path: ["end"], message: "Use dates for both ends of an all-day event or timestamps for both ends of a timed event.",
  })
  .refine(({ start, allDay }) => allDay === undefined || allDay === (start.length === 10), {
    path: ["allDay"], message: "Use a date for an all-day event and a timestamp for a timed event.",
  })
  .refine(({ start, end }) => !end || Date.parse(end) > Date.parse(start), {
    path: ["end"], message: "The event must end after it starts.",
  });

export const calendarReadAction: ActionDefinition = {
  id: "calendar.read",
  category: "calendar",
  label: "Read calendar events",
  description: "Reads calendar events in a date range.",
  inputSchema: calendarReadSchema,
  inputFields: [
    { name: "from", type: "string", description: "Start ISO-8601 timestamp (defaults to now)" },
    { name: "to", type: "string", description: "End ISO-8601 timestamp" },
    { name: "days", type: "number", defaultValue: 7, description: "Window size in days when `to` is omitted" },
    { name: "calendar", type: "string", description: "Optional calendar name or slug" },
    { name: "limit", type: "number", defaultValue: 100, description: "Maximum events to return" },
  ],
  outputDescription: "Array of calendar event objects",
  requiredIntegrations: ["calendar"],
  permissions: ["read_calendar"],
  previewBehavior: "read_only",
  retryable: true,
  async execute(rawInput, ctx) {
    const input = calendarReadSchema.parse(rawInput);
    const cal = requireCalendar(ctx);
    const range = defaultRange(input.from, input.to, input.days);
    ctx.guard();
    const events = await cal.listEvents({
      from: range.from,
      to: range.to,
      calendar: input.calendar,
      limit: input.limit,
    });
    return {
      output: events,
      preview: { action: "calendar.read", from: range.from, to: range.to, count: events.length },
    };
  },
  async simulate(rawInput, ctx) {
    const input = calendarReadSchema.parse(rawInput);
    const sample = ctx.sampleData?.[ctx.step.id] ?? (ctx.step.output ? ctx.sampleData?.[ctx.step.output] : undefined);
    const range = defaultRange(input.from, input.to, input.days);
    return {
      output: Array.isArray(sample) ? sample : [],
      preview: { action: "calendar.read", from: range.from, to: range.to, simulated: true },
      dependsOnLiveData: true,
      reviewHints: { dataAccessed: ["calendar"] },
    };
  },
};

export const calendarSearchAction: ActionDefinition = {
  id: "calendar.search",
  category: "calendar",
  label: "Search calendar events",
  description: "Searches calendar events by title, location, or description.",
  inputSchema: calendarSearchSchema,
  inputFields: [
    { name: "query", type: "string", required: true, description: "Text query" },
    { name: "from", type: "string", description: "Start ISO-8601 timestamp (defaults to now)" },
    { name: "to", type: "string", description: "End ISO-8601 timestamp" },
    { name: "days", type: "number", defaultValue: 30, description: "Search window in days" },
    { name: "calendar", type: "string", description: "Optional calendar name or slug" },
    { name: "limit", type: "number", defaultValue: 50, description: "Maximum events" },
  ],
  outputDescription: "Array of matching calendar event objects",
  requiredIntegrations: ["calendar"],
  permissions: ["read_calendar"],
  previewBehavior: "read_only",
  retryable: true,
  async execute(rawInput, ctx) {
    const input = calendarSearchSchema.parse(rawInput);
    const cal = requireCalendar(ctx);
    const range = defaultRange(input.from, input.to, input.days);
    ctx.guard();
    const events = await cal.listEvents({
      from: range.from,
      to: range.to,
      query: input.query,
      calendar: input.calendar,
      limit: input.limit,
    });
    return {
      output: events,
      preview: { action: "calendar.search", query: input.query, count: events.length },
    };
  },
  async simulate(rawInput, ctx) {
    const input = calendarSearchSchema.parse(rawInput);
    const sample = ctx.sampleData?.[ctx.step.id] ?? (ctx.step.output ? ctx.sampleData?.[ctx.step.output] : undefined);
    return {
      output: Array.isArray(sample) ? sample : [],
      preview: { action: "calendar.search", query: input.query, simulated: true },
      dependsOnLiveData: true,
      reviewHints: { dataAccessed: ["calendar"] },
    };
  },
};

export const calendarCreateAction: ActionDefinition = {
  id: "calendar.create",
  category: "calendar",
  label: "Create calendar event",
  description: "Creates a new event in Toro's configured CalDAV calendar.",
  inputSchema: calendarCreateSchema,
  inputFields: [
    { name: "title", type: "string", required: true, description: "Event title" },
    { name: "start", type: "string", required: true, description: "Start date/time (ISO-8601)" },
    { name: "end", type: "string", description: "Optional end date/time (ISO-8601)" },
    { name: "allDay", type: "boolean", description: "Use date-only start and end values for an all-day event" },
    { name: "location", type: "string", description: "Optional location" },
    { name: "description", type: "string", description: "Optional notes/description" },
    { name: "calendar", type: "string", description: "Optional target calendar slug" },
  ],
  outputDescription: "Created calendar event object",
  requiredIntegrations: ["calendar"],
  permissions: ["write_calendar"],
  previewBehavior: "side_effect_preview",
  retryable: false,
  approvalCategory: "external_write",
  async execute(rawInput, ctx) {
    const input = calendarCreateSchema.parse(rawInput);
    const cal = requireCalendar(ctx);
    ctx.guard();
    const created = await cal.createEvent(input);
    return {
      output: created,
      outputRef: created.id,
      preview: { action: "calendar.create", title: created.title, start: created.start },
    };
  },
  async simulate(rawInput) {
    const input = calendarCreateSchema.parse(rawInput);
    // CalendarService infers all-day events from date-only inputs and defaults
    // their exclusive end to the next date. Timed events default to one hour.
    const allDay = input.start.length === 10;
    const end = input.end ?? new Date(Date.parse(input.start) + (allDay ? 24 : 1) * 3_600_000)
      .toISOString().slice(0, allDay ? 10 : undefined);
    return {
      output: {
        id: "simulated_event",
        title: input.title,
        start: input.start,
        end,
        allDay,
        simulated: true,
      },
      preview: { action: "calendar.create", title: input.title, start: input.start, end, allDay, simulated: true },
      dependsOnLiveData: false,
    };
  },
};

export const calendarActions: ActionDefinition[] = [
  calendarReadAction,
  calendarSearchAction,
  calendarCreateAction,
];
