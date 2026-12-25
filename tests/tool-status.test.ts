import { describe, expect, it } from "vitest";
import { describeTool, extractToolTarget, formatTurnStatus } from "../src/bot/tool-status.js";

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

  it("shows what a call works on, under the new and the old parameter names", () => {
    expect(extractToolTarget({ status: "open", projectSlug: "toro", q: "rent" })).toBe("toro");
    expect(extractToolTarget({ q: "rent", limit: 5 })).toBe("rent");
    expect(extractToolTarget({ project_slug: "toro" })).toBe("toro");
    expect(extractToolTarget({ id: "rem_1", dueAt: null })).toBeUndefined();
  });

  it("escapes HTML in external server names", () => {
    const html = formatTurnStatus({
      phaseIcon: "⚙️", phase: "Working", phaseStartedAt: 0, turnStartedAt: 0,
      steps: [{ toolName: "a<b>__list_events", status: "running", startedAt: 0 }],
    }, 0);
    expect(html).toBe('<ul><li><input type="checkbox">🧩 Listing events <i>[a&lt;b&gt;]</i>…</li></ul>');
  });
});
