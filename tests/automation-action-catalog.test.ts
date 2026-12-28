import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { SiteRegistry } from "../src/automations/shared/sites.js";
import { AutomationStore } from "../src/automations/store.js";
import {
  ActionCatalog,
  WorkflowEngine,
  WorkflowRecoveryStore,
  buildWorkflowCapabilities,
  createDefaultActionCatalog,
  planFromPlainLanguage,
  toAutomationDefinition,
  type ActionDefinition,
  type WorkflowActionContext,
  type WorkflowBrowserHandle,
  type WorkflowDefinition,
  type WorkflowServices,
} from "../src/automations/workflow/index.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import type { AiProvider } from "../src/providers/ai-provider.js";
import { ApprovalService } from "../src/services/approval.service.js";
import { EmailService, type EmailTransportAdapter } from "../src/services/email.service.js";
import { ReminderService } from "../src/services/reminder.service.js";
import type { Logger } from "../src/utils/logger.js";

const silentLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  trace: vi.fn(),
  fatal: vi.fn(),
  child: () => silentLogger,
} as unknown as Logger;

/** Paths of the objects in a JSON schema that allow unknown properties or leave a declared one optional. */
function openObjects(schema: unknown, at = "$"): string[] {
  if (!schema || typeof schema !== "object") return [];
  const { type, properties = {}, required = [], additionalProperties } = schema as {
    type?: unknown; properties?: object; required?: string[]; additionalProperties?: unknown;
  };
  const open = [type].flat().includes("object") &&
    (additionalProperties !== false || Object.keys(properties).some((name) => !required.includes(name)));
  return [...(open ? [at] : []), ...Object.entries(schema).flatMap(([key, value]) => openObjects(value, `${at}.${key}`))];
}

describe("Unified Action Catalog (M3)", () => {
  let tmpDir: string;
  let filesRoot: string;
  let database: ToroDatabase;
  let store: AutomationStore;
  let recovery: WorkflowRecoveryStore;
  let approvalService: ApprovalService;
  let emailService: EmailService;
  let reminderService: ReminderService;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-wf-catalog-"));
    filesRoot = path.join(tmpDir, "files");
    fs.mkdirSync(filesRoot, { recursive: true, mode: 0o700 });
    database = createDatabase(":memory:");
    store = new AutomationStore(database);
    recovery = new WorkflowRecoveryStore(database.sqlite);
    approvalService = new ApprovalService(database);
    const transport: EmailTransportAdapter = {
      fetchMessages: vi.fn(async () => []),
      sendMessage: vi.fn(async () => ({ messageId: "<m@x>", accepted: ["a@b.c"] })),
      testConnection: vi.fn(async () => ({ imapOk: true, smtpOk: true, details: "ok" })),
    };
    emailService = new EmailService(database, approvalService, silentLogger, transport);
    emailService.addAccount({
      slug: "work",
      emailAddress: "edoardo@work.example",
      imapHost: "imap.work.example",
      smtpHost: "smtp.work.example",
      username: "edoardo",
      password: "pw",
    });
    reminderService = new ReminderService(database);
  });

  afterEach(() => {
    database.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeActionCtx(
    services: WorkflowServices,
    stepId = "step_1",
    action = "custom",
    extra: Partial<WorkflowActionContext> = {},
  ): WorkflowActionContext {
    return {
      runId: "run_test",
      automationId: "auto_test",
      step: { id: stepId, action },
      stepIndex: 0,
      preview: false,
      signal: new AbortController().signal,
      guard: () => {},
      templateContext: {
        parameters: {},
        previous: {},
        outputs: {},
        steps: {},
      },
      services,
      recovery,
      runtimeState: {
        browserSessions: new Map(),
        activeBrowserKey: null,
        cleanups: [],
      },
      ...extra,
    };
  }

  it("registers all 9 built-in M3 categories and prevents duplicate registrations", () => {
    const catalog = createDefaultActionCatalog();
    const categories = catalog.list().map(action => action.category);

    const expectedCategories = [
      "browser",
      "email",
      "files",
      "whatsapp",
      "telegram",
      "calendar",
      "reminders",
      "ai",
      "control",
    ];
    for (const cat of expectedCategories) {
      expect(categories).toContain(cat);
    }

    const expectedIds = [
      "browser.open", "browser.navigate", "browser.click", "browser.fill", "browser.download", "browser.extract",
      "email.read", "email.search", "email.filter", "email.attachments",
      "files.save", "files.read", "files.rename", "files.organize",
      "whatsapp.resolve_contact", "whatsapp.send", "telegram.send", "telegram.send_file", "message.send",
      "calendar.read", "calendar.search", "calendar.create",
      "reminders.create", "reminders.search", "reminders.complete",
      "ai.analyze", "ai.filter", "ai.select", "ai.extract", "ai.classify", "ai.compose",
      "control.condition", "control.wait", "control.ask_owner", "control.compare",
    ];
    for (const id of expectedIds) {
      expect(catalog.has(id)).toBe(true);
    }

    expect(() => catalog.register(catalog.require("email.read"))).toThrow(/Duplicate/);
  });

  it("makes a dynamically registered custom action immediately discoverable by planner, editor, capabilities, and WorkflowEngine", async () => {
    const catalog = createDefaultActionCatalog();
    const syncSpy = vi.fn(async (input: { leadName: string; score: number }) => ({
      synced: true,
      crmId: `crm_${input.leadName.toLowerCase().replace(/\s+/g, "_")}`,
      score: input.score,
    }));

    const customAction: ActionDefinition<{ leadName: string; score: number }> = {
      id: "crm.sync_lead",
      category: "crm",
      label: "Sync CRM lead",
      description: "Syncs a qualified lead record to the CRM integration",
      inputSchema: z.object({ leadName: z.string().min(1), score: z.number().min(0).max(100) }).strict(),
      inputFields: [
        { name: "leadName", type: "string", required: true, description: "Lead full name", example: "Acme Corp" },
        { name: "score", type: "number", required: true, description: "Qualification score (0..100)", defaultValue: 80 },
      ],
      outputDescription: "CRM sync receipt ({ synced, crmId, score })",
      requiredIntegrations: ["ai"],
      permissions: ["control_flow"],
      previewBehavior: "side_effect_preview",
      retryable: true,
      async execute(input) {
        const res = await syncSpy(input);
        return { output: res, preview: { crmId: res.crmId } };
      },
      async simulate(input) {
        return {
          output: { synced: false, crmId: `sim_${input.leadName}`, score: input.score },
          preview: { simulated: true, leadName: input.leadName },
        };
      },
    };

    catalog.register(customAction);

    // 1. Discoverable in assistant & editor metadata with capability flags
    const capsWithoutAi = buildWorkflowCapabilities({ filesRoot });
    const editorMetaOffline = catalog.describeForEditor(capsWithoutAi).find((m) => m.id === "crm.sync_lead")!;
    expect(editorMetaOffline).toMatchObject({
      id: "crm.sync_lead",
      category: "crm",
      available: false,
      missingIntegrations: ["ai"],
    });

    const mockAi: AiProvider = {
      name: "mock",
      healthCheck: async () => ({ ok: true, details: "ok" }),
      completeStructured: vi.fn(async () => ({}) as never),
    };
    const capsWithAi = buildWorkflowCapabilities({ filesRoot, aiProvider: mockAi, telegramConfigured: true });
    const assistantMeta = catalog.describeForAssistant(capsWithAi).find((m) => m.id === "crm.sync_lead")!;
    expect(assistantMeta).toMatchObject({ id: "crm.sync_lead", available: true, missingIntegrations: [] });

    // 2. Immediately discoverable by deterministic planner
    const plan = await planFromPlainLanguage(
      ["Sync CRM lead for Acme Corp using crm.sync_lead", "Send me the summary on Telegram"],
      catalog,
      capsWithAi,
    );
    expect(plan.unsupportedSteps).toEqual([]);
    expect(plan.steps[0]!.action).toBe("crm.sync_lead");
    expect(plan.steps[1]!.action).toBe("message.send");

    // 3. Validated, simulated, and executed through WorkflowEngine via the same contract
    const engine = new WorkflowEngine({
      catalog,
      recovery,
      store,
      services: { aiProvider: mockAi, filesRoot },
    });

    const badDef: WorkflowDefinition = {
      name: "Bad custom input",
      handler: "workflow",
      version: 1,
      mode: "live",
      trigger: { kind: "manual" },
      parameters: {},
      checklist: [{ id: "sync", action: "crm.sync_lead", leadName: "Acme", score: 500 }],
      policy: { onError: "fail", onAmbiguity: "fail", maxRetries: 0, preventDuplicates: true, requireApproval: [] },
      notifications: { onStart: false, onSuccess: false, onFailure: false, onIntervention: false },
    };
    expect(engine.validate(badDef, capsWithAi).valid).toBe(false);

    const goodDef: WorkflowDefinition = {
      ...badDef,
      name: "Sync Acme lead",
      checklist: [{ id: "sync", action: "crm.sync_lead", leadName: "Acme Corp", score: 92, output: "crm" }],
    };
    expect(engine.validate(goodDef, capsWithAi).valid).toBe(true);

    const sim = await engine.simulate(goodDef, { capabilities: capsWithAi });
    expect(sim.valid).toBe(true);
    expect(syncSpy).not.toHaveBeenCalled();

    const auto = store.create(toAutomationDefinition(goodDef), null);
    store.setState(auto.id, auto.revision, "resume");
    const run = store.admit(auto.id, auto.revision, "manual:custom1");
    const claim = store.claim(store.due(10)[0]!, 60_000)!;
    const outcome = await engine.execute({
      ...claim,
      signal: new AbortController().signal,
      guard: () => {},
      checkpoint: (s) => store.checkpoint(claim, s),
    });
    store.finish(claim, outcome);

    expect(outcome).toEqual({ status: "succeeded", result: "workflow_succeeded" });
    expect(syncSpy).toHaveBeenCalledWith({ leadName: "Acme Corp", score: 92 });
    expect(recovery.hydrateOutputs(run.id).outputs.crm).toEqual({
      synced: true,
      crmId: "crm_acme_corp",
      score: 92,
    });
  });

  it("reports missing capabilities and unregistered browser sites cleanly without network probes", () => {
    const catalog = createDefaultActionCatalog();
    const sites = new SiteRegistry();
    sites.registerTestSite({
      siteId: "approved_portal",
      origin: "http://127.0.0.1:45555",
      routes: { home: "/" },
    });

    const caps = buildWorkflowCapabilities({
      sites,
      browserEnabled: false,
      whatsapp: {
        isConnected: () => false,
        hasSavedAuth: () => true,
        findChatsByQuery: () => [],
        sendMessage: vi.fn(),
      },
    });

    expect(caps.browserEnabled).toBe(false);
    expect(caps.aiAvailable).toBe(false);
    expect(caps.integrations.whatsapp).toMatchObject({ available: false, configured: true, connected: false });
    expect(caps.integrations.calendar.available).toBe(false);
    expect(caps.sites[0]).toMatchObject({ siteId: "approved_portal", available: false, reason: "browser_disabled" });

    const waStep = catalog.validateStep(
      { id: "s1", action: "message.send", channel: "whatsapp", recipient: "Mario", text: "Hi" },
      caps,
      0,
    );
    expect(waStep.valid).toBe(false);
    expect(waStep.missingIntegrations).toEqual(["whatsapp"]);

    const unknownSiteStep = catalog.validateStep(
      { id: "s2", action: "browser.open", siteId: "unregistered_site", account: "me" },
      caps,
      1,
    );
    expect(unknownSiteStep.valid).toBe(false);
    expect(unknownSiteStep.issues.some((i) => i.code === "unknown_site")).toBe(true);
    expect(unknownSiteStep.missingIntegrations).toEqual(["browser"]);
  });

  it("executes all 9 built-in action categories cleanly", async () => {
    const catalog = createDefaultActionCatalog();

    // 1. Browser actions (using WorkflowBrowserHandle mock + SiteRegistry)
    const sites = new SiteRegistry();
    sites.registerTestSite({
      siteId: "demo_portal",
      origin: "http://127.0.0.1:43210",
      routes: { reports: "/reports" },
    });
    const fakeSession: WorkflowBrowserHandle = {
      origin: "http://127.0.0.1:43210",
      check: async () => "signed_in",
      view: async () => async () => {},
      input: async () => {},
      close: vi.fn(async () => {}),
      navigate: async (route) => ({ route, url: `http://127.0.0.1:43210/${route}` }),
      fill: async () => ({ filled: true }),
      click: async () => ({ clicked: true }),
      extract: async () => "Invoice Total: 42.50 EUR",
      downloadDocument: async () => ({
        bytes: Buffer.from("%PDF-1.4 sample"),
        filename: "portal-doc.pdf",
        mimeType: "application/pdf",
      }),
    };

    const aiProvider: AiProvider = {
      name: "test-ai",
      healthCheck: async () => ({ ok: true, details: "ok" }),
      completeStructured: vi.fn(async <T>(params: { schemaName: string }): Promise<T> => {
        switch (params.schemaName) {
          case "workflow_ai_analyze":
            return { summary: "Looks good", findings: ["finding-1"], data: { score: 9 } } as T;
          case "workflow_ai_filter":
            return { matchedIndices: [0] } as T;
          case "workflow_ai_select":
            return { selectedIndices: [1], ambiguous: false, reason: "latest" } as T;
          case "workflow_ai_extract":
            return { extracted: { amount: 42.5, currency: "EUR" }, missingFields: [] } as T;
          case "workflow_ai_classify":
            return { category: "invoice", confidence: 0.96, reason: "Contains invoice total" } as T;
          case "workflow_ai_compose":
            return { text: "Composed output" } as T;
          default:
            return {} as T;
        }
      }),
    };

    const calendarEvents: Array<{ id: string; title: string; start: string }> = [];
    const services: WorkflowServices = {
      sites,
      browserFactory: async () => fakeSession,
      browserEnabled: true,
      email: emailService,
      filesRoot,
      aiProvider,
      reminders: reminderService,
      calendar: {
        listCalendars: async () => [],
        listEvents: async ({ query }) =>
          calendarEvents
            .filter((e) => !query || e.title.toLowerCase().includes(query.toLowerCase()))
            .map((e) => ({
              ...e,
              uid: e.id,
              end: e.start,
              allDay: false,
              location: "",
              description: "",
              recurrence: null,
              calendar: "Main",
              calendarSlug: "main",
            })),
        createEvent: async (input) => {
          const item = { id: `/cal/${calendarEvents.length + 1}.ics`, title: input.title, start: input.start };
          calendarEvents.push(item);
          return {
            ...item,
            uid: item.id,
            end: input.end ?? input.start,
            allDay: Boolean(input.allDay),
            location: input.location ?? "",
            description: input.description ?? "",
            recurrence: null,
            calendar: "Main",
            calendarSlug: "main",
          };
        },
      },
      whatsapp: {
        isConnected: () => true,
        findChatsByQuery: () => [{ externalId: "393331234567@s.whatsapp.net", title: "Anna", chatType: "dm" }],
        sendMessage: vi.fn(async ({ jid }) => ({ jid, messageId: "wa_1", sent: true })),
      },
      telegram: {
        isConfigured: () => true,
        sendOwnerMessage: vi.fn(async () => ({ messageId: 10, sent: true })),
        sendFile: vi.fn(async () => ({ messageId: 11, sent: true })),
      },
    };

    const sharedCtx = makeActionCtx(services);

    // Category 1: browser.*
    expect((await catalog.require("browser.open").execute({ siteId: "demo_portal", account: "u1" }, sharedCtx)).output)
      .toMatchObject({ siteId: "demo_portal", status: "signed_in" });
    expect((await catalog.require("browser.navigate").execute({ route: "reports" }, sharedCtx)).output)
      .toMatchObject({ route: "reports" });
    expect((await catalog.require("browser.fill").execute({ label: "Year", value: "2026" }, sharedCtx)).output)
      .toMatchObject({ filled: true });
    expect((await catalog.require("browser.click").execute({ target: "Search" }, sharedCtx)).output)
      .toMatchObject({ clicked: true });
    expect((await catalog.require("browser.extract").execute({ format: "text" }, sharedCtx)).output)
      .toBe("Invoice Total: 42.50 EUR");
    const dl = await catalog.require("browser.download").execute({ saveToFolder: "downloads" }, sharedCtx);
    expect(dl.output).toMatchObject({ filename: "portal-doc.pdf", fileRef: "downloads/portal-doc.pdf" });

    // Category 2: files.*
    const saved = await catalog.require("files.save").execute(
      { folder: "notes", filename: "hello.txt", content: "world" },
      sharedCtx,
    );
    expect(saved.output).toMatchObject({ fileRef: "notes/hello.txt", sizeBytes: 5 });
    const read = await catalog.require("files.read").execute({ fileRef: "notes/hello.txt" }, sharedCtx);
    expect(read.output).toMatchObject({ content: "world" });
    const renamed = await catalog.require("files.rename").execute(
      { fileRef: "notes/hello.txt", newName: "greeting.txt" },
      sharedCtx,
    );
    expect(renamed.output).toMatchObject({ fileRef: "notes/greeting.txt" });
    const organized = await catalog.require("files.organize").execute(
      { sourceFolder: "notes", targetFolder: "archived", groupBy: "extension" },
      sharedCtx,
    );
    expect(organized.output).toMatchObject({ count: 1, moved: [{ fromRef: "notes/greeting.txt", toRef: "archived/txt/greeting.txt" }] });

    // Reject path traversal at runtime too
    await expect(
      catalog.require("files.save").execute({ folder: "../escape", filename: "bad.txt", content: "x" }, sharedCtx),
    ).rejects.toThrow(/invalid path segment|relative path/i);

    // Category 3: email.*
    const acct = emailService.getAccountBySlug("work")!;
    database.sqlite
      .prepare(
        `INSERT INTO email_cache (id, account_id, mailbox, uid, message_id, from_addr, to_addrs, subject, snippet, text_body, sent_at, is_read, is_flagged, fetched_at)
         VALUES ('m_cat_1', ?, 'INBOX', 1, '<c1@x>', 'reports@acme.com', 'edoardo@work.example', 'Monthly Report', 'Due soon', 'Amount 50 EUR', ?, 0, 0, ?)`,
      )
      .run(acct.id, new Date().toISOString(), new Date().toISOString());
    const readMail = await catalog.require("email.read").execute({ account: "work" }, sharedCtx);
    expect(readMail.output).toHaveLength(1);
    const searched = await catalog.require("email.search").execute({ query: "Monthly Report", account: "work" }, sharedCtx);
    expect(searched.output).toHaveLength(1);
    const filtered = await catalog.require("email.filter").execute(
      { input: readMail.output, from: "acme.com", unreadOnly: true },
      sharedCtx,
    );
    expect(filtered.output).toHaveLength(1);
    const atts = await catalog.require("email.attachments").execute(
      {
        email: {
          attachments: [{ filename: "a.pdf", contentType: "application/pdf", contentBase64: Buffer.from("pdf").toString("base64") }],
        },
        filenamePattern: ".pdf",
      },
      sharedCtx,
    );
    expect(atts.output).toHaveLength(1);

    // Categories 4 & 5: whatsapp.* & telegram.*
    const contact = await catalog.require("whatsapp.resolve_contact").execute({ query: "Anna" }, sharedCtx);
    expect(contact.output).toMatchObject({ jid: "393331234567@s.whatsapp.net", name: "Anna" });
    const waSent = await catalog.require("whatsapp.send").execute(
      { jid: "393331234567@s.whatsapp.net", text: "Hi Anna" },
      sharedCtx,
    );
    expect(waSent.output).toMatchObject({ sent: true, messageId: "wa_1" });
    const tgSent = await catalog.require("telegram.send").execute({ recipient: "owner", text: "Hello owner" }, sharedCtx);
    expect(tgSent.output).toMatchObject({ channel: "telegram", sent: true });
    const tgFile = await catalog.require("telegram.send_file").execute(
      { recipient: "owner", fileRef: "downloads/portal-doc.pdf", caption: "Doc" },
      sharedCtx,
    );
    expect(tgFile.output).toMatchObject({ filename: "portal-doc.pdf", sent: true });
    const routed = await catalog.require("message.send").execute(
      { channel: "telegram", recipient: "owner", text: "Routed" },
      sharedCtx,
    );
    expect(routed.output).toMatchObject({ channel: "telegram", sent: true });

    // Category 6: calendar.*
    const createdEv = await catalog.require("calendar.create").execute(
      { title: "Dentist", start: "2026-12-28T10:00:00.000Z" },
      sharedCtx,
    );
    expect(createdEv.output).toMatchObject({ title: "Dentist" });
    const calRead = await catalog.require("calendar.read").execute(
      { from: "2026-12-27T00:00:00.000Z", to: "2026-12-30T00:00:00.000Z" },
      sharedCtx,
    );
    expect(calRead.output).toHaveLength(1);
    const calSearch = await catalog.require("calendar.search").execute(
      { query: "Dentist", from: "2026-12-27T00:00:00.000Z", to: "2026-12-30T00:00:00.000Z" },
      sharedCtx,
    );
    expect(calSearch.output).toHaveLength(1);

    // Category 7: reminders.*
    const createdRem = await catalog.require("reminders.create").execute(
      { title: "Review proposal", notes: "Due Friday" },
      sharedCtx,
    );
    const remId = (createdRem.output as { id: string }).id;
    const foundRems = await catalog.require("reminders.search").execute({ query: "proposal" }, sharedCtx);
    expect(foundRems.output).toHaveLength(1);
    const completedRem = await catalog.require("reminders.complete").execute({ id: remId }, sharedCtx);
    expect((completedRem.output as { completed: { status: string } }).completed.status).toBe("done");

    // Category 8: ai.*
    expect((await catalog.require("ai.analyze").execute({ input: "text", instruction: "Analyze" }, sharedCtx)).aiUsed).toBe(true);
    expect((await catalog.require("ai.filter").execute({ input: ["a", "b"], instruction: "First" }, sharedCtx)).output).toEqual(["a"]);
    expect((await catalog.require("ai.select").execute({ input: ["old", "new"], instruction: "Latest" }, sharedCtx)).output).toBe("new");
    expect((await catalog.require("ai.extract").execute({ input: "42.50 EUR", instruction: "Get amount", fields: ["amount"] }, sharedCtx)).output)
      .toMatchObject({ amount: 42.5 });
    expect((await catalog.require("ai.classify").execute({ input: "Invoice", categories: ["invoice", "spam"] }, sharedCtx)).output)
      .toMatchObject({ category: "invoice" });
    expect((await catalog.require("ai.compose").execute({ input: {}, instruction: "Write" }, sharedCtx)).output)
      .toBe("Composed output");
    // Providers with strict structured output refuse a schema with an open object or an optional property.
    const schemas = vi.mocked(aiProvider.completeStructured).mock.calls.map(([call]) => call);
    expect(schemas.map((call) => call.schemaName).sort()).toEqual([
      "workflow_ai_analyze", "workflow_ai_classify", "workflow_ai_compose", "workflow_ai_extract", "workflow_ai_filter", "workflow_ai_select",
    ]);
    for (const { schemaName, jsonSchema } of schemas) expect(openObjects(jsonSchema), schemaName).toEqual([]);

    // Category 9: control.*
    expect((await catalog.require("control.condition").execute({ condition: { field: "run.preview", op: "falsy" } }, sharedCtx)).output)
      .toMatchObject({ matched: true });
    expect((await catalog.require("control.wait").execute({ durationMs: 1 }, sharedCtx)).output)
      .toEqual({ waitedMs: 1 });
    await expect(
      catalog.require("control.ask_owner").execute({ question: "Proceed?", options: ["yes", "no"] }, sharedCtx),
    ).rejects.toMatchObject({ code: "owner_input_required", kind: "input_required" });
    const cmp = await catalog.require("control.compare").execute({ input: [1, 2], key: "list_snap" }, sharedCtx);
    expect(cmp.output).toMatchObject({ changed: true, hasPrevious: false });
  });
});
