import { InlineKeyboard } from "grammy";
import type { PendingActionRow } from "../db/schema.js";
import { actionVersion, type ActionResolutionResult, type ApprovalService } from "../services/approval.service.js";
import { safeJsonParse } from "../utils/ids.js";
import { formatInstant } from "./automation-board.view.js";
import { escapeRichHtml as esc } from "./rich.js";

/**
 * The part of ApprovalService that knows about bill shares. Optional here, so the bot also works
 * with a service without it: then no proposal is a bill.
 */
export interface BillApprovals {
  isBill(id: string): boolean;
  approveBill(id: string, version: string): Promise<ActionResolutionResult>;
}

export function billApprovals(service: ApprovalService): Partial<BillApprovals> {
  return service as ApprovalService & Partial<BillApprovals>;
}

/** Buttons that decide or rewrite a proposal without the rules for bills, and where its id is. */
const GENERIC_CONTROLS: Record<string, "action" | "group" | "nested"> = {
  act_ok: "action", act_no: "action",
  rp_send: "action", rp_edit: "action", rp_restyle: "action", rp_orig: "action",
  cx_go: "action", cx_edit: "action", gpt: "action",
  grp_all: "group", grp_info: "group", grp_codex: "group", grp_no: "group",
  jobs: "nested", rp: "nested",
};

/** The bill that this button would touch, if any. */
export function billBehindButton(service: ApprovalService, data: string): string | null {
  const [prefix = "", first = "", second = ""] = data.split(":");
  const where = GENERIC_CONTROLS[prefix];
  const isBill = (id: string) => billApprovals(service).isBill?.(id) ?? false;
  if (!where) return null;
  if (where === "group") return service.listGroupActions(first).find((row) => isBill(row.id))?.id ?? null;
  const id = where === "action" ? first : second;
  return id && isBill(id) ? id : null;
}

/** Telegram allows 64 bytes per button, so the button carries the start of the version. */
export function billVersionMatches(action: PendingActionRow, shown: string): boolean {
  return shown.length === 20 && actionVersion(action).startsWith(shown);
}

export function isOpenBill(action: PendingActionRow, now = Date.now()): boolean {
  return action.status === "pending" && Date.parse(action.expiresAt) > now;
}

function outcome(action: PendingActionRow): string {
  switch (action.status) {
    case "executed": return "✅ <b>Approved and sent</b>";
    case "rejected":
      return safeJsonParse<{ dismissed?: unknown }>(action.resultJson, {}).dismissed
        ? "↩️ <b>Withdrawn</b> because its automation changed. Nothing was sent."
        : "❌ <b>Rejected.</b> Nothing was sent.";
    case "approved":
    case "failed":
      return "⚠️ <b>The send is not confirmed.</b> The message may have gone out: check the WhatsApp chat yourself. Toro will not send it again.";
    default: return "⌛ <b>Expired.</b> Nothing was sent.";
  }
}

/**
 * A bill share, exactly as it is stored: the reviewed summary (provider, period, amount, share), the
 * recipient and the message. It cannot be edited or restyled. `controls: false` shows it without buttons.
 */
export function renderBillCard(
  action: PendingActionRow,
  options: { timeZone: string; controls: boolean; note?: string }
): { html: string; keyboard: InlineKeyboard } {
  const { jid, text } = safeJsonParse<{ jid?: unknown; text?: unknown }>(action.payloadJson, {});
  const lines = (value: string) => value.split("\n").map(esc).join("<br>");
  const open = isOpenBill(action);
  // The message is shown below as it is stored, so its copy in the summary is left out
  const summary = action.previewText.split("\n").filter((line) => line !== `"${text}"`).join("\n");
  const blocks = [
    `<h3>💶 Bill share${open ? " to approve" : ""}</h3>`,
    `<p>${lines(summary)}</p>`,
    `<p>WhatsApp message to <code>${esc(String(jid ?? "unknown"))}</code>:</p>`,
    `<blockquote>${lines(String(text ?? ""))}</blockquote>`,
  ];
  if (options.note) blocks.push(`<p>⚠️ ${esc(options.note)}</p>`);
  if (!open) blocks.push(`<p>${outcome(action)}</p>`);
  else {
    blocks.push(`<p><i>${options.controls
      ? "Approve sends exactly this message, once. Only these buttons decide it."
      : "To decide it here, set TELEGRAM_OWNER_CHAT_ID and restart Toro."} Expires ${
      esc(formatInstant(action.expiresAt, options.timeZone))}.</i></p>`);
  }
  const keyboard = new InlineKeyboard();
  if (open && options.controls) {
    const ref = `${action.id}:${actionVersion(action).slice(0, 20)}`;
    keyboard.text("✅ Approve and send", `bl:ok:${ref}`).text("❌ Reject", `bl:no:${ref}`);
  }
  return { html: blocks.join("\n"), keyboard };
}
