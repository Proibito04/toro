import type { ApprovalService } from "./approval.service.js";
import type { AttentionService } from "./attention.service.js";
import type { ReminderService } from "./reminder.service.js";

/** A reminder that came due longer ago than this does not ring on a phone that never showed it */
const REMINDER_RING_MS = 12 * 60 * 60_000;

export interface PhoneItem {
  /** Stable while the item waits: the phone shows each key once */
  key: string;
  kind: "alert" | "decision" | "reminder" | "login" | "run" | "workflow";
  id: string;
  /** False = keep the notification if the phone already shows it, but do not show a new one now */
  ring: boolean;
}

export interface PhoneItemSources {
  attentionService: AttentionService;
  approvalService: ApprovalService;
  reminders: ReminderService;
  workflowMonitor?: Pick<import("../automations/workflow/monitor.js").WorkflowMonitor, "attention" | "onChange">;
  supervision?: {
    attention(): Array<{key:string;runId:string}>;
    onChange(listener: () => void): () => void;
  };
  logins?: {
    list(): Array<{ runId: string }>;
    onChange(listener: () => void): () => void;
  };
  now?: () => number;
}

/**
 * What belongs in the phone's notification shade right now, most important first: urgent alerts,
 * reminders that came due, proposals waiting for Edoardo. An item he handled anywhere is no longer
 * listed, so its notification goes away. Both the app and the push service read this list.
 */
export function listPhoneItems({ attentionService, approvalService, reminders, logins, supervision, workflowMonitor, now = Date.now }: PhoneItemSources): PhoneItem[] {
  const awake = !attentionService.isQuietHours();
  const alerts = attentionService.listBoardEntries({ includeSnoozed: false }).waiting
    .filter((entry) => entry.priority === "urgent");
  const items: PhoneItem[] = alerts.map(({ item }) => ({ key: `alert:${item.id}`, kind: "alert", id: item.id, ring: awake }));

  // He chose the time of a reminder himself, so it also rings during quiet hours (as on Telegram)
  for (const { id, notifiedAt } of reminders.list({ status: "notified", limit: 500 })) {
    const since = now() - Date.parse(notifiedAt ?? "");
    // A recurring reminder comes due again under the same ID
    items.push({ key: `reminder:${id}:${notifiedAt}`, kind: "reminder", id, ring: since < REMINDER_RING_MS });
  }

  // The reply drafted for an alert is not a second piece of news
  const drafts = new Set(alerts.map(({ item }) => approvalService.openAlertDraft(item.messageId)?.id));
  const seen = new Set<string>();
  for (const { id, groupId, requestedBy } of approvalService.listPendingActions(200)) {
    // Automation external actions use their own review channel; keep private details off the lock screen.
    if (requestedBy === "automation") continue;
    // Proposals made together ring once
    const key = `decision:${groupId ?? id}`;
    if (drafts.has(id) || seen.has(key)) continue;
    seen.add(key);
    items.push({ key, kind: "decision", id, ring: awake });
  }
  // Prioritize time-limited login requests. No account data, origin or grant leaves here.
  const requests = logins?.list().map(({ runId }): PhoneItem => ({
    key: `login:${runId}`, kind: "login", id: runId, ring: awake,
  })) ?? [];
  const runs = supervision?.attention().map(({key,runId}):PhoneItem=>({key,kind:"run",id:runId,ring:awake})) ?? [];
  const workflows = workflowMonitor?.attention().map(({ key, runId }): PhoneItem =>
    ({ key, kind: "workflow", id: runId, ring: awake })) ?? [];
  return [...requests, ...workflows, ...runs, ...items];
}
