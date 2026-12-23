import { execFile } from "node:child_process";
import { childEnvironment } from "../utils/child-env.js";
import { promisify } from "node:util";
import type { AppConfig } from "../config/env.js";
import type { McpHubService } from "../mcp/hub.service.js";
import type { AiProvider } from "../providers/ai-provider.js";
import type { CalendarService } from "./calendar.service.js";
import type { ContactService } from "./contact.service.js";
import type { EmailService } from "./email.service.js";
import type { GarminService } from "./garmin/garmin.service.js";
import type { T3Service } from "./t3/t3.service.js";
import type { TelegramUserService } from "./telegram-user.service.js";
import type { WhatsAppService } from "./whatsapp.service.js";

export interface ServiceCheck {
  name: string;
  group: "core" | "email" | "mcp";
  /** off = not set up, so nothing is wrong */
  state: "ok" | "down" | "off";
  detail: string;
  /** The email account whose password must be set again */
  passwordAccountId?: string;
}

export interface ServiceStatusDeps {
  config: AppConfig;
  aiProvider: AiProvider;
  emailService: EmailService;
  telegramUserService: TelegramUserService;
  whatsappService: WhatsAppService;
  calendarService?: CalendarService;
  contactService?: ContactService;
  garminService?: GarminService;
  mcpHub?: McpHubService;
  t3Service?: T3Service;
  /** Replaced in tests */
  codexLoggedIn?: () => Promise<boolean>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const T3_RENEW_DAYS = 5;

type Result = Pick<ServiceCheck, "state" | "detail" | "passwordAccountId">;

const ok = (detail: string): Result => ({ state: "ok", detail });
const down = (detail: string): Result => ({ state: "down", detail });
const off = (detail = "Not set up"): Result => ({ state: "off", detail });

/** Tries every service Toro depends on, for real: a stored "connected" flag can be hours old. */
export class ServiceStatusService {
  private running: Promise<ServiceCheck[]> | null = null;

  constructor(private readonly deps: ServiceStatusDeps) {}

  /** Taps during a check share it: repeated failed logins can lock a mail account. */
  check(): Promise<ServiceCheck[]> {
    this.running ??= this.runChecks().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async runChecks(): Promise<ServiceCheck[]> {
    const { config, calendarService, contactService, garminService, mcpHub } = this.deps;
    const checks = [
      this.run("AI (Codex)", "core", () => this.checkCodex()),
      this.run("T3 Code", "core", () => this.checkT3()),
      this.run("Telegram chats", "core", async () => {
        if (!this.deps.telegramUserService.getSessionString()) return off();
        return (await this.deps.telegramUserService.checkConnection())
          ? ok("Connected") : down("Not connected. Log in again: npm run cli -- telegram login");
      }),
      this.run("WhatsApp", "core", async () => {
        if (!config.WHATSAPP_ENABLED) return off();
        return this.deps.whatsappService.isConnected()
          ? ok("Connected") : down("Not connected. If it stays like this: npm run cli -- whatsapp login");
      }),
      this.run("Calendar, tasks and notes", "core", async () => {
        if (!calendarService) return off();
        const count = (await calendarService.listCollections(true)).length;
        return ok(`${count} collection${count === 1 ? "" : "s"}`);
      }),
      this.run("Contacts", "core", async () => {
        if (!contactService) return off();
        await contactService.listAddressBooks(true);
        return ok("Reachable");
      }),
      this.run("Garmin", "core", async () => {
        if (!garminService) return off();
        await garminService.client.getJson("/userprofile-service/userprofile/settings", { ttlMs: 0 });
        return ok("Reachable");
      }),
      this.run("Public address (ChatGPT)", "core", () => this.checkPublicUrl()),
      ...this.deps.emailService.listAccounts().map((account) => this.run(account.slug, "email", async () => {
        if (!account.enabled) return off("Turned off");
        return this.checkEmail(account.slug, account.id);
      })),
      ...(mcpHub?.listServers() ?? []).map((server) => this.run(server.name, "mcp", async () => {
        if (server.status === "disabled") return off("Turned off");
        return server.status === "connected" ? ok(`${server.toolCount} tools`) : down(server.error || "Not connected");
      })),
    ];
    return Promise.all(checks);
  }

  /** One slow or broken service never hides the others. */
  private async run(name: string, group: ServiceCheck["group"], check: () => Promise<Result>): Promise<ServiceCheck> {
    const timeoutMs = this.deps.timeoutMs ?? 30_000;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<Result>((resolve) => {
      timer = setTimeout(() => resolve(down(`No answer in ${Math.round(timeoutMs / 1000)} seconds`)), timeoutMs);
    });
    try {
      return { name, group, ...(await Promise.race([check(), timeout])) };
    } catch (err) {
      return { name, group, ...down(err instanceof Error ? err.message : String(err)) };
    } finally {
      clearTimeout(timer);
    }
  }

  private async checkCodex(): Promise<Result> {
    const health = await this.deps.aiProvider.healthCheck();
    if (!health.ok) return down(health.details);
    const loggedIn = this.deps.codexLoggedIn ?? (() =>
      promisify(execFile)(this.deps.config.CODEX_BIN, ["login", "status"], { env: childEnvironment(), timeout: 10_000 }).then(() => true, () => false));
    return (await loggedIn()) ? ok("Logged in") : down("Not logged in. On the server run: codex login");
  }

  private async checkT3(): Promise<Result> {
    const status = await this.deps.t3Service?.status();
    if (!status) return off();
    const daysLeft = Math.floor((Date.parse(status.expiresAt!) - Date.now()) / 86_400_000);
    // T3 cannot renew a sign-in by itself: it ends after 30 days
    if (daysLeft < T3_RENEW_DAYS) {
      return down(`Sign-in ends in ${daysLeft} day${daysLeft === 1 ? "" : "s"}. Renew it: npm run cli -- t3 connect`);
    }
    return ok(`${status.version}, ${status.projectCount} project${status.projectCount === 1 ? "" : "s"}, signed in for ${daysLeft} days`);
  }

  private async checkEmail(slug: string, accountId: string): Promise<Result> {
    let login;
    try {
      login = await this.deps.emailService.testAccount(slug);
    } catch (err) {
      // Nothing was tried: the stored password itself cannot be read
      return { ...down(err instanceof Error ? err.message : String(err)), passwordAccountId: accountId };
    }
    if (login.imapOk && login.smtpOk) return ok("Reads and sends");
    if (login.loginRefused) {
      const what = login.imapOk ? "Cannot send" : login.smtpOk ? "Cannot read" : "Cannot read or send";
      return { ...down(`${what}: password refused`), passwordAccountId: accountId };
    }
    if (login.imapOk) return down("Reads, but the sending server does not answer");
    return down(login.smtpOk ? "Sends, but the reading server does not answer" : "The mail servers do not answer");
  }

  private async checkPublicUrl(): Promise<Result> {
    const url = this.deps.config.TORO_PUBLIC_URL?.replace(/\/+$/, "");
    if (!url) return off();
    // The path ChatGPT uses: a proxy may forward nothing else. Toro refuses the missing login with 401
    const res = await (this.deps.fetchImpl ?? fetch)(`${url}/mcp`, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
    await res.body?.cancel();
    const reached = res.ok || (res.status >= 400 && res.status < 500 && res.status !== 404);
    return reached ? ok("Reachable") : down(`Does not reach Toro (error ${res.status})`);
  }
}
