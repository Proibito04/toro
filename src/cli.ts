import readline from "node:readline/promises";
import { Writable } from "node:stream";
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
import { execFile } from "node:child_process";
import { childEnvironment } from "./utils/child-env.js";
import { promisify } from "node:util";
import { FirebaseClient, loadFirebaseSetup } from "./services/firebase.js";
import { PushDeviceStore, pushToPhones } from "./services/push.service.js";
import { createT3Service } from "./services/t3/t3.service.js";
import { T3_PAIRING_SCOPES } from "./services/t3/auth.js";
import { T3Error } from "./services/t3/client.js";
import { createPersonalDataServices } from "./services/personal-data.js";
import { collectionSlug } from "./services/calendar.service.js";
import { ReminderTaskSyncService } from "./services/reminder-task-sync.service.js";
import { NoteService } from "./services/note.service.js";
import { NoteSyncService } from "./services/note-sync.service.js";
import { resolveStyleAiProvider } from "./providers/openai-compatible-provider.js";
import { StyleStoreService } from "./services/style/style-store.service.js";
import { StyleAnalyzerService } from "./services/style/style-analyzer.service.js";
import { MessageHumanizerService } from "./services/style/message-humanizer.service.js";
import {
  ensureStyleImportFolders,
  exportStyleJsonl,
  importStyleFromDirectory,
} from "./services/style/style-importers.js";
import type { StylePlatform, StyleRegister, StyleScopeType } from "./services/style/types.js";

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

/** Asks the T3 on this machine for a one-time code. Anyone who can run this already owns that T3. */
async function createT3PairingCode(bin: string): Promise<string> {
  const args = ["auth", "pairing", "create", ...T3_PAIRING_SCOPES.flatMap((s) => ["--scope", s]), "--ttl", "5m", "--label", "Toro", "--json"];
  try {
    const { stdout } = await promisify(execFile)(bin, args, { env: childEnvironment(), timeout: 30_000 });
    return (JSON.parse(stdout.slice(stdout.indexOf("{"))) as { credential: string }).credential;
  } catch (err) {
    const reason = (err as { code?: string }).code === "ENOENT" ? `"${bin}" was not found (set T3_BIN)` : `"${bin} auth pairing create" failed`;
    throw new Error(`${reason}. Create a pairing code in T3 yourself and pass it with --code.`);
  }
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

    if (group === "t3") {
      const t3 = createT3Service(config, codexService.projectService);
      if (!t3) {
        console.error("T3 is turned off: T3_URL=off in .env.");
        process.exitCode = 1;
        return;
      }
      if (cmd === "connect") {
        const code = getFlag(rest, "--code") ?? (await createT3PairingCode(config.T3_BIN));
        const session = await t3.auth.signIn(code);
        const status = await t3.status();
        console.log(`Signed in to T3 ${status?.version} at ${t3.url} until ${session.expiresAt.slice(0, 10)}.`);
        const missing = (await t3.listProjects()).filter((p) => p.slug && !p.t3ProjectId);
        for (const p of missing) console.log(`Not in T3 yet: ${p.slug} (${p.folder}). Add it: npm run cli -- t3 link ${p.slug}`);
        return;
      }
      if (cmd === "disconnect") {
        console.log((await t3.auth.signOut()) ? "Signed out of T3." : "Toro was not signed in to T3.");
        return;
      }
      if (cmd === "link" && rest[0]) {
        const project = await t3.linkProject(rest[0]);
        console.log(`${project.slug}: ${project.created ? "added to T3" : "already in T3"} (${project.folder})`);
        return;
      }
      if (cmd === "projects") {
        console.table((await t3.listProjects()).map((p) => ({ toro: p.slug ?? "-", t3: p.t3ProjectId ? "yes" : "no", name: p.name, folder: p.folder })));
        return;
      }
      if (cmd === "threads") {
        const { threads, total } = await t3.listThreads({ projectSlug: rest[0], limit: 50 });
        console.table(threads.map((t) => ({ title: t.title, project: t.projectSlug ?? t.projectName, status: t.status, model: t.model, updated: t.updatedAt })));
        if (total > threads.length) console.log(`Showing ${threads.length} of ${total}.`);
        return;
      }
      console.error("Usage: npm run cli -- t3 connect [--code <pairing code>] | disconnect | projects | link <slug> | threads [slug]");
      process.exitCode = 1;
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

    if (group === "email" && cmd === "password") {
      const slug = rest[0];
      if (!slug || !emailService.getAccountBySlug(slug)) {
        console.error("Usage: npm run cli -- email password <slug>");
        process.exit(1);
      }
      // Typed into a hidden prompt, so it stays out of the shell history
      process.stdout.write(`New password for ${slug} (not shown): `);
      const hidden = new Writable({ write: (_chunk, _encoding, done) => done() });
      const rl = readline.createInterface({ input: process.stdin, output: hidden, terminal: process.stdin.isTTY });
      const password = await rl.question("");
      rl.close();
      console.log("\nChecking...");
      const { saved, imapOk, smtpOk, loginRefused } = await emailService.changePassword(slug, password);
      if (saved) console.log(`Saved. Reading mail: ${imapOk ? "ok" : "failed"}. Sending mail: ${smtpOk ? "ok" : "failed"}.`);
      else {
        console.error(loginRefused ? "The mail server refused this password. Nothing was changed." : "The mail server does not answer. Nothing was changed.");
        process.exitCode = 1;
      }
      return;
    }

    if (group === "email" && cmd === "listen") {
      const [slug, state = "on"] = rest;
      if (slug && !["on", "off"].includes(state)) {
        console.error("Usage: npm run cli -- email listen [<slug> [on|off]]");
        process.exit(1);
      }
      if (slug) emailService.setListening(slug, state === "on");
      console.table(emailService.listAccounts().map((a) => ({ slug: a.slug, email: a.emailAddress, listening: a.listening })));
      if (slug && state === "on") console.log("Toro reads the mail that arrives from now on (it starts within a minute).");
      return;
    }

    if (group === "push" && cmd === "test") {
      const firebase = loadFirebaseSetup(config.resolvedFirebaseDir);
      if ("problem" in firebase) {
        console.error(`Push is off: ${firebase.problem}`);
        process.exitCode = 1;
        return;
      }
      const devices = new PushDeviceStore(database);
      if (!devices.list().length) {
        console.error("Firebase is set up, but no phone is registered yet. Restart Toro, then open the Android app once.");
        process.exitCode = 1;
        return;
      }
      const { sent, errors } = await pushToPhones(new FirebaseClient(firebase.setup), devices, {
        data: { type: "test" }, urgent: true, collapseKey: "test",
      });
      console.log(`Test notification sent to ${sent} phone(s).`);
      for (const err of errors) console.error(err instanceof Error ? err.message : err);
      if (!sent) process.exitCode = 1;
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

    if (group === "style") {
      const styleAiProvider = resolveStyleAiProvider(config, aiProvider, logger);
      const styleStore = new StyleStoreService(database);
      const styleAnalyzer = new StyleAnalyzerService(styleStore, styleAiProvider, logger, config.STYLE_MODEL);
      const messageHumanizer = new MessageHumanizerService(
        config,
        styleStore,
        styleAnalyzer,
        conversationService,
        styleAiProvider,
        logger,
        emailService
      );

      if (cmd === "init") {
        const dirs = ensureStyleImportFolders(config.resolvedStyleImportsDir);
        console.log(`Style import folders ready at ${config.resolvedStyleImportsDir}:`);
        for (const d of dirs) console.log(`  - ${path.relative(process.cwd(), d)}`);
        return;
      }

      if (cmd === "status" || !cmd) {
        ensureStyleImportFolders(config.resolvedStyleImportsDir);
        const stats = styleStore.getStats();
        console.log(`Style Humanizer: ${messageHumanizer.isEnabled() ? "enabled" : "disabled"} (provider: ${styleAiProvider.name})`);
        console.log(`Imports dir:     ${config.resolvedStyleImportsDir}`);
        console.log(`Examples:        ${stats.totalExamples}`);
        if (Object.keys(stats.byPlatform).length > 0) console.log(`  By platform:   ${JSON.stringify(stats.byPlatform)}`);
        if (Object.keys(stats.byRegister).length > 0) console.log(`  By register:   ${JSON.stringify(stats.byRegister)}`);
        if (Object.keys(stats.byOrigin).length > 0) console.log(`  By origin:     ${JSON.stringify(stats.byOrigin)}`);
        console.log(`Corrections:     ${stats.correctionsCount} (${stats.correctionsWithPreferenceCount} with learned preference)`);
        console.log(`Profiles:        ${stats.profilesCount}`);
        for (const p of stats.profiles) {
          console.log(`  - ${p.scopeType}:${p.scopeId} (${p.sampleCount} samples${p.manualOverride ? ", manual" : ""}${p.hasProfileText ? "" : ", metrics only"})`);
        }
        return;
      }

      if (cmd === "import") {
        const importsDir = path.resolve(process.cwd(), getFlag(rest, "--dir") ?? config.resolvedStyleImportsDir);
        ensureStyleImportFolders(importsDir);
        const meFlag = getFlag(rest, "--me");
        const selfNames = meFlag
          ? meFlag.split(",").map((s) => s.trim()).filter(Boolean)
          : config.resolvedStyleSelfNames;
        const skipDb = hasFlag(rest, "--no-db");
        const skipEmail = hasFlag(rest, "--no-email");
        const maxPerFileFlag = getFlag(rest, "--max-per-file");
        const maxPerFile = maxPerFileFlag ? Number(maxPerFileFlag) : undefined;

        console.log(`Scanning ${importsDir} (self names: ${selfNames.join(", ")})...`);
        const dirReport = await importStyleFromDirectory(styleStore, conversationService, {
          importsDir,
          selfNames,
          ...(maxPerFile && Number.isFinite(maxPerFile) ? { maxPerFile } : {}),
        });
        console.log(`Files processed: ${dirReport.filesProcessed} (+${dirReport.inserted} new, ${dirReport.skippedDuplicates} duplicates)`);
        for (const f of dirReport.byFile) {
          const match = f.matchedConversationId ? ` -> matched ${f.matchedConversationId}` : "";
          console.log(`  - [${f.platform}/${f.register}] ${f.file}: +${f.inserted} (${f.skipped} dup)${match}`);
          if (f.warning) console.log(`    ⚠️  ${f.warning}`);
        }
        for (const skipped of dirReport.filesSkipped) {
          console.log(`  - skipped: ${skipped}`);
        }

        if (!skipDb) {
          console.log(skipEmail ? "Harvesting authentic messages from Toro SQLite..." : "Syncing Sent emails (IMAP) & harvesting Toro SQLite...");
          const harvested = await messageHumanizer.harvestNow({
            syncSentEmail: !skipEmail,
          });
          for (const s of harvested.sentSync) {
            if (s.error) console.log(`  - email [${s.accountSlug}] Sent sync failed: ${s.error}`);
            else console.log(`  - email [${s.accountSlug}] synced ${s.syncedCount} from "${s.mailbox}"`);
          }
          console.log(
            `DB harvest: chats +${harvested.chatInserted} (${harvested.chatSkipped} dup), emails +${harvested.emailInserted} (${harvested.emailSkipped} dup)`
          );
        }

        const stats = styleStore.getStats();
        console.log(`\nTotal durable style examples: ${stats.totalExamples} (${JSON.stringify(stats.byRegister)})`);
        return;
      }

      if (cmd === "analyze") {
        const scopeArg = getFlag(rest, "--scope");
        const force = hasFlag(rest, "--force");
        const skipLlm = hasFlag(rest, "--metrics-only");
        if (scopeArg && scopeArg !== "all") {
          const [scopeType, scopeId] = scopeArg.includes(":")
            ? (scopeArg.split(":", 2) as [StyleScopeType, string])
            : scopeArg === "global"
              ? (["global", "default"] as [StyleScopeType, string])
              : (["register", scopeArg] as [StyleScopeType, string]);
          console.log(`Analyzing style scope ${scopeType}:${scopeId}...`);
          const res = await styleAnalyzer.analyzeScope({ scopeType, scopeId, force, skipLlm });
          if (!res.profile) {
            console.log("No examples found for that scope.");
            return;
          }
          console.log(`\n=== ${res.profile.scopeType}:${res.profile.scopeId} (${res.profile.sampleCount} samples) ===`);
          console.log(res.profile.profileText || "(metrics only)");
          return;
        }

        console.log("Analyzing global, register, and active conversation style profiles...");
        const summary = await styleAnalyzer.analyzeAll({ force, skipLlm });
        for (const p of summary.updatedProfiles) {
          console.log(`  ✅ ${p.scopeType}:${p.scopeId} (${p.sampleCount} samples${p.skippedManualOverride ? ", kept manual override" : ""})`);
        }
        if (summary.skippedScopes.length > 0) {
          console.log(`  Skipped (no data / errors): ${summary.skippedScopes.join(", ")}`);
        }
        return;
      }

      if (cmd === "test") {
        const draft = rest.find((a) => !a.startsWith("--"));
        if (!draft) {
          console.error('Usage: npm run cli -- style test "<draft>" [--chat "<name>"] [--platform whatsapp|telegram|email] [--register casual_dm|work_group|...]');
          process.exit(1);
        }
        const chatQuery = getFlag(rest, "--chat");
        const platform = (getFlag(rest, "--platform") as StylePlatform | undefined) ?? "whatsapp";
        const register = getFlag(rest, "--register") as StyleRegister | undefined;
        let conversationId: string | undefined;
        let chatTitle: string | undefined;
        if (chatQuery) {
          const conv = conversationService
            .listConversations({ limit: 500 })
            .find((c) => c.title.toLowerCase().includes(chatQuery.toLowerCase()));
          if (conv) {
            conversationId = conv.id;
            chatTitle = conv.title;
          } else {
            chatTitle = chatQuery;
          }
        }
        const out = await messageHumanizer.humanize({
          text: draft,
          platform,
          register,
          conversationId,
          chatTitle,
        });
        console.log(`Platform: ${out.platform} | Register: ${out.register} | Profiles: [${out.usedProfileScopes.join(", ")}] | Examples: ${out.usedExampleCount} | Corrections: ${out.usedCorrectionCount}`);
        if (out.warning) console.log(`⚠️  ${out.warning}`);
        console.log(`\n--- RAW DRAFT ---\n${out.originalText}`);
        console.log(`\n--- HUMANIZED (${out.changed ? "changed" : "unchanged"}) ---\n${out.text}`);
        return;
      }

      if (cmd === "eval") {
        const count = Number(getFlag(rest, "--count") ?? 10);
        const register = getFlag(rest, "--register") as StyleRegister | undefined;
        console.log(`Running holdout style evaluation on ${count} authentic message(s)...`);
        const items = await styleAnalyzer.evaluateHoldout(
          (inp) => messageHumanizer.humanize(inp),
          { count, register }
        );
        if (items.length === 0) {
          console.log("Not enough examples yet (need replies >= 25 chars). Run `npm run cli -- style import` first.");
          return;
        }
        items.forEach((item, idx) => {
          console.log(`\n[${idx + 1}/${items.length}] ${item.register}${item.chatTitle ? ` · ${item.chatTitle}` : ""}`);
          if (item.contextText) console.log(`  Context:   ${item.contextText.replace(/\n/g, " | ").slice(0, 160)}`);
          console.log(`  AI Draft:  ${item.neutralDraft}`);
          console.log(`  Humanized: ${item.humanizedDraft}`);
          console.log(`  Real You:  ${item.realEdoardo}`);
        });
        return;
      }

      if (cmd === "export-jsonl") {
        const outFile = path.resolve(process.cwd(), rest[0] ?? "./data/style-dataset.jsonl");
        const counts = exportStyleJsonl(styleStore, outFile);
        console.log(`Exported ${counts.examples} example(s) and ${counts.corrections} correction(s) to ${outFile}`);
        return;
      }
    }

    if (group === "mcp-cmd") {
      const __dirname = path.dirname(fileURLToPath(import.meta.url));
      const rootDir = path.resolve(__dirname, "..");
      console.log("1) Register Toro Unified MCP Hub in Codex CLI:");
      console.log(`   codex mcp add toro -- node ${path.join(rootDir, "dist/mcp-stdio.js")}`);
      console.log("\n2) Local Streamable HTTP MCP endpoint (while Toro is running):");
      console.log(`   http://${config.TORO_HOST}:${config.TORO_PORT}/mcp`);
      console.log("\n3) Connect your Personal ChatGPT (MCP Connector OR Custom GPT):");
      const publicUrl = config.TORO_PUBLIC_URL?.replace(/\/+$/, "");
      if (!publicUrl) {
        console.log("   Choose an HTTPS tunnel");
        console.log(`     tailscale funnel --bg --https=10000 ${config.TORO_PORT}`);
        console.log(`     cloudflared tunnel --url http://${config.TORO_HOST}:${config.TORO_PORT}`);
        console.log("   Set TORO_PUBLIC_URL in .env to the HTTPS origin including the port, then restart Toro.");
      }
      const origin = publicUrl || "https://<your-tunnel-domain>";
      console.log(`     - ChatGPT MCP Connector URL: ${origin}/mcp`);
      console.log(`     - Custom GPT OpenAPI Schema: ${origin}/openapi.json`);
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
        "  t3 connect [--code <pairing code>]              Sign Toro in to T3 Code for 30 days (also renews)",
        "  t3 projects | t3 link <slug>                    Compare projects with T3 | add a Toro project to T3",
        "  t3 threads [slug]                               List T3 threads with their live status",
        "  t3 disconnect                                   Sign Toro out of T3",
        "  codex share [session_id]                        Make saved Toro workers visible in Codex Remote",
        "  link <chat_id_or_wa_jid> <project_slug>         Link a Telegram/WhatsApp group to a project",
        "  email add --slug ... --email ... --imap-host ... --smtp-host ... --pass ...",
        "  email test <slug>                               Test IMAP & SMTP connectivity",
        "  email password <slug>                           Set a new password (asked, checked, then saved)",
        "  push test                                       Send a test notification to the Android app",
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
        "  style init                                      Create data/style-imports/ folders for chat/email exports",
        "  style status                                    Show stored style examples, profiles, and edit corrections",
        '  style import [--me "Edoardo"] [--no-email]      Import exports + harvest Toro DB & IMAP Sent emails',
        "  style analyze [--scope global|<register>]       Distill writing-style profiles (Codex CLI + metrics)",
        '  style test "<draft>" [--chat "<name>"]          Dry-run humanizer on a sample draft',
        "  style eval [--count 10] [--register <reg>]      Side-by-side holdout benchmark against your real messages",
        "  style export-jsonl [path]                       Export collected examples & corrections to JSONL",
      ].join("\n")
    );
  } finally {
    database.close();
  }
}

main().catch((err) => {
  // These already say what is wrong and what to do
  console.error(err instanceof T3Error ? err.message : err);
  process.exit(1);
});
