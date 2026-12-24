import { z } from "zod";
import type { ApprovalService } from "../services/approval.service.js";
import { isAutomationAction, withoutAutomationDetails } from "./automations.js";
import { defineTool, type ToolDefinition } from "./define.js";

export function buildApprovalTools(approvalService: ApprovalService): ToolDefinition[] {
  /** A model must not decide on an automation's effects, even when told that Edoardo agreed. */
  const assertNotAutomation = ({ action_id, group_id }: { action_id?: string; group_id?: string }) => {
    const rows = [
      ...(group_id ? approvalService.listGroupActions(group_id) : []),
      ...(action_id ? [approvalService.getAction(action_id)] : []),
    ];
    if (rows.some(isAutomationAction)) {
      throw new Error("Edoardo decides on automation approvals himself, with the buttons in Telegram.");
    }
  };

  return [
    defineTool({
      name: "list_pending_actions",
      category: "second_brain",
      kind: "read",
      description: "List all pending actions awaiting Edoardo's approval (Telegram replies, emails, Codex runs, etc.).",
      shape: {
        limit: z.number().int().min(1).max(50).optional(),
      },
      execute: async (args) => approvalService.listPendingActions(args.limit ?? 20).map(withoutAutomationDetails),
    }),

    defineTool({
      name: "approve_pending_action",
      category: "second_brain",
      kind: "safe_write",
      brainOnly: true,
      description:
        "Approve and execute a pending action (by action_id) or an entire batch of proposed next steps (by group_id) when Edoardo explicitly says yes in chat.",
      shape: {
        action_id: z.string().optional().describe("Specific pending action ID (act_...)"),
        group_id: z.string().optional().describe("Group ID (grp_...) to approve all actions in that batch"),
      },
      execute: async (args, ctx) => {
        assertNotAutomation(args);
        // A yes can only be about something Edoardo has already seen, whatever the message being read says
        const asked = args.group_id ? approvalService.listGroupActions(args.group_id).map((row) => row.id) : [args.action_id];
        if (ctx.createdPendingActions.some(({ id }) => asked.includes(id))) {
          throw new Error("Edoardo has not seen this proposal yet: it was made in this turn. End the turn. He decides with its buttons or in his next message.");
        }
        if (args.group_id) {
          return approvalService.approveGroup(args.group_id, ctx.approvalVersions);
        }
        if (args.action_id) {
          const version = ctx.approvalVersions?.get(args.action_id);
          if (ctx.approvalVersions && !version) throw new Error("Review this new proposal before approving it.");
          return approvalService.approveAction(args.action_id, version);
        }
        throw new Error("Provide either action_id or group_id");
      },
    }),

    defineTool({
      name: "reject_pending_action",
      category: "second_brain",
      kind: "safe_write",
      brainOnly: true,
      description:
        "Cancel/dismiss a pending action (by action_id) or batch (by group_id) when Edoardo says no/skip/cancel in chat.",
      shape: {
        action_id: z.string().optional(),
        group_id: z.string().optional(),
      },
      execute: async (args) => {
        assertNotAutomation(args);
        if (args.group_id) {
          return { rejectedCount: approvalService.rejectGroup(args.group_id) };
        }
        if (args.action_id) {
          return approvalService.rejectAction(args.action_id);
        }
        throw new Error("Provide either action_id or group_id");
      },
    }),
  ];
}
