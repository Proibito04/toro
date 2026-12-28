/**
 * Isolated Toro fixture server for Android development, UI inspection, and E2E testing.
 * Uses a temporary SQLite database and mocked external providers — never touches personal data.
 *
 * Usage:
 *   npx tsx android/scripts/fixture-server.ts
 *   # Port defaults to 3457 (TORO_FIXTURE_PORT), API key defaults to "toro-dev-fixture-key"
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApiServer } from "../../src/api/server.js";
import { loadConfig } from "../../src/config/env.js";
import { createDatabase } from "../../src/db/client.js";
import { codexRuns, codexSessions, type CodexSessionRow } from "../../src/db/schema.js";
import type { AiProvider, StructuredCompletionParams } from "../../src/providers/ai-provider.js";
import { ApprovalService } from "../../src/services/approval.service.js";
import { AttachmentService } from "../../src/services/attachment.service.js";
import { AttentionService } from "../../src/services/attention.service.js";
import { BrainService } from "../../src/services/brain.service.js";
import { ChatContextService } from "../../src/services/chat-context.service.js";
import { CodexService, type CodexExecutionResult } from "../../src/services/codex.service.js";
import { ConversationService } from "../../src/services/conversation.service.js";
import { EmailService, type EmailTransportAdapter, type FetchedImapMessage } from "../../src/services/email.service.js";
import { ImportanceRulesStore } from "../../src/services/importance-rules.js";
import { JobTrackerService } from "../../src/services/job-tracker.service.js";
import { LinkService } from "../../src/services/link.service.js";
import { MemoryService } from "../../src/services/memory.service.js";
import { NoteService } from "../../src/services/note.service.js";
import { NotebookCatalog } from "../../src/services/notebooks.js";
import { ProjectModeService } from "../../src/services/project-mode.service.js";
import { ReminderListCatalog } from "../../src/services/reminder-lists.js";
import { MessageHumanizerService } from "../../src/services/style/message-humanizer.service.js";
import { StyleAnalyzerService } from "../../src/services/style/style-analyzer.service.js";
import { StyleStoreService } from "../../src/services/style/style-store.service.js";
import { TriageQueueStore } from "../../src/services/triage-queue.js";
import { TriageService } from "../../src/services/triage.service.js";
import { ToolRegistry } from "../../src/tools/registry.js";
import { newId, nowIso } from "../../src/utils/ids.js";
import { createLogger } from "../../src/utils/logger.js";
import { withOperations } from "../../tests/operations-fixture.js";

function initGitRepo(dir: string, files: Record<string, string>, dirtyFile?: [string, string]) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      stdio: "ignore",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Edoardo",
        GIT_AUTHOR_EMAIL: "edoardo@example.test",
        GIT_COMMITTER_NAME: "Edoardo",
        GIT_COMMITTER_EMAIL: "edoardo@example.test",
      },
    });
  git(["init", "-b", "main"]);
  git(["add", "."]);
  git(["commit", "-m", "feat: initial repository structure"]);
  if (dirtyFile) {
    fs.writeFileSync(path.join(dir, dirtyFile[0]), dirtyFile[1], "utf8");
  }
}

type FixtureMail = Partial<FetchedImapMessage> & Pick<FetchedImapMessage, "fromAddr" | "subject" | "textBody"> & { minutesAgo: number };

/** Mailboxes in memory: what the app marks as read shows up here and in the log, as on a real server. */
function fixtureMailboxes(accounts: Record<string, { address: string; inbox: FixtureMail[]; sent: FixtureMail[] }>) {
  const boxes = new Map<string, FetchedImapMessage[]>();
  for (const [slug, { address, inbox, sent }] of Object.entries(accounts)) {
    const fill = (mailbox: string, mails: FixtureMail[]) => boxes.set(`${slug}/${mailbox}`, mails.map(({ minutesAgo, ...mail }, i) => ({
      uid: 101 + i, messageId: `<${mailbox.toLowerCase()}-${101 + i}@${slug}.example.test>`, toAddrs: address,
      sentAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(), isRead: mailbox !== "INBOX", isFlagged: false, headers: {}, ...mail,
    })));
    fill("INBOX", inbox);
    fill("Sent", sent);
  }
  const box = (slug: string, mailbox: string) => boxes.get(`${slug}/${mailbox}`) ?? [];
  const transport: EmailTransportAdapter = {
    fetchMessages: async (account, { mailbox, limit }) => {
      await new Promise((r) => setTimeout(r, 400));
      return box(account.slug, mailbox).slice(-limit).map((mail) => ({ ...mail }));
    },
    listMailboxes: async () => [{ path: "INBOX" }, { path: "Sent", specialUse: "\\Sent" }],
    setReadFlags: async (account, flags) => {
      for (const { mailbox, uid, isRead } of flags) {
        const mail = box(account.slug, mailbox).find((m) => m.uid === uid);
        if (mail) mail.isRead = isRead;
        console.log(`[fixture] ${account.slug}/${mailbox} uid=${uid} ${isRead ? "+" : "-"}\\Seen "${mail?.subject}"`);
      }
    },
    sendMessage: async () => { throw new Error("The fixture never sends email"); },
    testConnection: async () => ({ imapOk: true, smtpOk: true, details: "Simulated mailbox" }),
  };
  return transport;
}

const STUDIO = "edoardo@studio.example.test";
const TRACKING = `https://click.offerte.example.test/ls/click?upn=${"u001.aZ3x9Kq".repeat(24)}`;
const FIXTURE_MAIL = {
  studio: {
    address: STUDIO,
    inbox: [
      {
        minutesAgo: 9 * 24 * 60, isRead: true, fromAddr: "Chiara Conti <chiara@aurora.example.test>", subject: "Prime idee per l'app mobile",
        textBody: "Ciao Edoardo,\n\nti giro le prime idee per la palette. Che ne dici del verde scuro come sfondo?\n\nChiara",
      },
      {
        minutesAgo: 26 * 60, isRead: true, fromAddr: "GitHub <noreply@github.example.test>", subject: "[toro-core] Release v2.4 checklist ready",
        textBody: "Build #412 succeeded on branch main.\nAll 36 test files passed.\n\nView it on GitHub [https://github.example.test/toro-core/actions/runs/412]",
      },
      {
        minutesAgo: 6 * 60, fromAddr: "Offerte Volo <newsletter@offerte.example.test>", subject: "Solo oggi: Torino–Lisbona da 29 € ✈️",
        textBody: `[https://cdn.offerte.example.test/logo.png]\n\u200c\u00a0\u200c\u00a0\u200c\u00a0\n\nLe tariffe di dicembre\n\nPrenota ora [${TRACKING}]\n\n====================\n\nNon vuoi più riceverle? Annulla l'iscrizione\n[${TRACKING}&u=1]`,
      },
      {
        minutesAgo: 4 * 60, fromAddr: "Chiara Conti <chiara@aurora.example.test>", subject: "Re: Approvazione palette e tipografia mobile",
        textBody: [
          "Ciao Edoardo,", "", "abbiamo visto l'anteprima con Bosco, Carta, Salvia e Ottone insieme a Manrope + Instrument Sans + DM Mono. Approvato al 100%!", "",
          "Restano due cose:", "- ci confermi la consegna per venerdì 15 gennaio?", "- la demo è su https://aurora.example.test/demo, la password è quella solita.", "",
          "A presto,", "Chiara", "", "Il giorno lun 21 dic 2026 alle ore 10:12 Edoardo <edoardo@studio.example.test> ha scritto:",
          "> Ciao Chiara,", "> in allegato l'anteprima con i nuovi colori.", "> Edoardo",
        ].join("\n"),
      },
      {
        minutesAgo: 55, isFlagged: true, fromAddr: "amministrazione@fornitore.test", subject: "Fattura #2026-418 — Rinnovo infrastruttura cloud",
        textBody: "Buongiorno Edoardo,\n\nin allegato trova la fattura #2026-418 per il mese corrente.\nScadenza prevista: 30 dicembre.\n\nCordiali saluti,\nAmministrazione",
      },
    ],
    sent: [{
      minutesAgo: 30 * 60, fromAddr: `Edoardo <${STUDIO}>`, toAddrs: "Chiara Conti <chiara@aurora.example.test>", subject: "Approvazione palette e tipografia mobile",
      textBody: "Ciao Chiara,\nin allegato l'anteprima con i nuovi colori.\nEdoardo",
    }],
  },
  polito: {
    address: "edoardo@polito.example.test",
    inbox: [{
      minutesAgo: 3 * 24 * 60, isRead: true, fromAddr: "Segreteria Didattica <segreteria@polito.example.test>", subject: "Appelli della sessione invernale",
      textBody: "Gentile studente,\n\ngli appelli della sessione invernale sono online. Le iscrizioni chiudono il 10 gennaio.\n\nSegreteria Didattica",
    }],
    sent: [],
  },
} satisfies Parameters<typeof fixtureMailboxes>[0];

async function main() {
  const port = Number(process.env.TORO_FIXTURE_PORT ?? 3457);
  const host = process.env.TORO_FIXTURE_HOST ?? "127.0.0.1";
  const apiKey = process.env.TORO_FIXTURE_API_KEY ?? "toro-dev-fixture-key";

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "toro-android-fixture-"));
  const projectsDir = path.join(root, "projects");
  const dbPath = path.join(root, "fixture.db");
  const attachmentsDir = path.join(root, "attachments");
  fs.mkdirSync(projectsDir, { recursive: true });

  const toroCorePath = path.join(projectsDir, "toro-core");
  const auroraWebPath = path.join(projectsDir, "aurora-web");
  const sandboxPath = path.join(projectsDir, "mobile-sandbox");

  initGitRepo(
    toroCorePath,
    {
      "README.md": "# Toro Core\nSelf-hosted assistant engine and API.\n",
      "src/auth.ts": "export function verifyRedirect(uri: string) { return uri.startsWith('https://'); }\n",
    },
    ["src/auth.ts", "export function verifyRedirect(uri: string) { return uri.startsWith('https://') || uri.startsWith('toro://'); }\n"]
  );
  initGitRepo(auroraWebPath, {
    "README.md": "# Aurora Web\nDesign system & landing page.\n",
    "index.html": "<h1>Aurora</h1>\n",
  });
  fs.mkdirSync(sandboxPath, { recursive: true });
  fs.writeFileSync(path.join(sandboxPath, "README.md"), "# Mobile Sandbox\nExperiments.\n");

  const config = loadConfig({
    TORO_DB_PATH: dbPath,
    TORO_API_KEY: apiKey,
    TORO_HOST: host,
    TORO_PORT: String(port),
    TORO_PROJECTS_DIRS: projectsDir,
    CODEX_APP_SERVER_SOCKET: "off",
    CODEX_DEFAULT_CWD: root,
    CODEX_BRAIN_MODEL: "gpt-5.4",
    CODEX_WORK_MODEL: "gpt-5.4-codex",
    CODEX_BRAIN_REASONING_EFFORT: "medium",
    ATTENTION_QUIET_HOURS: "23:00-07:30",
    STYLE_HUMANIZER_ENABLED: "true",
  });
  const logger = createLogger("info");
  const database = createDatabase(dbPath);
  const jobTracker = new JobTrackerService();

  let restyleCount = 0;
  const aiProvider: AiProvider = {
    name: "fixture-ai",
    healthCheck: async () => ({ ok: true, details: "Mock AI provider ready" }),
    completeStructured: async (params: StructuredCompletionParams) => {
      if (params.schemaName === "attention_reply_draft" && params.untrusted) {
        await new Promise((r) => setTimeout(r, 2500)); // long enough to see the app wait
        return {
          reply: "Ciao Chiara,\n\ngrazie, ottima notizia! Confermo la consegna per venerdì 15 gennaio. Guardo la demo in giornata e ti scrivo se trovo qualcosa.\n\nEdoardo",
          context: "Chiara Conti segue il progetto mobile per Aurora. Ha approvato palette e tipografia e aspetta la conferma della consegna per venerdì 15 gennaio.",
        } as never;
      }
      if (params.schemaName === "attention_reply_draft" || params.schemaName === "chat_reply") {
        return {
          reply: "Ciao! Ho verificato adesso — il fix sul redirect iOS è pronto, puoi riprovare tra due minuti.",
        } as never;
      }
      if (params.schemaName === "triage_decision") {
        return {
          verdict: "propose_actions",
          reason: "Il rilascio iOS è bloccato dal loop OAuth.",
          summary: "Ada segnala un loop sul login iOS",
          needs_reply: true,
          reply_message_number: 1,
          ack_reply: "Ciao Ada, ci guardo subito e ti aggiorno appena ho la diagnosi.",
          proposals: [
            {
              type: "start_codex_session",
              title: "Fix iOS OAuth redirect loop",
              details: "Inspect src/auth.ts and fix the iOS redirect loop during OAuth callback handling.",
              use_worktree: false,
            },
          ],
        } as never;
      }
      if (params.schemaName === "humanize_message" || params.schemaName.includes("style")) {
        restyleCount++;
        const variants = [
          "Ciao! Guardato adesso: ho sistemato il redirect su iOS, tra 2 min puoi testare.",
          "Ehi, tutto a posto — ho risolto il bug del login su iOS, prova pure adesso!",
          "Perfetto, fix pushato per il login iOS. Dimmi se ora fila liscio.",
        ];
        return {
          rewritten: variants[restyleCount % variants.length],
          text: variants[restyleCount % variants.length],
          changed: true,
          register: "informal_peer",
        } as never;
      }
      if (params.schemaName === "chat_context_update") {
        return {
          chats: [
            {
              chat: "C1",
              context: "Contesto aggiornato: discussione attiva sul rilascio v2.4 e verifica staging.",
              alerts: [],
              reminders: [],
            },
          ],
        } as never;
      }
      const promptLower = params.userPrompt.toLowerCase();
      const reply = promptLower.includes("briefing") || promptLower.includes("riepilogo")
        ? "## Riepilogo rapido\n\n- **2 decisioni** in attesa (fix iOS su `toro-core` + bozza email)\n- **3 chat** aspettano risposta (Elena, PoliTO Lab, Luca)\n- **5 promemoria** aperti oggi\n\nVuoi che avvii subito la diagnosi su `toro-core`?"
        : `Ricevuto! Ho controllato il contesto corrente.\n\n- Stato progetto: **operativo**\n- Nessun conflitto aperto\n\n\`\`\`bash\ngit status --short\nM src/auth.ts\n\`\`\`\n\nDimmi pure se vuoi creare un promemoria o aprire una sessione Codex.`;
      return {
        action: "respond",
        thought: "Responded from fixture provider",
        tool_calls: [],
        reply,
      } as never;
    },
  };

  const conversationService = new ConversationService(database);
  const memoryService = new MemoryService(database);
  const approvalService = new ApprovalService(database);
  const emailService = new EmailService(database, approvalService, logger, fixtureMailboxes(FIXTURE_MAIL));
  const codexService = new CodexService(database, conversationService, config, logger, jobTracker);
  const attachmentService = new AttachmentService(attachmentsDir);
  const attentionService = new AttentionService(config, database, conversationService, aiProvider, logger);
  const importanceRules = new ImportanceRulesStore(database);
  const styleStore = new StyleStoreService(database);
  const styleAnalyzer = new StyleAnalyzerService(styleStore, aiProvider, logger);
  const messageHumanizer = new MessageHumanizerService(
    config,
    styleStore,
    styleAnalyzer,
    conversationService,
    aiProvider,
    logger,
    emailService
  );
  attentionService.setMessageHumanizer(messageHumanizer);
  const chatContextService = new ChatContextService(
    config,
    database,
    conversationService,
    aiProvider,
    approvalService,
    importanceRules,
    logger,
    attentionService
  );
  const triageQueue = new TriageQueueStore(database, config.TRIAGE_WINDOW_MS);
  const triageService = new TriageService(
    config,
    aiProvider,
    conversationService,
    memoryService,
    codexService,
    approvalService,
    logger,
    triageQueue,
    jobTracker
  );
  triageService.setMessageHumanizer(messageHumanizer);
  const projectModeService = new ProjectModeService({
    config,
    database,
    codexService,
    conversationService,
    memoryService,
    approvalService,
    attachmentService,
    logger,
  });
  const linkService = new LinkService(database, conversationService, codexService, {
    projectsDirs: [projectsDir],
  });
  const reminderLists = new ReminderListCatalog(memoryService.reminders);
  const noteService = new NoteService(database);
  const notebooks = new NotebookCatalog(noteService);

  // Mock external delivery handlers so approvals execute cleanly and visibly
  approvalService.registerHandler("send_whatsapp_message", async (payload) => {
    logger.info({ jid: payload.jid }, "[fixture] Simulated WhatsApp send");
    return { sent: true, simulated: true };
  });
  approvalService.registerHandler("send_telegram_message", async (payload) => {
    logger.info({ externalChatId: payload.externalChatId }, "[fixture] Simulated Telegram send");
    return { sent: true, simulated: true };
  });
  approvalService.registerHandler("send_email", async (payload) => {
    logger.info({ to: payload.to, subject: payload.subject }, "[fixture] Simulated Email send");
    return { sent: true, simulated: true };
  });

  // Override Codex execution with a fast realistic simulated runner
  codexService.startSession = async (input) => {
    const project = input.projectSlug ? codexService.getProjectBySlug(input.projectSlug) : null;
    const now = nowIso();
    const sessionId = newId("cdx");
    const runId = newId("run");
    const session: CodexSessionRow = {
      id: sessionId,
      projectId: project?.id ?? null,
      cwd: project?.rootPath ?? root,
      backend: "exec",
      codexThreadId: `thr_${sessionId.slice(-6)}`,
      title: input.title || input.prompt.slice(0, 60),
      status: "running",
      sandboxMode: input.sandboxMode ?? "workspace-write",
      useWorktree: Boolean(input.useWorktree),
      worktreePath: null,
      lastPrompt: input.prompt,
      lastResponse: "",
      conversationId: null,
      originJson: input.origin ? JSON.stringify(input.origin) : null,
      createdAt: now,
      updatedAt: now,
    };
    database.db.insert(codexSessions).values(session).run();
    database.db.insert(codexRuns).values({
      id: runId,
      sessionId,
      prompt: input.prompt,
      responseText: "",
      exitCode: null,
      durationMs: null,
      gitDiffStat: null,
      startedAt: now,
      finishedAt: null,
    }).run();
    input.onSessionCreated?.(session);

    const job = jobTracker.startJob({
      kind: "codex",
      title: `[${project?.slug ?? "host"}] ${session.title}`,
      phase: "Inspecting repository & running checks…",
      meta: { projectSlug: project?.slug, sessionId },
    });
    const step1 = job.startStep("Read src/auth.ts");
    await new Promise((r) => setTimeout(r, 900));
    job.finishStep(step1, "done", "Found missing toro:// scheme check");
    const step2 = job.startStep("Run unit tests");
    await new Promise((r) => setTimeout(r, 900));
    job.finishStep(step2, "done", "14/14 passed");

    const responseText = `Ho identificato e corretto il problema richiesto.\n\n- Aggiornato \`src/auth.ts\` per accettare il callback \`toro://\`\n- Verificati 14 test unitari (tutti verdi)\n- Nessuna regressione rilevata.`;
    const gitDiffStat = " src/auth.ts | 4 ++--\n 1 file changed, 2 insertions(+), 2 deletions(-)";
    const finished = nowIso();
    database.sqlite
      .prepare("UPDATE codex_sessions SET status='idle', last_response=?, updated_at=? WHERE id=?")
      .run(responseText, finished, sessionId);
    database.sqlite
      .prepare("UPDATE codex_runs SET response_text=?, exit_code=0, duration_ms=1800, git_diff_stat=?, finished_at=? WHERE id=?")
      .run(responseText, gitDiffStat, finished, runId);
    job.complete("Fixed OAuth redirect and verified tests");

    const updatedSession = codexService.getSession(sessionId)!;
    return {
      session: updatedSession,
      run: {
        id: runId,
        sessionId,
        prompt: input.prompt,
        responseText,
        exitCode: 0,
        durationMs: 1800,
        gitDiffStat,
        startedAt: now,
        finishedAt: finished,
      },
      responseText,
      gitDiffStat,
      exitCode: 0,
    } as CodexExecutionResult;
  };

  codexService.continueSession = async (input) => {
    const existing = codexService.getSession(input.sessionId);
    if (!existing) throw new Error(`Session not found: ${input.sessionId}`);
    const now = nowIso();
    const runId = newId("run");
    database.sqlite.prepare("UPDATE codex_sessions SET status='running', last_prompt=?, updated_at=? WHERE id=?")
      .run(input.prompt, now, existing.id);
    database.db.insert(codexRuns).values({
      id: runId,
      sessionId: existing.id,
      prompt: input.prompt,
      responseText: "",
      exitCode: null,
      durationMs: null,
      gitDiffStat: null,
      startedAt: now,
      finishedAt: null,
    }).run();
    input.onRunStarted?.();

    const job = jobTracker.startJob({
      kind: "codex",
      title: `Continue: ${existing.title}`,
      phase: "Applying follow-up changes…",
      meta: { sessionId: existing.id },
    });
    await new Promise((r) => setTimeout(r, 1200));
    const responseText = `Follow-up completato su \`${existing.id}\`: "${input.prompt}" applicato e verificato.`;
    const finished = nowIso();
    database.sqlite.prepare("UPDATE codex_sessions SET status='idle', last_response=?, updated_at=? WHERE id=?")
      .run(responseText, finished, existing.id);
    database.sqlite.prepare("UPDATE codex_runs SET response_text=?, exit_code=0, duration_ms=1200, finished_at=? WHERE id=?")
      .run(responseText, finished, runId);
    job.complete("Follow-up completed");
    return {
      session: codexService.getSession(existing.id)!,
      run: {
        id: runId,
        sessionId: existing.id,
        prompt: input.prompt,
        responseText,
        exitCode: 0,
        durationMs: 1200,
        gitDiffStat: null,
        startedAt: now,
        finishedAt: finished,
      },
      responseText,
      gitDiffStat: null,
      exitCode: 0,
    } as CodexExecutionResult;
  };

  // ---- Seed rich realistic fixture data ----
  const toroCore = codexService.registerProject({
    slug: "toro-core",
    name: "Toro Core",
    rootPath: toroCorePath,
    description: "Backend Fastify, triage, MCP e sync CalDAV",
    defaultSandbox: "workspace-write",
  });
  const auroraWeb = codexService.registerProject({
    slug: "aurora-web",
    name: "Aurora Web",
    rootPath: auroraWebPath,
    description: "Landing page e design system",
    defaultSandbox: "read-only",
  });

  // Sample project files
  attachmentService.save({
    scope: "toro-core",
    fileName: "architecture-notes.md",
    mimeType: "text/markdown",
    data: Buffer.from("# Toro Mobile Architecture\nSSE + Optimistic concurrency + Keystore.\n"),
  });
  attachmentService.save({
    scope: "toro-core",
    fileName: "oauth-trace.log",
    mimeType: "text/plain",
    data: Buffer.from("[10:12:04] GET /oauth/callback?code=abc -> 302 loop detected\n"),
  });

  // Conversations & links
  const studioDev = conversationService.getOrCreateConversation({
    source: "whatsapp",
    externalId: "1203630111222333@g.us",
    title: "Studio Dev",
    chatType: "group",
  });
  conversationService.setConversationContext(studioDev.id, {
    context: "Rilascio v2.4 previsto per venerdì. Ada sta testando il flusso OAuth su iOS e segnala un loop di redirect.",
  });
  const linkStudio = conversationService.linkConversationToProject({
    projectId: toroCore.id,
    conversationId: studioDev.id,
    autoTriage: true,
    triageInstructions: "Segnala bug bloccanti sul rilascio e richieste tecniche",
  });

  const elenaDm = conversationService.getOrCreateConversation({
    source: "whatsapp",
    externalId: "393401112233@s.whatsapp.net",
    title: "Elena Rossi",
    chatType: "dm",
  });
  conversationService.setConversationContext(elenaDm.id, {
    context: "Organizzazione pranzo questa settimana in centro a Torino.",
  });

  const politoGroup = conversationService.getOrCreateConversation({
    source: "telegram_user",
    externalId: "-1001999888777",
    title: "PoliTO Lab",
    chatType: "group",
  });
  conversationService.setConversationContext(politoGroup.id, {
    context: "Preparazione demo architettura sistemi distribuiti per martedì prossimo.",
  });
  conversationService.linkConversationToProject({
    projectId: auroraWeb.id,
    conversationId: politoGroup.id,
    autoTriage: false,
  });

  const lucaDm = conversationService.getOrCreateConversation({
    source: "whatsapp",
    externalId: "393479998877@s.whatsapp.net",
    title: "Luca Bianchi",
    chatType: "dm",
  });
  conversationService.setConversationContext(lucaDm.id, {
    context: "Accesso e configurazione ambiente di staging.",
  });

  const commDm = conversationService.getOrCreateConversation({
    source: "telegram_user",
    externalId: "88442211",
    title: "Studio Conti",
    chatType: "dm",
  });

  const mutedChat = conversationService.getOrCreateConversation({
    source: "telegram_user",
    externalId: "-100555444333",
    title: "Offerte Hardware",
    chatType: "group",
  });
  attentionService.muteChat(mutedChat.id);

  const excludedChat = conversationService.getOrCreateConversation({
    source: "whatsapp",
    externalId: "promo@g.us",
    title: "Promo & Volantini",
    chatType: "group",
  });
  conversationService.excludeChat(excludedChat.id);

  // Trigger real triage for Studio Dev -> creates the Hero Codex Decision with original message + context!
  const { message: adaMsg } = conversationService.appendMessage({
    conversationId: studioDev.id,
    role: "member",
    senderName: "Ada",
    content: "Ciao @edoardo, controlli il bug del login su iOS? Resta in loop sul redirect OAuth e blocca la build di venerdì.",
    sentAt: new Date(Date.now() - 14 * 60_000).toISOString(),
    metadata: { mentionsMe: true },
  });
  triageService.enqueueMessage({
    conversation: studioDev,
    message: adaMsg,
    project: toroCore,
    link: linkStudio,
  });
  await triageService.flushAll();

  // Alerts (Waiting on you)
  const { message: elenaMsg } = conversationService.appendMessage({
    conversationId: elenaDm.id,
    role: "member",
    senderName: "Elena Rossi",
    content: "Ehi! Sei libero per pranzo giovedì verso l'una o preferisci spostare a venerdì?",
    sentAt: new Date(Date.now() - 42 * 60_000).toISOString(),
  });
  attentionService.trackNotified({
    conversation: elenaDm,
    message: elenaMsg,
    summary: "Chiede conferma per il pranzo di giovedì o venerdì",
    priority: "urgent",
  });

  const { message: marcoMsg } = conversationService.appendMessage({
    conversationId: politoGroup.id,
    role: "member",
    senderName: "Marco",
    content: "@edoardo riesci a dare un occhio alla slide sull'architettura prima di stasera?",
    sentAt: new Date(Date.now() - 19 * 60_000).toISOString(),
    metadata: { mentionsMe: true },
  });
  attentionService.trackNotified({
    conversation: politoGroup,
    message: marcoMsg,
    summary: "Ti ha taggato per rivedere la slide sull'architettura",
    priority: "urgent",
  });

  const { message: lucaMsg } = conversationService.appendMessage({
    conversationId: lucaDm.id,
    role: "member",
    senderName: "Luca Bianchi",
    content: "Ti ho mandato i parametri del nodo staging, dimmi se riesci ad accedere via SSH.",
    sentAt: new Date(Date.now() - 135 * 60_000).toISOString(),
  });
  attentionService.trackNotified({
    conversation: lucaDm,
    message: lucaMsg,
    summary: "Aspetta conferma sull'accesso SSH allo staging",
    priority: "normal",
  });

  const { message: commMsg } = conversationService.appendMessage({
    conversationId: commDm.id,
    role: "member",
    senderName: "Studio Conti",
    content: "Quando hai un attimo inviami l'estratto trimestrale.",
    sentAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
  });
  const commAlertId = attentionService.trackNotified({
    conversation: commDm,
    message: commMsg,
    summary: "Richiesta estratto trimestrale",
    priority: "normal",
  });
  if (commAlertId) {
    attentionService.snooze(commAlertId, new Date(Date.now() + 5 * 3600_000).toISOString());
  }

  // Two email accounts with their mailboxes, and an email approval proposal with attachment!
  for (const [slug, { address }] of Object.entries(FIXTURE_MAIL)) {
    emailService.addAccount({
      slug,
      emailAddress: address,
      displayName: "Edoardo",
      imapHost: "imap.example.test",
      smtpHost: "smtp.example.test",
      username: "edoardo",
      password: "fixture-password",
    });
    for (const mailbox of ["INBOX", "Sent"]) await emailService.syncAccount(slug, { mailbox });
  }

  emailService.proposeSendEmail({
    accountSlug: "studio",
    to: "chiara@aurora.example.test",
    cc: "team@aurora.example.test",
    subject: "Preventivo Q1 + piano rilascio mobile",
    text: "Ciao Chiara,\n\nin allegato trovi il preventivo aggiornato e la roadmap per il rilascio nativo Android.\nFammi sapere se va bene così procediamo venerdì.\n\nEdoardo",
    attachments: [
      {
        filename: "preventivo-q1-2027.pdf",
        contentType: "application/pdf",
        contentBase64: Buffer.from("%PDF-1.4 fixture pdf document content for testing").toString("base64"),
      },
    ],
  });

  // Grouped approval batch (2 items)
  approvalService.createActionBatch([
    {
      actionType: "save_memory",
      projectId: toroCore.id,
      payload: {
        title: "Staging SSH port",
        content: "Il nodo staging di Luca risponde sulla porta 2222 con chiave ed25519.",
        category: "fact",
      },
      previewText: "Salva memoria: Staging SSH port (porta 2222 ed25519)",
    },
    {
      actionType: "create_reminder",
      projectId: toroCore.id,
      payload: {
        title: "Testare SSH su nodo staging con Luca",
        dueAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
        notes: "Verificare chiave ed25519 su porta 2222",
      },
      previewText: "Promemoria: Testare SSH su nodo staging con Luca",
    },
  ]);

  // Reminders that repeat: one from a message, one with a title of several lines
  approvalService.createPendingAction({
    actionType: "create_reminder",
    sourceConversationId: commDm.id,
    payload: {
      title: "Inviare l'estratto trimestrale allo Studio Conti", recurrence: "monthly",
      dueAt: new Date(Date.now() + 48 * 3600_000).toISOString(), notes: "Lo chiede ogni mese per la contabilità",
      source: "telegram", sourceLabel: "Telegram · Studio Conti", sourceConversationId: commDm.id, sourceMessageId: commMsg.id,
    },
    previewText: "TODO (repeats monthly): Inviare l'estratto trimestrale allo Studio Conti · Telegram · Studio Conti",
  });
  approvalService.createPendingAction({
    actionType: "create_reminder",
    projectId: toroCore.id,
    payload: {
      title: "Controllare i log del nodo di staging, i certificati in scadenza, lo spazio libero sul disco e le copie di sicurezza prima di chiudere la settimana",
      recurrence: "weekly", projectId: toroCore.id,
    },
    previewText: "TODO (repeats weekly): Controllare i log del nodo di staging",
  });

  // Pre-existing idle Codex session with 2 turns
  const existingSessionId = "cdx_fixture_history";
  database.db.insert(codexSessions).values({
    id: existingSessionId,
    projectId: toroCore.id,
    cwd: toroCorePath,
    backend: "exec",
    codexThreadId: "thr_demo_9912",
    title: "Audit SSE reconnect & auth headers",
    status: "idle",
    sandboxMode: "workspace-write",
    useWorktree: false,
    worktreePath: null,
    lastPrompt: "Verify SSE event stream cleanup on client disconnect",
    lastResponse: "Verificata la pulizia dei listener su `req.raw.on('close')` e aggiunto heartbeat ogni 25s senza leak di timer.",
    conversationId: null,
    originJson: null,
    createdAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
    updatedAt: new Date(Date.now() - 95 * 60_000).toISOString(),
  }).run();
  database.db.insert(codexRuns).values([
    {
      id: "run_hist_1",
      sessionId: existingSessionId,
      prompt: "Check auth middleware for EventSource and Bearer headers",
      responseText: "Confermato: `server.ts` accetta sia `Authorization: Bearer` che `X-API-Key` e `?api_key=` su tutte le rotte protette.",
      exitCode: 0,
      durationMs: 14200,
      gitDiffStat: " src/api/mobile.routes.ts | 42 ++++++++++++++++++++++++++++++++++++++++++\n 1 file changed, 42 insertions(+)",
      startedAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
      finishedAt: new Date(Date.now() - 119 * 60_000).toISOString(),
    },
    {
      id: "run_hist_2",
      sessionId: existingSessionId,
      prompt: "Verify SSE event stream cleanup on client disconnect",
      responseText: "Verificata la pulizia dei listener su `req.raw.on('close')` e aggiunto heartbeat ogni 25s senza leak di timer.",
      exitCode: 0,
      durationMs: 8900,
      gitDiffStat: null,
      startedAt: new Date(Date.now() - 100 * 60_000).toISOString(),
      finishedAt: new Date(Date.now() - 95 * 60_000).toISOString(),
    },
  ]).run();

  // Reminders across all sections
  const reminders = memoryService.reminders;
  reminders.create({
    title: "Inviare fattura mensile allo studio",
    dueAt: new Date(Date.now() - 18 * 3600_000).toISOString(),
    categories: ["Lavoro"],
    notes: "Controllare numero progressivo #2026-418",
    source: "app",
  });
  reminders.create({
    title: "Verificare build iOS con Ada dopo il fix OAuth",
    dueAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
    projectId: toroCore.id,
    categories: ["Toro-core", "Lavoro"],
    sourceConversationId: studioDev.id,
    sourceMessageId: adaMsg.id,
    sourceLabel: "WhatsApp · Studio Dev · Ada",
    source: "app",
  });
  reminders.create({
    title: "Chiamare Sara per conferma weekend",
    dueAt: new Date(Date.now() + 5 * 3600_000).toISOString(),
    categories: ["Personale"],
    source: "app",
  });
  reminders.create({
    title: "Allenamento forza · scheda B",
    dueAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
    recurrence: "weekly",
    categories: ["Salute"],
    source: "app",
  });
  reminders.create({
    title: "Comprare caffè in grani Etiopia",
    dueAt: null,
    categories: ["Casa"],
    source: "app",
  });
  const doneRem = reminders.create({
    title: "Backup certificati SSL server",
    dueAt: new Date(Date.now() - 3600_000).toISOString(),
    categories: ["Lavoro"],
    source: "app",
  });
  reminders.complete(doneRem.id);

  // Notes, Memories, Goals
  noteService.create({
    title: "Linee guida UX Galaxy S24 Ultra",
    body: "Azioni frequenti nella zona del pollice in basso.\nContesto, stato e titoli editoriali nella parte alta.\nTarget tattili minimi 48dp, animazioni spring interrompibili.",
    tags: ["android", "design"],
    notebookSlug: "progetti",
    projectId: toroCore.id,
  });
  noteService.create({
    title: "Checklist rilascio v2.4",
    body: "- Verificare migrazione SQLite\n- Controllare SSE heartbeat dietro reverse proxy\n- Validare notifiche push e fasce di silenzio",
    tags: ["release"],
    notebookSlug: "lavoro",
    projectId: toroCore.id,
  });
  noteService.create({
    title: "Idee ristoranti Torino centro",
    body: "1. Scannabue (San Salvario)\n2. Consorzio\n3. Tre Galline",
    tags: ["torino"],
    notebookSlug: "personale",
  });

  memoryService.saveMemory({
    title: "Brand identity personale",
    content: "Palette Bosco #062F24, Carta #F3F0E8, Salvia #B6D4BC, Edera #32644F, Ottone #BC985C. Font: Manrope, Instrument Sans, DM Mono.",
    category: "preference",
    tags: ["design", "brand"],
    pinned: true,
  });
  memoryService.saveMemory({
    title: "Dispositivo principale",
    content: "Samsung Galaxy S24 Ultra — display 6.8\" 120Hz LTPO AMOLED, uso frequente con una mano.",
    category: "fact",
    tags: ["mobile"],
    pinned: true,
  });
  memoryService.saveMemory({
    title: "Convenzione branch toro-core",
    content: "Branch principale main, test con vitest --maxWorkers=2.",
    category: "decision",
    projectId: toroCore.id,
    tags: ["git"],
  });

  memoryService.createGoal({
    title: "Lanciare Toro Android nativo per uso quotidiano",
    description: "Parità completa con il bot Telegram, 120Hz fluidi, SSE real-time e design su misura per S24 Ultra.",
    priority: "high",
    targetDate: "2027-01-15",
    projectId: toroCore.id,
  });
  memoryService.createGoal({
    title: "Completare restyling Aurora Web",
    description: "Pubblicare la nuova homepage con il design system aggiornato.",
    priority: "medium",
    targetDate: "2027-02-01",
    projectId: auroraWeb.id,
  });

  // Pre-seed Mobile Android General & Project Chat history (multi-screen scrollable thread)
  const generalChat = conversationService.getOrCreateConversation({
    source: "api",
    externalId: "toro-android:general",
    chatType: "bot",
    title: "Toro",
  });
  const seedGeneralHistory: Array<{ role: "user" | "assistant"; minutesAgo: number; content: string }> = [
    { role: "user", minutesAgo: 310, content: "Ricordami cosa abbiamo deciso ieri sul deploy staging." },
    { role: "assistant", minutesAgo: 309, content: "Ieri hai confermato che il nodo staging di Luca risponde sulla porta `2222` con chiave `ed25519` e che le migrazioni SQLite vanno testate su una copia isolata prima del rilascio." },
    { role: "user", minutesAgo: 260, content: "Controlla se ci sono aggiornamenti su aurora-web." },
    { role: "assistant", minutesAgo: 259, content: "Su **aurora-web** il branch `main` è pulito (`0` file modificati). Resta aperto l'obiettivo di completare il restyling della homepage entro il **1 febbraio**." },
    { role: "user", minutesAgo: 215, content: "Quali email importanti sono arrivate questa settimana?" },
    { role: "assistant", minutesAgo: 214, content: "Ho trovato **2 email non lette** sull'account `studio`:\n- **Commercialista · Fattura #2026-418** (in scadenza questa settimana)\n- **Marco · PoliTO Lab** — conferma slot demo di venerdì mattina" },
    { role: "user", minutesAgo: 170, content: "Perfetto, tienimi d'occhio la fattura nei promemoria." },
    { role: "assistant", minutesAgo: 169, content: "Fatto: il promemoria **Inviare fattura mensile allo studio** è attivo nella lista `Lavoro` con riferimento `#2026-418`." },
    { role: "user", minutesAgo: 135, content: "Come siamo messi con le regole di priorità per le notifiche?" },
    { role: "assistant", minutesAgo: 134, content: "Sono attive le regole su:\n- bug bloccanti sui rilasci\n- messaggi di Elena e del team **Studio Dev**\n- scadenze universitarie PoliTO e fatture\n\nFascia silenzio configurata dalle **23:00 alle 07:30**." },
    { role: "user", minutesAgo: 95, content: "Hai visto se la sessione SSE ripulisce bene i timer alla chiusura?" },
    { role: "assistant", minutesAgo: 94, content: "Sì, nella sessione Codex `cdx_fixture_history` abbiamo verificato `req.raw.on('close')` con heartbeat ogni `25s` e zero leak di listener." },
    { role: "user", minutesAgo: 45, content: "Fammi il punto della mattina su progetti e priorità." },
    {
      role: "assistant",
      minutesAgo: 44,
      content:
        "## Punto della mattina\n\nEcco cosa richiede la tua attenzione oggi:\n- **Studio Dev**: Ada ha segnalato un loop OAuth su iOS (`toro-core`) — ho già preparato una proposta Codex pronta da rivedere.\n- **Elena Rossi** aspetta conferma per il pranzo di giovedì.\n- **2 email non lette** sull'account `studio`.\n\n```bash\n# Stato rapido repo\ngit -C toro-core status --short\nM src/auth.ts\n```\n\nVuoi partire dalla diagnosi su `toro-core`?",
    },
  ];
  for (const item of seedGeneralHistory) {
    conversationService.appendMessage({
      conversationId: generalChat.id,
      role: item.role,
      senderName: item.role === "user" ? "Edoardo" : "Toro",
      content: item.content,
      sentAt: new Date(Date.now() - item.minutesAgo * 60_000).toISOString(),
    });
  }

  const projectChat = conversationService.getOrCreateConversation({
    source: "api",
    externalId: `toro-android:project:${toroCore.id}`,
    chatType: "bot",
    title: "Toro Core",
  });
  conversationService.appendMessage({
    conversationId: projectChat.id,
    role: "user",
    senderName: "Edoardo",
    content: "Qual è lo stato del branch `main`?",
    sentAt: new Date(Date.now() - 25 * 60_000).toISOString(),
  });
  conversationService.appendMessage({
    conversationId: projectChat.id,
    role: "assistant",
    senderName: "Toro",
    content: "Su **toro-core** sei su `main` con 1 file modificato (`src/auth.ts`). L'ultima sessione Codex `cdx_fixture_history` è terminata con successo.",
    sentAt: new Date(Date.now() - 24 * 60_000).toISOString(),
  });

  // Seed 1 recent finished job so /jobs looks realistic right away
  const seedJob = jobTracker.startJob({
    kind: "email",
    title: "Sync emails (studio)",
    phase: "Fetched 3 messages",
  });
  seedJob.addMilestone("Connected IMAP studio", "done");
  seedJob.complete("3 messages synced");

  importanceRules.set(
    "Segnala sempre: bug bloccanti sui rilasci, messaggi di Elena e del team Studio Dev, scadenze universitarie PoliTO e fatture in scadenza. Ignora newsletter e gruppi promo."
  );

  const toolRegistry = new ToolRegistry(withOperations({
    conversationService,
    memoryService,
    emailService,
    codexService,
    approvalService,
    linkService,
    triageService,
    importanceRules,
    chatContextService,
    projectModeService,
    reminderLists,
    noteService,
    notebooks,
    messageHumanizer,
  }));

  const brainService = new BrainService(
    config,
    aiProvider,
    toolRegistry,
    conversationService,
    memoryService,
    emailService,
    codexService,
    approvalService,
    logger,
    linkService,
    jobTracker
  );

  const app = createApiServer(withOperations({
    config,
    database,
    logger,
    aiProvider,
    conversationService,
    memoryService,
    approvalService,
    emailService,
    codexService,
    brainService,
    toolRegistry,
    chatContextService,
    jobTracker,
    reminderLists,
    noteService,
    notebooks,
    messageHumanizer,
    projectModeService,
    attachmentService,
    attentionService,
    triageService,
    importanceRules,
    linkService,
  }));

  await app.listen({ host, port });
  console.log(`TORO_FIXTURE_READY url=http://${host}:${port} key=${apiKey} root=${root}`);

  const shutdown = async () => {
    triageService.stop();
    attentionService.stop();
    await app.close();
    database.close();
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error("Fixture server failed:", err);
  process.exit(1);
});
