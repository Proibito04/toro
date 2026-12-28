import { expect, vi } from "vitest";
import type { AiProvider, StructuredCompletionParams } from "../src/providers/ai-provider.js";
import { EmailService } from "../src/services/email.service.js";
import { createLogger } from "../src/utils/logger.js";
import { dashboard } from "./dashboard-fixture.js";

/** What the scripted assistant answers. A step is [id, changed fields or null to delete, position]. */
export interface Answer {
  reply: string;
  summary?: string;
  settings?: object;
  steps?: [id: string, fields: object | null, afterId?: string | null][];
}

/** The weekly summary from the plan, as the assistant would propose it. */
export const weekly: Answer = {
  reply: "Here is a first version. Which day suits you?", summary: "Added five steps and a Friday schedule.",
  settings: { name: "Weekly summary", trigger: { kind: "cron", expression: "0 18 * * 5", timezone: "Europe/Rome", misfire: "once" } },
  steps: [
    ["read", { action: "email.read", title: "Read last week", account: "personal", days: 7, includeReplies: true, output: "emails" }],
    ["clean", { action: "ai.filter", title: "Exclude newsletters", input: "{{emails}}", instruction: "Exclude newsletters.", output: "relevant" }],
    ["open", { action: "ai.filter", title: "Find unanswered emails", input: "{{relevant}}", instruction: "Keep unanswered emails.", output: "unanswered" }],
    ["report", { action: "ai.compose", title: "Summarize by priority", input: "{{unanswered}}", instruction: "Group by priority.", output: "report" }],
    ["tell", { action: "telegram.send", title: "Send it to me", recipient: "owner", text: "{{report}}" }],
  ],
};

/** A result that arrives only when the test says so. */
export function later<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** The dashboard over the real studio, with a scripted assistant and integrations that only record. Nothing leaves this machine. */
export async function builderPage({ assistant = true } = {}) {
  const answers: (Answer | Promise<Answer>)[] = [];
  const asked: { message: string; definition: Record<string, any>; conversation: { role: string; text: string }[] }[] = [];
  const aiProvider: AiProvider = {
    name: "scripted",
    healthCheck: async () => ({ ok: true, details: "offline" }),
    async completeStructured<T>({ schemaName, userPrompt }: StructuredCompletionParams): Promise<T> {
      if (schemaName !== "workflow_assistant") throw new Error("Not scripted: " + schemaName);
      asked.push(JSON.parse(userPrompt));
      const answer = await answers.shift();
      if (!answer) throw new Error("No scripted answer left.");
      const { reply, summary = "", settings = {}, steps = [] } = answer;
      return {
        reply, summary, settingsJson: JSON.stringify(settings),
        steps: steps.map(([id, fields, afterId = null]) => ({ id, patchJson: fields && JSON.stringify(fields), afterId })),
      } as T;
    },
  };
  const telegram = { isConfigured: () => true, sendOwnerMessage: vi.fn(async () => ({ sent: true as const, messageId: 1 })), sendFile: vi.fn(async () => ({ sent: true as const, messageId: 2 })) };
  const outside = vi.fn(async (): Promise<never> => { throw new Error("A provider was contacted."); });
  const t = await dashboard({
    ...(assistant && { aiProvider }), telegram,
    whatsapp: { isConnected: () => true, findChatsByQuery: () => [], sendMessage: outside, sendDocument: outside },
    calendar: { listCalendars: outside, listEvents: outside, createEvent: outside },
  } as Parameters<typeof dashboard>[0]);
  new EmailService(t.database, t.approvalService, createLogger("silent")).addAccount({
    slug: "personal", displayName: "Personal", emailAddress: "me@example.test", username: "me@example.test", password: "synthetic",
    imapHost: "imap.example.test", smtpHost: "smtp.example.test",
  });

  const { page, origin, runtime: { workflowStudio: studio } } = t;
  page.setDefaultTimeout(4_000);
  const drafts = () => studio.list();
  const saved = () => page.getByRole("group", { name: "Draft actions" }).getByText(/^Saved \d\d:\d\d$/).waitFor();
  return {
    ...t, studio, answers, asked, telegram, outside, drafts,
    /** Signs in on the requested page. */
    async open(path = "automations/create") {
      await page.goto(origin + "/#/" + path);
      await t.login();
    },
    phone: () => page.setViewportSize({ width: 375, height: 812 }),
    /** Another browser where the owner is signed in too. */
    async device(path: string, viewport = { width: 820, height: 1180 }) {
      const context = await page.context().browser()!.newContext({ ignoreHTTPSErrors: true, viewport, storageState: await page.context().storageState() });
      const other = await context.newPage();
      other.setDefaultTimeout(9_000);
      other.on("pageerror", (error) => t.problems.push(error.message));
      await other.goto(origin + "/#/" + path);
      return other;
    },
    /** Nothing may stick out of the page, whatever the screen. */
    fits: async () => expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0),
    step: (id: string) => page.locator(`li[data-step="${id}"]`),
    names: () => page.locator("li[data-step] .name strong").allTextContents(),
    ask: async (message: string, answer: Answer | Promise<Answer>) => {
      answers.push(answer);
      await page.getByLabel("Message to the assistant").fill(message);
      await page.getByRole("button", { name: "Send message" }).click();
    },
    saved,
    /** Saves now instead of waiting for the automatic save. */
    save: async () => {
      await t.button("Save draft").click({ timeout: 1_000 }).catch(() => {});
      await saved();
    },
    /** The only draft, as another device would read it. */
    draft: () => {
      const [draft, ...others] = drafts();
      expect(others).toEqual([]);
      return draft as typeof draft & { definition: Record<string, any> };
    },
  };
}
