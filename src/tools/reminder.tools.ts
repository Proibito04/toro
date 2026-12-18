import { z } from "zod";
import type { ReminderRow } from "../db/schema.js";
import type { ApprovalService } from "../services/approval.service.js";
import { taggedTitle } from "../services/categories.js";
import type { CodexService } from "../services/codex.service.js";
import type { ConversationService } from "../services/conversation.service.js";
import type { ReminderListCatalog } from "../services/reminder-lists.js";
import {
  reminderSourceOfMessage,
  type ReminderRecurrence,
  type ReminderService,
  type ReminderSource,
  type ReminderStatusFilter,
} from "../services/reminder.service.js";
import { defineTool, type ToolDefinition } from "./define.js";
import type { ToolExecutionContext } from "./registry.js";

/**
 * Reminder (TODO) tools for the Telegram brain and MCP clients. They call the same
 * ReminderService as the Telegram buttons and the REST API, so every path behaves the same.
 */

export interface ReminderToolServices {
  conversationService?: ConversationService;
  reminderService: ReminderService;
  reminderLists?: ReminderListCatalog;
  approvalService: ApprovalService;
  codexService: CodexService;
}

const RECURRENCE = z.enum(["none", "daily", "weekly", "monthly"]);
const DUE =
  "ISO-8601 date-time with offset (e.g. 2026-12-18T15:00:00+01:00). Convert relative times ('domani alle 15') with the current time, Europe/Rome. Omit for a TODO without a date.";

function sourceOf(ctx: ToolExecutionContext): ReminderSource {
  return ctx.source === "mcp" ? "mcp" : ctx.source === "api" ? "api" : "me";
}

export function buildReminderTools(services: ReminderToolServices): ToolDefinition[] {
  const { reminderService, reminderLists, approvalService, codexService } = services;
  const messageId = z.string().min(1).optional().describe("For a task from an incoming chat message, pass its Toro id (msg_...) to retain the sender and source.");
  const fromMessage = (id: string) => reminderSourceOfMessage(services.conversationService, id);

  const titleFields = (args: { title: string; categories?: string[] }, ctx: ToolExecutionContext) =>
    ctx.source === "brain" ? taggedTitle(args.title, args.categories) : { title: args.title, categories: args.categories };
  const listName = (slug: string | null) => reminderLists?.nameOf(slug) ?? slug ?? "Senza categoria";
  const compact = (r: ReminderRow) => ({
    id: r.id,
    title: r.title,
    due: r.dueAt,
    status: r.status === "pending" || r.status === "notified" ? "open" : r.status === "cancelled" ? "deleted" : "done",
    categories: r.categories,
    list: listName(r.listSlug),
    ...(r.notes ? { notes: r.notes } : {}),
    ...(r.recurrence !== "none" ? { recurrence: r.recurrence } : {}),
    ...(r.projectId ? { project: codexService.getProjectById(r.projectId)?.slug ?? r.projectId } : {}),
    ...(r.source !== "me" || r.contactId ? { source: r.sourceLabel ?? r.source } : {}),
    ...(r.contactId ? { contactId: r.contactId } : {}),
    ...(r.sourceMessageId ? { sourceConversationId: r.sourceConversationId, sourceMessageId: r.sourceMessageId } : {}),
    ...(r.completedAt ? { completedAt: r.completedAt } : {}),
  });

  const projectIdOf = (slug: string | undefined, ctx: ToolExecutionContext): string | null | undefined => {
    if (slug) {
      const project = codexService.getProjectBySlug(slug);
      if (!project) throw new Error(`Unknown project: ${slug}`);
      return project.id;
    }
    return ctx.projectScope?.id;
  };

  const listSlugOf = async (list: string | undefined): Promise<string | null | undefined> => {
    if (list === undefined) return undefined;
    if (!reminderLists) return list.trim() || null;
    return (await reminderLists.resolve(list)).slug;
  };

  return [
    defineTool({
      name: "list_reminders",
      category: "second_brain",
      kind: "read",
      description:
        "List Edoardo's reminders, i.e. his TODOs (also on his phone's task app). Default: open ones, dated first by due time, then undated. In project mode, defaults to the active project.",
      shape: {
        status: z.enum(["open", "done", "deleted", "all"]).optional(),
        category: z.string().optional().describe("Exact category, case insensitive. Empty for uncategorized."),
        list: z.string().optional().describe("Legacy alias for category"),
        project_slug: z.string().optional(),
        due_before: z.string().optional().describe("ISO-8601: only reminders due before this (e.g. end of today)"),
        dated: z.boolean().optional().describe("true = only with a date, false = only without"),
        contact_id: z.string().optional().describe("Only tasks from this sender's CardDAV contact, across platforms"),
        query: z.string().optional().describe("Text in the title, notes, categories or source, including sender names"),
        limit: z.number().int().min(1).max(200).optional(),
      },
      execute: async (args, ctx) => {
        const status: ReminderStatusFilter =
          args.status === "deleted" ? "cancelled" : ((args.status ?? "open") as ReminderStatusFilter);
        const rows = reminderService.list({
          status,
          contactId: args.contact_id,
          listSlug: await listSlugOf(args.list),
          category: args.category,
          projectId: projectIdOf(args.project_slug, ctx) ?? undefined,
          dueBefore: args.due_before,
          dated: args.dated,
          query: args.query,
          limit: args.limit ?? 50,
        });
        return rows.map(compact);
      },
    }),

    defineTool({
      name: "list_reminder_lists",
      category: "second_brain",
      kind: "read",
      description: "Reminder categories with open counts. A task may have several categories on the same calendar.",
      shape: {},
      execute: async () => (reminderLists ? reminderLists.lists() : reminderService.categoriesInUse()),
    }),

    defineTool({
      name: "create_reminder",
      category: "second_brain",
      kind: "safe_write",
      description:
        "Add a reminder/TODO Edoardo asked for. With due_at Toro pings him on Telegram at that time; without, it is a plain TODO. It also shows in his phone's task app. If Edoardo did not ask for it, use propose_reminder instead.",
      shape: {
        title: z.string().min(1),
        due_at: z.string().optional().describe(DUE),
        notes: z.string().optional(),
        recurrence: RECURRENCE.optional(),
        categories: z.array(z.string()).optional().describe("All categories, including hashtags from the request. Use [] to clear."),
        list: z.string().optional().describe("Legacy category alias"),
        project_slug: z.string().optional(),
        goal_id: z.string().optional(),
        source_message_id: messageId,
      },
      execute: async (args, ctx) =>
        compact(
          reminderService.create({
            ...titleFields(args, ctx),
            dueAt: args.due_at ?? null,
            notes: args.notes,
            recurrence: (args.recurrence as ReminderRecurrence | undefined) ?? "none",
            listSlug: (await listSlugOf(args.list)) ?? null,
            projectId: projectIdOf(args.project_slug, ctx) ?? null,
            goalId: args.goal_id ?? null,
            ...(args.source_message_id ? fromMessage(args.source_message_id)
              : { source: sourceOf(ctx), sourceConversationId: ctx.conversationId ?? null }),
          })
        ),
    }),

    defineTool({
      name: "propose_reminder",
      category: "second_brain",
      kind: "permission_required",
      description:
        "Suggest a reminder/TODO Edoardo did not ask for (you noticed a deadline, a promise, an appointment). He approves it with a button before it is added.",
      shape: {
        title: z.string().min(1),
        due_at: z.string().optional().describe(DUE),
        notes: z.string().optional().describe("Why / where it comes from"),
        source_message_id: messageId,
        categories: z.array(z.string()).optional().describe("All categories, including hashtags from the request. Use [] to clear."),
        list: z.string().optional().describe("Legacy category alias"),
        project_slug: z.string().optional(),
      },
      execute: async (args, ctx) => {
        const projectId = projectIdOf(args.project_slug, ctx) ?? null;
        const origin = args.source_message_id ? fromMessage(args.source_message_id)
          : { source: "toro", sourceLabel: "Toro", sourceConversationId: ctx.conversationId ?? null };
        const action = approvalService.createPendingAction({
          actionType: "create_reminder",
          projectId,
          sourceConversationId: origin.sourceConversationId,
          payload: {
            ...titleFields(args, ctx),
            dueAt: args.due_at ?? null,
            notes: args.notes ?? "",
            listSlug: (await listSlugOf(args.list)) ?? null,
            projectId,
            ...origin,
          },
          previewText: `TODO${args.due_at ? ` (${args.due_at})` : ""}: ${args.title}${args.source_message_id ? ` · ${origin.sourceLabel}` : ""}`,
          requestedBy: ctx.source === "mcp" ? "mcp" : ctx.source === "api" ? "api" : "brain",
          ttlMinutes: 7 * 24 * 60,
        });
        ctx.createdPendingActions.push(action);
        return { status: "pending_confirmation", actionId: action.id, preview: action.previewText };
      },
    }),

    defineTool({
      name: "update_reminder",
      category: "second_brain",
      kind: "safe_write",
      description: "Change a reminder: title, due_at (null removes the date), notes, recurrence, categories or project.",
      shape: {
        reminder_id: z.string().min(1),
        title: z.string().optional(),
        due_at: z.string().nullable().optional().describe(DUE),
        notes: z.string().optional(),
        recurrence: RECURRENCE.optional(),
        categories: z.array(z.string()).optional().describe("All categories, including hashtags from the request. Use [] to clear."),
        list: z.string().optional().describe("Legacy category alias"),
        project_slug: z.string().nullable().optional(),
      },
      execute: async (args, ctx) =>
        compact(
          reminderService.update(args.reminder_id, {
            ...(ctx.source === "brain" && args.title?.includes("#")
              ? taggedTitle(args.title, args.categories ?? reminderService.require(args.reminder_id).categories)
              : { title: args.title, categories: args.categories }),
            dueAt: args.due_at,
            notes: args.notes,
            recurrence: args.recurrence as ReminderRecurrence | undefined,
            listSlug: await listSlugOf(args.list),
            projectId:
              args.project_slug === undefined
                ? undefined
                : args.project_slug === null
                  ? null
                  : (codexService.getProjectBySlug(args.project_slug)?.id ?? null),
          })
        ),
    }),

    defineTool({
      name: "complete_reminder",
      category: "second_brain",
      kind: "safe_write",
      description: "Mark a reminder/TODO done (a recurring one moves on to its next occurrence).",
      shape: { reminder_id: z.string().min(1) },
      execute: async (args) => {
        const res = reminderService.complete(args.reminder_id);
        return { completed: compact(res.completed), next: res.nextReminder ? compact(res.nextReminder) : null };
      },
    }),

    defineTool({
      name: "reopen_reminder",
      category: "second_brain",
      kind: "safe_write",
      description: "Reopen a done reminder, or bring back a deleted one.",
      shape: { reminder_id: z.string().min(1) },
      execute: async (args) => compact(reminderService.reopen(args.reminder_id)),
    }),

    defineTool({
      name: "snooze_reminder",
      category: "second_brain",
      kind: "safe_write",
      description: "Postpone a reminder: by minutes, or until a given time.",
      shape: {
        reminder_id: z.string().min(1),
        minutes: z.number().int().min(1).max(525600).optional(),
        until: z.string().optional().describe("ISO-8601 time to move it to"),
      },
      execute: async (args) => {
        if (args.until) return compact(reminderService.snoozeUntil(args.reminder_id, args.until));
        return compact(reminderService.snooze(args.reminder_id, args.minutes ?? 60));
      },
    }),

    defineTool({
      name: "delete_reminder",
      category: "second_brain",
      kind: "safe_write",
      description: "Delete a reminder/TODO (also from the phone). reopen_reminder brings it back.",
      shape: { reminder_id: z.string().min(1) },
      execute: async (args) => compact(reminderService.delete(args.reminder_id)),
    }),
  ];
}
