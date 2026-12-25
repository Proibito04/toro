import { z } from "zod";
import {
  createReminderInput, listRemindersInput, proposeReminderInput, reminderIdInput, snoozeReminderInput, updateReminderInput,
} from "../contracts/reminder.js";
import type { ReminderRow } from "../db/schema.js";
import type { ApprovalService } from "../services/approval.service.js";
import { addedCategories, taggedTitle } from "../services/categories.js";
import type { CodexService } from "../services/codex.service.js";
import type { ConversationService } from "../services/conversation.service.js";
import type { ReminderListCatalog } from "../services/reminder-lists.js";
import {
  isOpenReminder, normalizeDueAt, reminderProposalPreview, reminderSourceOfMessage, type ReminderService,
} from "../services/reminder.service.js";
import { InvalidInputError } from "../utils/errors.js";
import { defineOperation, type OperationContext } from "./define.js";

export interface ReminderOperationDeps {
  reminderService: ReminderService;
  approvalService: ApprovalService;
  codexService: Pick<CodexService, "getProjectBySlug" | "getProjectById">;
  reminderLists?: ReminderListCatalog;
  conversationService?: ConversationService;
}

const PROPOSAL_TTL_MINUTES = 7 * 24 * 60;
const noInput = z.object({}).strict();

export function createReminderOperations(deps: ReminderOperationDeps) {
  const { reminderService, approvalService, codexService, reminderLists } = deps;
  const category = "second_brain" as const;

  // ---- References: absent stays absent, null clears, unknown is an error (O7) ----
  const projectId = (slug: string | null | undefined) => {
    if (slug == null) return slug;
    const project = codexService.getProjectBySlug(slug);
    if (!project) throw new InvalidInputError(`Unknown project: ${slug}`);
    return project.id;
  };
  /** In project mode, new and listed reminders belong to the active project unless another is given. */
  const scopedProjectId = (slug: string | null | undefined, ctx: OperationContext) => {
    if (slug !== undefined || !ctx.projectScope) return projectId(slug);
    // The project can be removed while the turn runs
    reminderService.requireProject(ctx.projectScope.id);
    return ctx.projectScope.id;
  };
  /** Project mode never creates or proposes a reminder outside a project (P4). */
  const newProjectId = (slug: string | null | undefined, ctx: OperationContext) => {
    if (slug === null && ctx.projectScope) {
      throw new InvalidInputError(
        `This chat works on the project ${ctx.projectScope.slug}. Leave projectSlug out, or name another project.`
      );
    }
    return scopedProjectId(slug, ctx);
  };
  const listSlug = async (list: string | null | undefined) => {
    if (list === undefined) return undefined;
    if (!list?.trim()) return null;
    return reminderLists ? (await reminderLists.resolve(list)).slug : list.trim();
  };

  /** Hashtags become categories only in text typed to the brain. */
  const titleFields = (fields: { title: string; categories?: string[] }, ctx: OperationContext) =>
    ctx.source === "brain" ? taggedTitle(fields.title, fields.categories) : fields;

  // ---- What a model sees ----
  const present = (r: ReminderRow) => ({
    id: r.id,
    title: r.title,
    due: r.dueAt,
    status: isOpenReminder(r) ? "open" : r.status === "cancelled" ? "deleted" : "done",
    categories: r.categories,
    list: reminderLists?.nameOf(r.listSlug) ?? r.listSlug ?? "Senza categoria",
    ...(r.notes ? { notes: r.notes } : {}),
    ...(r.recurrence !== "none" ? { recurrence: r.recurrence } : {}),
    ...(r.projectId ? { project: codexService.getProjectById(r.projectId)?.slug ?? r.projectId } : {}),
    ...(r.source !== "me" || r.contactId ? { source: r.sourceLabel ?? r.source } : {}),
    ...(r.contactId ? { contactId: r.contactId } : {}),
    ...(r.sourceMessageId ? { sourceConversationId: r.sourceConversationId, sourceMessageId: r.sourceMessageId } : {}),
    ...(r.completedAt ? { completedAt: r.completedAt } : {}),
  });

  return {
    list: defineOperation({
      name: "list_reminders",
      kind: "read",
      description:
        "List the owner's reminders, i.e. his TODOs (also on his phone's task app). Default: open ones, dated first by due time, then undated. In project mode, defaults to the active project.",
      input: listRemindersInput,
      http: { method: "GET", path: "/api/reminders" },
      tool: { category, present: (rows: ReminderRow[]) => rows.map(present) },
      run: async ({ status = "open", list, projectSlug, q, limit, ...filter }, ctx) => {
        if (filter.contactId !== undefined) await reminderService.requireContact(filter.contactId);
        return reminderService.list({
          ...filter,
          status: status === "deleted" ? "cancelled" : status,
          listSlug: await listSlug(list),
          projectId: scopedProjectId(projectSlug, ctx) ?? undefined,
          query: q,
          // The Android list asks for more rows as it grows. A model's context cannot
          limit: ctx.forModel ? Math.min(limit ?? 50, 200) : limit,
        });
      },
    }),

    get: defineOperation({
      name: "get_reminder",
      kind: "read",
      description: "One reminder by id.",
      input: reminderIdInput,
      http: { method: "GET", path: "/api/reminders/:id" },
      run: ({ id }) => reminderService.require(id),
    }),

    categories: defineOperation({
      name: "list_reminder_categories",
      kind: "read",
      description: "Reminder categories in use, with open counts.",
      input: noInput,
      http: { method: "GET", path: "/api/reminder-categories" },
      run: () => reminderService.categoriesInUse(),
    }),

    lists: defineOperation({
      name: "list_reminder_lists",
      kind: "read",
      description: "Reminder categories with open counts. A task may have several categories on the same calendar.",
      input: noInput,
      http: { method: "GET", path: "/api/reminder-lists" },
      tool: { category },
      run: async () => (reminderLists ? await reminderLists.lists() : reminderService.categoriesInUse()),
    }),

    create: defineOperation({
      name: "create_reminder",
      kind: "safe_write",
      description:
        "Add a reminder/TODO the owner asked for. With dueAt Toro pings him on Telegram at that time; without, it is a plain TODO. It also shows in his phone's task app. If he did not ask for it, use propose_reminder instead.",
      input: createReminderInput,
      http: { method: "POST", path: "/api/reminders", status: 201 },
      tool: { category, present },
      run: async ({ projectSlug, list, sourceMessageId, ...fields }, ctx) =>
        reminderService.create({
          ...fields,
          ...titleFields(fields, ctx),
          listSlug: await listSlug(list),
          projectId: newProjectId(projectSlug, ctx),
          ...(sourceMessageId
            ? reminderSourceOfMessage(deps.conversationService, sourceMessageId)
            : {
                source: ctx.source === "api" || ctx.source === "mcp" ? ctx.source : "me",
                sourceConversationId: ctx.conversationId ?? null,
              }),
        }),
    }),

    propose: defineOperation({
      name: "propose_reminder",
      kind: "permission_required",
      description:
        "Suggest a reminder/TODO the owner did not ask for (you noticed a deadline, a promise, an appointment). He approves it with a button before it is added. Say in notes why, or where it comes from.",
      input: proposeReminderInput,
      tool: { category },
      run: async ({ projectSlug, list, sourceMessageId, ...fields }, ctx) => {
        // A wrong date must fail here, not when he approves. The payload keeps the text as it was sent
        normalizeDueAt(fields.dueAt);
        const listed = (await listSlug(list)) ?? null;
        const project = newProjectId(projectSlug, ctx) ?? null;
        const origin = sourceMessageId
          ? reminderSourceOfMessage(deps.conversationService, sourceMessageId)
          : { source: "toro", sourceLabel: "Toro", sourceConversationId: ctx.conversationId ?? null };
        const action = approvalService.createPendingAction({
          actionType: "create_reminder",
          projectId: project,
          sourceConversationId: origin.sourceConversationId,
          // Stored: reminderInputFromPayload must keep reading these names (D8)
          payload: {
            ...fields,
            ...titleFields(fields, ctx),
            dueAt: fields.dueAt ?? null,
            notes: fields.notes ?? "",
            listSlug: listed,
            projectId: project,
            ...origin,
          },
          previewText: reminderProposalPreview(fields) + (sourceMessageId ? ` · ${origin.sourceLabel}` : ""),
          requestedBy: ctx.source === "mcp" || ctx.source === "api" ? ctx.source : "brain",
          ttlMinutes: PROPOSAL_TTL_MINUTES,
        });
        ctx.createdPendingActions.push(action);
        return { status: "pending_confirmation", actionId: action.id, preview: action.previewText };
      },
    }),

    update: defineOperation({
      name: "update_reminder",
      kind: "safe_write",
      description: "Change a reminder. Send only the fields to change.",
      input: updateReminderInput,
      http: { method: "PATCH", path: "/api/reminders/:id" },
      tool: { category, present },
      run: async ({ id, projectSlug, list, ...patch }, ctx) => {
        const current = reminderService.require(id);
        if (ctx.source === "brain" && patch.title?.includes("#")) {
          const { title, categories } = taggedTitle(patch.title, patch.categories);
          patch.title = title;
          // Without a list in the call, name the categories only when a hashtag adds one
          patch.categories = patch.categories ? categories : addedCategories(current.categories, categories);
        }
        return reminderService.update(id, {
          ...patch,
          listSlug: await listSlug(list),
          projectId: projectId(projectSlug),
        });
      },
    }),

    complete: defineOperation({
      name: "complete_reminder",
      kind: "safe_write",
      description: "Mark a reminder/TODO done (a recurring one moves on to its next occurrence).",
      input: reminderIdInput,
      http: { method: "POST", path: "/api/reminders/:id/complete" },
      tool: {
        category,
        present: ({ completed, nextReminder }: ReturnType<ReminderService["complete"]>) => ({
          completed: present(completed),
          next: nextReminder ? present(nextReminder) : null,
        }),
      },
      run: ({ id }) => reminderService.complete(id),
    }),

    reopen: defineOperation({
      name: "reopen_reminder",
      kind: "safe_write",
      description: "Reopen a done reminder, or bring back a deleted one.",
      input: reminderIdInput,
      http: { method: "POST", path: "/api/reminders/:id/reopen" },
      tool: { category, present },
      run: ({ id }) => reminderService.reopen(id),
    }),

    snooze: defineOperation({
      name: "snooze_reminder",
      kind: "safe_write",
      description: "Postpone a reminder: by minutes (default 60), or until a given time.",
      input: snoozeReminderInput,
      http: { method: "POST", path: "/api/reminders/:id/snooze" },
      tool: { category, present },
      run: ({ id, minutes = 60, until }) =>
        until ? reminderService.snoozeUntil(id, until) : reminderService.snooze(id, minutes),
    }),

    delete: defineOperation({
      name: "delete_reminder",
      kind: "safe_write",
      description: "Delete a reminder/TODO (also from the phone). reopen_reminder brings it back.",
      input: reminderIdInput,
      http: { method: "DELETE", path: "/api/reminders/:id" },
      tool: { category, present },
      run: ({ id }) => reminderService.delete(id),
    }),
  };
}
