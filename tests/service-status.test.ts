import { describe, expect, it, vi } from "vitest";
import { buildServiceStatusView } from "../src/bot/service-status.view.js";
import { loadConfig } from "../src/config/env.js";
import { ServiceStatusService, type ServiceStatusDeps } from "../src/services/service-status.service.js";

type Login = { imapOk: boolean; smtpOk: boolean; loginRefused?: boolean };

function setup(over: Partial<ServiceStatusDeps> = {}, logins: Record<string, Login | Error> = {}) {
  const testAccount = vi.fn(async (slug: string) => {
    const login = logins[slug];
    if (login instanceof Error) throw login;
    return { ...login, details: "secret server text" };
  });
  const status = new ServiceStatusService({
    config: loadConfig({ TORO_DB_PATH: ":memory:", TORO_PUBLIC_URL: "https://toro.test", WHATSAPP_ENABLED: "true" }),
    aiProvider: { healthCheck: async () => ({ ok: true, details: "codex 1" }) },
    codexLoggedIn: async () => true,
    emailService: { listAccounts: () => Object.keys(logins).map((slug) => ({ slug, id: `id_${slug}`, enabled: true })), testAccount },
    telegramUserService: { getSessionString: () => "s", checkConnection: async () => true },
    whatsappService: { isConnected: () => true },
    fetchImpl: async () => new Response("", { status: 401 }),
    ...over,
  } as unknown as ServiceStatusDeps);
  return { status, testAccount };
}
const byName = async (status: ServiceStatusService) =>
  Object.fromEntries((await status.check()).map(({ name, group: _group, ...rest }) => [name, rest]));
const buttons = (view: ReturnType<typeof buildServiceStatusView>) => view.keyboard.inline_keyboard.flat();

describe("service status", () => {
  it("tells a refused password from a server that is down", async () => {
    const { status } = setup({}, {
      fine: { imapOk: true, smtpOk: true },
      expired: { imapOk: false, smtpOk: false, loginRefused: true },
      nosend: { imapOk: true, smtpOk: false, loginRefused: true },
      offline: { imapOk: false, smtpOk: false },
      nofile: new Error("External email credential missing or unsafe"),
    });
    expect(await byName(status)).toMatchObject({
      fine: { state: "ok" },
      expired: { state: "down", detail: "Cannot read or send: password refused", passwordAccountId: "id_expired" },
      nosend: { state: "down", detail: "Cannot send: password refused", passwordAccountId: "id_nosend" },
      offline: { state: "down", detail: "The mail servers do not answer" },
      nofile: { state: "down", passwordAccountId: "id_nofile" },
    });
    const view = buildServiceStatusView(await status.check(), { timeZone: "Europe/Rome" });
    expect(view.html).toContain("Needs attention · 4");
    expect(view.html).not.toContain("secret server text");
    expect(buttons(view).map((b) => "callback_data" in b && b.callback_data)).toEqual([
      "st:pw:id_expired", "st:pw:id_nosend", "st:pw:id_nofile", "st:refresh", "st:pw",
    ]);
  });

  it("reports each broken service on its own, and unused ones apart", async () => {
    const { status } = setup({
      codexLoggedIn: async () => false,
      telegramUserService: { getSessionString: () => null } as never,
      whatsappService: { isConnected: () => false } as never,
      calendarService: { listCollections: () => new Promise(() => undefined) } as never,
      contactService: { listAddressBooks: async () => { throw new Error("<401>"); } } as never,
      mcpHub: { listServers: () => [{ name: "files", status: "error", toolCount: 0, error: "gone" }] } as never,
      fetchImpl: async () => new Response("", { status: 502 }),
      timeoutMs: 1000,
    });
    expect(await byName(status)).toMatchObject({
      "AI (Codex)": { state: "down" },
      "Telegram chats": { state: "off" },
      WhatsApp: { state: "down" },
      "Calendar, tasks and notes": { state: "down", detail: "No answer in 1 seconds" },
      Contacts: { state: "down", detail: "<401>" },
      Garmin: { state: "off" },
      "Public address (ChatGPT)": { state: "down", detail: "Does not reach Toro (error 502)" },
      files: { state: "down", detail: "gone" },
    });
    const { html } = buildServiceStatusView(await status.check(), { timeZone: "Europe/Rome" });
    expect(html).toContain("&lt;401&gt;");
    expect(html).toContain("Not in use: T3 Code, Telegram chats, Garmin");
  });

  it("says so when everything works, and shares one check between taps", async () => {
    const { status, testAccount } = setup({}, { fine: { imapOk: true, smtpOk: true } });
    const [checks] = await Promise.all([status.check(), status.check()]);
    expect(testAccount).toHaveBeenCalledOnce();
    expect(buildServiceStatusView(checks, { timeZone: "Europe/Rome" }).html).toContain("Everything works");
  });
});
