import { InlineKeyboard } from "grammy";
import type { ServiceCheck } from "../services/service-status.service.js";
import { escapeRichHtml as esc } from "./rich.js";

const MAX_DETAIL = 160;

/** The `/status` message: what is broken first, then every service, then what is not set up. */
export function buildServiceStatusView(
  checks: ServiceCheck[],
  options: { timeZone: string; now?: Date }
): { html: string; keyboard: InlineKeyboard } {
  const broken = checks.filter((c) => c.state === "down");
  const label = (c: ServiceCheck) => (c.group === "email" ? `Email ${c.name}` : c.name);
  const clip = (text: string) => (text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL - 1)}…` : text);
  const row = (c: ServiceCheck, name = c.name) =>
    `<li>${c.state === "ok" ? "✅" : "❌"} <b>${esc(name)}</b> · ${esc(clip(c.detail))}</li>`;

  const blocks = ["<h3>🩺 Toro status</h3>"];
  if (broken.length === 0) blocks.push("<p>✅ Everything works.</p>");
  else blocks.push(`<h4>Needs attention · ${broken.length}</h4><ul>${broken.map((c) => row(c, label(c))).join("")}</ul>`);

  for (const [group, title] of [["core", "Services"], ["email", "Email"], ["mcp", "MCP servers"]] as const) {
    const working = checks.filter((c) => c.group === group && c.state === "ok");
    if (working.length > 0) blocks.push(`<h4>${title}</h4><ul>${working.map((c) => row(c)).join("")}</ul>`);
  }
  const unused = checks.filter((c) => c.state === "off");
  if (unused.length > 0) blocks.push(`<p>⚪ Not in use: ${unused.map((c) => esc(label(c))).join(", ")}</p>`);
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: options.timeZone, hour: "2-digit", minute: "2-digit" })
    .format(options.now ?? new Date());
  blocks.push(`<p><i>Checked at ${time}</i></p>`);

  const keyboard = new InlineKeyboard();
  for (const c of broken) {
    if (c.passwordAccountId) keyboard.text(`🔑 New password: ${c.name}`.slice(0, 60), `st:pw:${c.passwordAccountId}`).row();
  }
  keyboard.text("🔄 Check again", "st:refresh");
  if (checks.some((c) => c.group === "email")) keyboard.text("🔑 Email passwords", "st:pw");
  return { html: blocks.join("\n"), keyboard };
}
