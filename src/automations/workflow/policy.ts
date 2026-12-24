import type {
  ActionDefinition,
  WorkflowNotifications,
  WorkflowPolicy,
  WorkflowStep,
} from "./types.js";

export const DEFAULT_WORKFLOW_POLICY: WorkflowPolicy = {
  onError: "ask_owner",
  onAmbiguity: "ask_owner",
  maxRetries: 3,
  preventDuplicates: true,
  requireApproval: ["send_to_others"],
};

export const DEFAULT_WORKFLOW_NOTIFICATIONS: WorkflowNotifications = {
  onStart: false,
  onSuccess: false,
  onFailure: true,
  onIntervention: true,
};

export function resolvePolicy(partial?: Partial<WorkflowPolicy>): WorkflowPolicy {
  return {
    onError: partial?.onError ?? DEFAULT_WORKFLOW_POLICY.onError,
    onAmbiguity: partial?.onAmbiguity ?? DEFAULT_WORKFLOW_POLICY.onAmbiguity,
    maxRetries:
      typeof partial?.maxRetries === "number" && Number.isInteger(partial.maxRetries)
        ? Math.max(0, Math.min(10, partial.maxRetries))
        : DEFAULT_WORKFLOW_POLICY.maxRetries,
    preventDuplicates: partial?.preventDuplicates ?? DEFAULT_WORKFLOW_POLICY.preventDuplicates,
    requireApproval: Array.isArray(partial?.requireApproval)
      ? [...partial.requireApproval]
      : [...DEFAULT_WORKFLOW_POLICY.requireApproval],
  };
}

export function resolveNotifications(
  partial?: Partial<WorkflowNotifications>,
): WorkflowNotifications {
  return {
    onStart: partial?.onStart ?? DEFAULT_WORKFLOW_NOTIFICATIONS.onStart,
    onSuccess: partial?.onSuccess ?? DEFAULT_WORKFLOW_NOTIFICATIONS.onSuccess,
    onFailure: partial?.onFailure ?? DEFAULT_WORKFLOW_NOTIFICATIONS.onFailure,
    onIntervention: partial?.onIntervention ?? DEFAULT_WORKFLOW_NOTIFICATIONS.onIntervention,
  };
}

const OWNER_ALIASES = new Set(["owner", "me", "self"]);

export function isOwnerRecipient(recipient: unknown): boolean {
  return typeof recipient === "string" && OWNER_ALIASES.has(recipient.trim().toLowerCase());
}

/** Only this form of a Telegram target routes through the configured owner notification service. */
export function targetsTelegramOwner({ chatId, recipient }: { chatId?: unknown; recipient?: unknown }): boolean {
  return chatId === undefined && (recipient === undefined || isOwnerRecipient(recipient));
}

function targetsOtherPerson(
  actionDef: Pick<ActionDefinition, "id" | "permissions">,
  resolvedArgs: Record<string, unknown>,
): boolean {
  if (actionDef.id === "telegram.send" || actionDef.id === "telegram.send_file" ||
    (actionDef.id === "message.send" && resolvedArgs.channel === "telegram")) {
    return !targetsTelegramOwner(resolvedArgs);
  }
  // WhatsApp resolves names (even "me" or "owner") through the contact directory.
  if (actionDef.id === "whatsapp.send" || actionDef.id === "message.send") return true;
  const recipient = resolvedArgs.jid ?? resolvedArgs.chatId ?? resolvedArgs.to ?? resolvedArgs.recipient;
  if (actionDef.permissions.includes("send_external")) {
    return !isOwnerRecipient(recipient);
  }
  if (actionDef.permissions.includes("send_message")) {
    return recipient !== undefined && !isOwnerRecipient(recipient);
  }
  return false;
}

export interface ApprovalRequirement {
  required: boolean;
  reasons: string[];
  approvalCategory?: string;
}

/**
 * Evaluates whether a workflow step requires owner approval prior to side-effect execution.
 * Combines explicit step flags, catalog action defaults, and workflow policy rules
 * (`send_to_others`, `external_write`, `browser_submit`, explicit action IDs, or wildcards).
 */
export function evaluateApprovalRequirement(
  step: Pick<WorkflowStep, "id" | "action" | "requireApproval">,
  actionDef: Pick<
    ActionDefinition,
    "id" | "permissions" | "previewBehavior" | "requiresApprovalByDefault" | "approvalCategory"
  >,
  resolvedArgs: Record<string, unknown>,
  policy: WorkflowPolicy,
): ApprovalRequirement {
  const reasons: string[] = [];
  let approvalCategory: string | undefined = actionDef.approvalCategory;

  if (step.requireApproval === true) {
    reasons.push("step_requires_approval");
  }

  const sendsToOthers = targetsOtherPerson(actionDef, resolvedArgs);

  if (actionDef.requiresApprovalByDefault || (actionDef.id === "message.send" && resolvedArgs.channel === "whatsapp")) {
    // Allow owner-targeted messages even on messaging actions when recipient is explicitly owner
    if (actionDef.approvalCategory !== "send_to_others" || sendsToOthers) {
      reasons.push("action_default_approval");
      approvalCategory ??= actionDef.approvalCategory ?? actionDef.id;
    }
  }

  const isBrowserSubmit =
    actionDef.approvalCategory === "browser_submit" ||
    (actionDef.id.startsWith("browser.") && resolvedArgs.submit === true);

  const isExternalWrite =
    actionDef.approvalCategory === "external_write" ||
    sendsToOthers ||
    actionDef.permissions.includes("write_calendar") ||
    actionDef.permissions.includes("write_reminders") ||
    isBrowserSubmit;

  for (const rawRule of policy.requireApproval) {
    const rule = rawRule.trim();
    if (!rule) continue;

    if (rule === "send_to_others" && sendsToOthers) {
      reasons.push("policy:send_to_others");
      approvalCategory = "send_to_others";
    } else if (rule === "external_write" && isExternalWrite) {
      reasons.push("policy:external_write");
      approvalCategory ??= "external_write";
    } else if (rule === "browser_submit" && isBrowserSubmit) {
      reasons.push("policy:browser_submit");
      approvalCategory = "browser_submit";
    } else if (rule === "all" || rule === "*") {
      if (actionDef.previewBehavior !== "read_only") {
        reasons.push(`policy:${rule}`);
        approvalCategory ??= actionDef.id;
      }
    } else if (rule === actionDef.id) {
      reasons.push(`policy:${rule}`);
      approvalCategory ??= actionDef.id;
    } else if (rule.endsWith(".*")) {
      const prefix = rule.slice(0, -1);
      if (actionDef.id.startsWith(prefix)) {
        reasons.push(`policy:${rule}`);
        approvalCategory ??= actionDef.id;
      }
    }
  }

  const uniqueReasons = [...new Set(reasons)];
  return {
    required: uniqueReasons.length > 0,
    reasons: uniqueReasons,
    ...(uniqueReasons.length > 0 && approvalCategory ? { approvalCategory } : {}),
  };
}
