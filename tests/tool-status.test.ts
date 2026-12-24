import { describe, expect, it } from "vitest";
import { describeTool, formatToolProgress, formatTurnStatus } from "../src/bot/tool-status.js";

describe("Telegram tool progress status", () => {
  it("describes built-in tools in plain language", () => {
    expect(describeTool("read_whatsapp_chat")).toMatchObject({
      icon: "💬",
      active: "Reading WhatsApp chat",
      done: "Read WhatsApp chat",
    });
    expect(describeTool("search_emails")).toMatchObject({ icon: "📧", active: "Searching emails" });
    expect(describeTool("propose_send_email").active).toBe("Drafting an email");
    expect(describeTool("get_conversation_messages").active).toBe("Fetching conversation messages");
  });

  it("labels external MCP tools with their server and falls back for unknown verbs", () => {
    expect(describeTool("calendar__list_events")).toMatchObject({
      icon: "🧩",
      active: "Listing events",
      server: "calendar",
    });
    expect(describeTool("summarize_inbox")).toMatchObject({ icon: "⚙️", active: "Summarize inbox" });
  });

  it("marks earlier steps done, shows the current step, and groups repeats", () => {
    const html = formatToolProgress([
      ["read_whatsapp_chat"],
      ["search_emails", "search_memories", "search_memories"],
    ]);
    expect(html).toBe(
      ["✓ Read WhatsApp chat", "📧 Searching emails…", "🧠 Searching memories ×2…"].join("\n")
    );
  });

  it("escapes HTML in external server names", () => {
    const html = formatTurnStatus({
      phaseIcon: "⚙️", phase: "Working", phaseStartedAt: 0, turnStartedAt: 0,
      steps: [{ toolName: "a<b>__list_events", status: "running", startedAt: 0 }],
    }, 0);
    expect(html).toBe('<ul><li><input type="checkbox">🧩 Listing events <i>[a&lt;b&gt;]</i>…</li></ul>');
  });
});
