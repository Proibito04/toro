import readline from "node:readline/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { Logger as GramJsLogger, LogLevel } from "telegram/extensions/Logger.js";
import qrcode from "qrcode-terminal";
import { loadConfig } from "./config/env.js";
import { createDatabase } from "./db/client.js";
import { createLogger } from "./utils/logger.js";
import { ConversationService } from "./services/conversation.service.js";
import { ApprovalService } from "./services/approval.service.js";
import { EmailService } from "./services/email.service.js";
import { CodexService, type CodexSandboxMode } from "./services/codex.service.js";
import { MemoryService } from "./services/memory.service.js";
import { CodexCliProvider } from "./providers/codex-cli-provider.js";
import { TriageService } from "./services/triage.service.js";
import { TriageQueueStore } from "./services/triage-queue.js";
import { TelegramUserService } from "./services/telegram-user.service.js";
import { WhatsAppService } from "./services/whatsapp.service.js";
import { OAuthService } from "./services/oauth.service.js";
import { McpHubService } from "./mcp/hub.service.js";
import { readFile } from "node:fs/promises";
import { createPersonalDataServices } from "./services/personal-data.js";
import { collectionSlug } from "./services/calendar.service.js";
import { ReminderTaskSyncService } from "./services/reminder-task-sync.service.js";
import { NoteService } from "./services/note.service.js";
import { NoteSyncService } from "./services/note-sync.service.js";

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

async function main() {
  const args = process.argv.slice(2);
  const [group, cmd, ...rest] = args;

  const config = loadConfig();
  const logger = createLogger("warn");
  const database = createDatabase(config.resolvedDbPath);

  const conversationService = new ConversationService(database);
  const memoryService = new MemoryService(database);
  const approvalService = new ApprovalService(database);
  const emailService = new EmailService(database, approvalService, logger);
  const codexService = new CodexService(database, conversationService, config, logger);
  const aiProvider = new CodexCliProvider(config, logger);
  const triageService = new TriageService(
    config,
    aiProvider,
    conversationService,
    memoryService,
    codexService,
    approvalService,
    logger,
    new TriageQueueStore(database, config.TRIAGE_WINDOW_MS)
  );
  const telegramUserService = new TelegramUserService(
    config,
    database,
    conversationService,
    triageService,
    logger
  );
  const whatsappService = new WhatsAppService(
    config,
    conversationService,
    triageService,
    logger
  );

  try {
    if (group === "codex" && cmd === "share") {
      const shared = await codexService.shareSessions(rest[0]);
      console.table(shared);
      console.log(`Linked ${shared.length} Toro session(s) to interactive Codex threads.`);
      return;
    }

    if (group === "whatsapp" && cmd === "login") {
      console.log("Scan this QR code from WhatsApp -> Linked Devices -> Link a Device:\n");
      await whatsappService.loginInteractive((qr) => {
        qrcode.generate(qr, { small: true });
      });
      console.log(
        `\nWhatsApp linked! Auth saved to ${config.resolvedWhatsAppAuthDir}. Start Toro with \`npm run dev\`.`
      );
      return;
    }

    if (group === "whatsapp" && cmd === "chats") {
      const chats = whatsappService.listChats(50);
      if (chats.length === 0) {
        console.log(
          "No WhatsApp chats cached yet. Run `npm run cli -- whatsapp login` and start Toro (`npm run dev`)."
        );
        return;
      }
      for (const c of chats) {
        const links = c.linkedProjects.length > 0 ? ` -> [${c.linkedProjects.join(", ")}]` : "";
        console.log(`${c.externalId.padEnd(32)} | ${c.chatType.padEnd(6)} | ${c.title}${links}`);
      }
      return;
    }
    if (group === "telegram" && cmd === "login") {
      if (!config.TELEGRAM_API_ID || !config.TELEGRAM_API_HASH) {
        console.error("Set TELEGRAM_API_ID and TELEGRAM_API_HASH in .env first.");
        process.exit(1);
      }
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const client = new TelegramClient(
        new StringSession(""),
        config.TELEGRAM_API_ID,
        config.TELEGRAM_API_HASH,
        {
          connectionRetries: 5,
          baseLogger: new GramJsLogger(LogLevel.ERROR),
        }
      );

      await client.start({
        phoneNumber: async () => (await rl.question("Phone number (with country code, e.g. +39...): ")).trim(),
        password: async () => (await rl.question("2FA Password (if enabled): ")).trim(),
        phoneCode: async () => (await rl.question("Telegram login code: ")).trim(),
        onError: (err) => console.error("Telegram login error:", err.message),
      });

      const sessionString = String(client.session.save());
      database.setSetting("telegram_session_string", sessionString);
      console.log("\nLogged in successfully! Session saved to SQLite (app_settings.telegram_session_string).");
      console.log("You can now run `npm run dev` and Toro will listen to your Telegram chats as you (read-only).");
      await client.disconnect();
      rl.close();
      return;
    }

    if (group === "telegram" && cmd === "chats") {
      const ok = await telegramUserService.start();
      if (!ok) {
        console.error("Not logged in. Run `npm run cli -- telegram login` first.");
        process.exit(1);
      }
      const dialogs = await telegramUserService.listDialogs(50);
      for (const d of dialogs) {
        const links = d.linkedProjects.length > 0 ? ` -> [${d.linkedProjects.join(", ")}]` : "";
        console.log(`${d.externalId.padEnd(18)} | ${d.chatType.padEnd(10)} | ${d.title}${links}`);
      }
      await telegramUserService.stop();
      return;
    }

    if (group === "telegram" && cmd === "sync") {
      const chatId = rest[0];
      const limit = rest[1] ? Number(rest[1]) : 50;
      if (!chatId) {
        console.error("Usage: npm run cli -- telegram sync <external_chat_id> [limit]");
        process.exit(1);
      }
      const ok = await telegramUserService.start();
      if (!ok) process.exit(1);
      const res = await telegramUserService.syncChatHistory(chatId, limit);
      console.log(`Synced ${res.syncedCount} new message(s) from "${res.title}" (${res.conversationId}).`);
      await telegramUserService.stop();
      return;
    }

    if (group === "project" && cmd === "add") {
      const slug = rest[0];
      const rootPath = rest[1];
      if (!slug || !rootPath) {
        console.error(
          "Usage: npm run cli -- project add <slug> <root_path> [--desc <text>] [--sandbox read-only|workspace-write|danger-full-access] [--worktree]"
        );
        process.exit(1);
      }
      const proj = codexService.registerProject({
        slug,
        rootPath,
        name: getFlag(rest, "--name") ?? slug,
        description: getFlag(rest, "--desc") ?? "",
        defaultSandbox: getFlag(rest, "--sandbox") as CodexSandboxMode | undefined,
        defaultWorktree: hasFlag(rest, "--worktree"),
      });
      console.log("Registered project:", proj);
      return;
    }

    if (group === "project" && cmd === "list") {
      console.table(
        codexService.listProjects().map((p) => ({
          slug: p.slug,
          path: p.rootPath,
          sandbox: p.defaultSandbox,
          worktree: p.defaultWorktree,
        }))
      );
      return;
    }

    if (group === "link") {
      const externalChatId = cmd;
      const projectSlug = rest[0];
      if (!externalChatId || !projectSlug) {
        console.error(
          'Usage: npm run cli -- link <telegram_chat_id> <project_slug> [--instructions "..."]'
        );
        process.exit(1);
      }
      const project = codexService.getProjectBySlug(projectSlug);
      if (!project) {
        console.error(`Project not found: ${projectSlug}`);
        process.exit(1);
      }
      const source =
        externalChatId.includes("@g.us") || externalChatId.includes("@s.whatsapp.net")
          ? "whatsapp"
          : "telegram_user";
      const conv = conversationService.getOrCreateConversation({
        source,
        externalId: externalChatId,
        chatType: "group",
        title: externalChatId,
      });
      const link = conversationService.linkConversationToProject({
        projectId: project.id,
        conversationId: conv.id,
        autoTriage: true,
        triageInstructions: getFlag(rest, "--instructions") ?? null,
      });
      console.log("Linked:", { linkId: link.id, project: project.slug, chat: conv.title });
      return;
    }

    if (group === "caldav" || group === "contacts" || group === "tasks" || group === "notes") {
      const { calendarService, contactService } = createPersonalDataServices(config);
      if (!calendarService || !contactService) {
        console.error("❌ Set CALDAV_URL, CALDAV_USERNAME and CALDAV_PASSWORD in .env first (e.g. CALDAV_URL=http://127.0.0.1:5232).");
        process.exitCode = 1;
        return;
      }

      if (group === "caldav" && cmd === "status") {
        const list = await calendarService.primaryCalendar();
        const book = await contactService.ensureAddressBook();
        console.log(`✅ Connected to ${config.CALDAV_URL} as ${config.CALDAV_USERNAME}\n`);
        for (const c of await calendarService.listCalendars()) {
          const tags = [
            c.isReminderList ? "tasks and notes" : "",
            c.isDefaultEventCalendar ? "default for events" : "",
          ]
            .filter(Boolean)
            .join(", ");
          console.log(`📅 ${c.name} (${c.slug}) [${c.components.join(",")}]${tags ? ` - ${tags}` : ""}`);
        }
        for (const b of await contactService.listAddressBooks(true)) {
          const count = (await contactService.allContacts(collectionSlug(b))).length;
          console.log(`👤 ${b.displayName} (${collectionSlug(b)}) - ${count} contacts${collectionSlug(b) === collectionSlug(book) ? " - default" : ""}`);
        }
        console.log(`\nEvents, tasks and notes sync with ${list.displayName}`);
        return;
      }

      if (group === "contacts" && cmd === "import") {
        const file = rest.find((a) => !a.startsWith("--"));
        if (!file) {
          console.error("Usage: contacts import <file.vcf> [--book <slug>]");
          process.exitCode = 1;
          return;
        }
        const text = await readFile(path.resolve(file), "utf8");
        const result = await contactService.importVcf(text, {
          addressBook: getFlag(rest, "--book"),
          onProgress: (done, total) => {
            if (done % 50 === 0 || done === total) process.stdout.write(`\r   ${done}/${total}`);
          },
        });
        console.log(`\n✅ ${result.written}/${result.total} contacts written to "${result.addressBook}"`);
        for (const f of result.failed.slice(0, 20)) console.log(`   ❌ ${f.name}: ${f.error}`);
        if (result.failed.length > 20) console.log(`   ... and ${result.failed.length - 20} more`);
        return;
      }

      if (group === "contacts" && cmd === "search") {
        const query = rest.join(" ").trim();
        for (const c of await contactService.search(query, { limit: 20 })) {
          console.log(`- ${c.fullName}  ${[...c.phones.map((p) => p.value), ...c.emails.map((e) => e.value)].join(" · ")}`);
        }
        return;
      }

      if (group === "tasks" && cmd === "sync") {
        const sync = new ReminderTaskSyncService(database, memoryService.reminders, calendarService, logger, {
          intervalMs: 60_000,
        });
        const report = await sync.syncNow({ force: true });
        console.log(JSON.stringify(report, null, 2));
        return;
      }

      if (group === "notes" && cmd === "sync") {
        const sync = new NoteSyncService(database, new NoteService(database), calendarService, logger, {
          intervalMs: 60_000,
        });
        const report = await sync.syncNow({ force: true });
        console.log(JSON.stringify(report, null, 2));
        return;
      }
    }

    if (group === "email" && cmd === "add") {
      const slug = getFlag(rest, "--slug");
      const emailAddress = getFlag(rest, "--email");
      const imapHost = getFlag(rest, "--imap-host");
      const smtpHost = getFlag(rest, "--smtp-host");
      const username = getFlag(rest, "--user") ?? emailAddress;
      const password = getFlag(rest, "--pass");
      if (!slug || !emailAddress || !imapHost || !smtpHost || !username || !password) {
        console.error(
          "Usage: npm run cli -- email add --slug <slug> --email <addr> --imap-host <host> --smtp-host <host> --pass <app_password> [--user <user>] [--imap-port 993] [--smtp-port 465] [--name <display>]"
        );
        process.exit(1);
      }
      const acct = emailService.addAccount({
        slug,
        emailAddress,
        displayName: getFlag(rest, "--name"),
        imapHost,
        imapPort: Number(getFlag(rest, "--imap-port") ?? 993),
        imapSecure: getFlag(rest, "--imap-secure") !== "false",
        smtpHost,
        smtpPort: Number(getFlag(rest, "--smtp-port") ?? 465),
        smtpSecure: getFlag(rest, "--smtp-secure") !== "false",
        username,
        password,
        smtpUsername: getFlag(rest, "--smtp-user") ?? null,
        smtpPassword: getFlag(rest, "--smtp-pass") ?? null,
      });
      console.log("Saved email account:", acct);
      return;
    }

    if (group === "email" && cmd === "test") {
      const slug = rest[0];
      if (!slug) {
        console.error("Usage: npm run cli -- email test <slug>");
        process.exit(1);
      }
      console.log(await emailService.testAccount(slug));
      return;
    }

    if (group === "oauth" && cmd === "clients") {
      const oauth = new OAuthService(database, config, logger);
      const list = oauth.listClients();
      if (list.length === 0) {
        console.log("No OAuth 2.1 clients registered yet.");
        return;
      }
      console.table(
        list.map((c) => ({
          clientId: c.clientId,
          name: c.clientName,
          authMethod: c.tokenEndpointAuthMethod,
          activeTokens: c.activeTokens,
          redirectUris: c.redirectUris.join(", "),
        }))
      );
      return;
    }

    if (group === "oauth" && cmd === "client-add") {
      const name = rest[0];
      const redirectUri = rest[1];
      if (!name || !redirectUri) {
        console.error(
          "Usage: npm run cli -- oauth client-add <name> <redirect_uri> [--secret]"
        );
        process.exit(1);
      }
      const oauth = new OAuthService(database, config, logger);
      const created = oauth.registerClient({
        client_name: name,
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: hasFlag(rest, "--secret") ? "client_secret_post" : "none",
      });
      console.log("Registered OAuth 2.1 client (save client_secret now if shown):");
      console.log(JSON.stringify(created, null, 2));
      return;
    }

    if (group === "oauth" && cmd === "revoke") {
      const clientId = rest[0];
      if (!clientId) {
        console.error("Usage: npm run cli -- oauth revoke <client_id>");
        process.exit(1);
      }
      const oauth = new OAuthService(database, config, logger);
      const ok = oauth.revokeClient(clientId);
      console.log(ok ? `Revoked & deleted OAuth client ${clientId}.` : `Client not found: ${clientId}`);
      return;
    }

    if (group === "mcp" && cmd === "list") {
      const hub = new McpHubService(config.resolvedMcpServersPath, logger);
      const file = hub.loadConfigFile();
      const entries = Object.entries(file.mcpServers);
      if (entries.length === 0) {
        console.log(`No external MCP servers configured in ${config.resolvedMcpServersPath}.`);
        return;
      }
      console.table(
        entries.map(([name, cfg]) => ({
          name,
          enabled: cfg.enabled,
          transport: cfg.transport ?? (cfg.url ? "http" : "stdio"),
          target: cfg.url ?? `${cfg.command} ${cfg.args.join(" ")}`.trim(),
          allowTools: cfg.allowTools.length || "all",
        }))
      );
      return;
    }

    if (group === "mcp" && cmd === "add") {
      const name = rest[0];
      const command = getFlag(rest, "--cmd");
      const url = getFlag(rest, "--url");
      if (!name || (!command && !url)) {
        console.error(
          'Usage:\n  npm run cli -- mcp add <name> --cmd <command> [--args "arg1 arg2"] [--allow "t1,t2"] [--approve "t3"]\n  npm run cli -- mcp add <name> --url <https://.../mcp> [--allow "t1,t2"]'
        );
        process.exit(1);
      }
      const argsStr = getFlag(rest, "--args");
      const allowStr = getFlag(rest, "--allow");
      const approveStr = getFlag(rest, "--approve");
      const hub = new McpHubService(config.resolvedMcpServersPath, logger);
      const file = hub.loadConfigFile();
      file.mcpServers[name] = {
        enabled: true,
        transport: url ? "http" : "stdio",
        ...(command ? { command } : {}),
        args: argsStr ? argsStr.split(/\s+/).filter(Boolean) : [],
        env: {},
        ...(url ? { url } : {}),
        headers: {},
        allowTools: allowStr ? allowStr.split(",").map((s) => s.trim()).filter(Boolean) : [],
        denyTools: [],
        requireApprovalTools: approveStr
          ? approveStr.split(",").map((s) => s.trim()).filter(Boolean)
          : [],
      };
      hub.saveConfigFile(file);
      console.log(`Saved external MCP server "${name}" to ${config.resolvedMcpServersPath}. Restart Toro or POST /api/mcp/reload.`);
      return;
    }

    if (group === "mcp" && cmd === "remove") {
      const name = rest[0];
      if (!name) {
        console.error("Usage: npm run cli -- mcp remove <name>");
        process.exit(1);
      }
      const hub = new McpHubService(config.resolvedMcpServersPath, logger);
      const file = hub.loadConfigFile();
      if (!(name in file.mcpServers)) {
        console.log(`Server "${name}" not found.`);
        return;
      }
      delete file.mcpServers[name];
      hub.saveConfigFile(file);
      console.log(`Removed "${name}" from ${config.resolvedMcpServersPath}.`);
      return;
    }

    if (group === "mcp-cmd") {
      const __dirname = path.dirname(fileURLToPath(import.meta.url));
      const rootDir = path.resolve(__dirname, "..");
      console.log("1) Register Toro Unified MCP Hub in Codex CLI:");
      console.log(`   codex mcp add toro -- node ${path.join(rootDir, "dist/mcp-stdio.js")}`);
      console.log("\n2) Local Streamable HTTP MCP endpoint (while Toro is running):");
      console.log(`   http://${config.TORO_HOST}:${config.TORO_PORT}/mcp`);
      console.log("\n3) Connect your Personal ChatGPT (MCP Connector OR Custom GPT):");
      console.log(`   Start a free HTTPS tunnel:`);
      console.log(`     cloudflared tunnel --url http://${config.TORO_HOST}:${config.TORO_PORT}`);
      console.log(`   (or with Tailscale: tailscale funnel ${config.TORO_PORT})`);
      console.log(`   Then use:`);
      console.log(`     - ChatGPT MCP Connector URL: https://<your-tunnel-domain>/mcp`);
      console.log(`     - Custom GPT OpenAPI Schema: https://<your-tunnel-domain>/openapi.json`);
      return;
    }

    console.log(
      [
        "Toro Admin CLI",
        "",
        "Commands:",
        "  telegram login                                  Log in to your personal Telegram account (MTProto)",
        "  telegram chats                                  List your personal Telegram chats & groups",
        "  telegram sync <chat_id> [limit]                 Backfill message history for a chat/group",
        "  whatsapp login                                  Link your personal WhatsApp via terminal QR code",
        "  whatsapp chats                                  List your synced WhatsApp chats & groups",
        "  project add <slug> <path> [--worktree] [...]    Register a local coding project",
        "  project list                                    List registered projects",
        "  codex share [session_id]                        Make saved Toro workers visible in Codex Remote",
        "  link <chat_id_or_wa_jid> <project_slug>         Link a Telegram/WhatsApp group to a project",
        "  email add --slug ... --email ... --imap-host ... --smtp-host ... --pass ...",
        "  email test <slug>                               Test IMAP & SMTP connectivity",
        "  caldav status                                   Check Radicale (calendars, task lists, address books)",
        "  contacts import <file.vcf> [--book <slug>]      Import a contacts export (e.g. Google Contacts vCard)",
        "  contacts search <text>                          Find contacts by name, email or phone",
        "  tasks sync                                      Sync reminders <-> the shared calendar now",
        "  notes sync                                      Sync notes <-> the shared calendar now",
        "  oauth clients                                   List registered OAuth 2.1 clients",
        "  oauth client-add <name> <redirect_uri> [--secret] Pre-register a static OAuth 2.1 client",
        "  oauth revoke <client_id>                        Revoke tokens & remove an OAuth 2.1 client",
        "  mcp list                                        List aggregated external MCP servers",
        "  mcp add <name> --cmd ... | --url ...            Add an external MCP server to the Hub",
        "  mcp remove <name>                               Remove an external MCP server from the Hub",
        "  mcp-cmd                                         Print Codex & ChatGPT MCP connection commands",
      ].join("\n")
    );
  } finally {
    database.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
