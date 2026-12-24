import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { approvedSiteDescriptor } from "../src/automations/browser/sites.js";
import { SiteRegistry } from "../src/automations/shared/sites.js";
import { AutomationStore } from "../src/automations/store.js";
import {
  WorkflowEngine, WorkflowRecoveryStore, WorkflowStepApprovals, type WorkflowServices,
} from "../src/automations/workflow/index.js";
import { WorkflowStudio } from "../src/automations/workflow/studio.js";
import { createDatabase } from "../src/db/client.js";
import { actionVersion, ApprovalService } from "../src/services/approval.service.js";
import { fromStarter, starters } from "../web/src/lib/automation/builder/starters.js";

const examples = [
  "weekly-summary", "attachment-archive", "calendar-briefing", "retrieve-document", "site-alert", "deliver-document",
];

const cases = [
  ...examples.map(name => ({ source: "JSON", name, starter: undefined })),
  ...starters.map(starter => ({ source: "dashboard", name: starter.id, starter })),
];

test.each(cases)("$source · $name can be reviewed, activated and run offline", async ({ name, starter }) => {
  const db = createDatabase(":memory:");
  const root = mkdtempSync(join(tmpdir(), "toro-workflow-example-"));
  const store = new AutomationStore(db);
  const recovery = new WorkflowRecoveryStore(db.sqlite);
  const approvals = new ApprovalService(db);
  const gate = new WorkflowStepApprovals(db, store, approvals, recovery);
  const sites = new SiteRegistry();
  const provider = vi.fn(async (): Promise<never> => { throw new Error("Live provider used"); });
  try {
    sites.registerTestSite({
      ...approvedSiteDescriptor({
        siteId: "records", origin: "http://127.0.0.1:49123", accounts: ["MEMBER-01"], entryRoute: "home",
        routes: { home: "/account", reports: "/reports" }, loginPaths: ["/login", "/mfa"],
        documents: { route: "reports", pathPrefix: "/pdf/", numberPrefix: "DOC" },
        filters: [], assets: [], accountSelector: "[data-account]",
      }),
      checkAvailability: undefined,
    });
    const services: WorkflowServices = {
      sites, browserFactory: provider, filesRoot: root,
      aiProvider: { name: "test", healthCheck: async () => ({ ok: true, details: "offline" }), completeStructured: provider },
      telegram: { isConfigured: () => true, sendOwnerMessage: provider, sendFile: provider },
      whatsapp: { isConnected: () => true, sendMessage: provider, sendDocument: provider, findChatsByQuery: () => [] },
      calendar: { listCalendars: provider, listEvents: provider, createEvent: provider },
      email: {
        listAccounts: () => [{ slug: "personal", displayName: "Personal", emailAddress: "me@example.test", enabled: true, listening: true }],
        listEmails: provider, syncAccount: provider, fetchOriginal: provider,
      } as unknown as WorkflowServices["email"],
    };
    const engine = new WorkflowEngine({ services, recovery, store, approvals: gate });
    const studio = new WorkflowStudio(db, store, engine);
    const definition = starter
      ? fromStarter(starter, studio.catalog().capabilities)
      : JSON.parse(readFileSync(new URL("../docs/workflows/" + name + ".json", import.meta.url), "utf8"));
    // The owner supplies private details and chooses the route in the visual editor.
    if (starter) {
      for (const step of definition.checklist) {
        if (step.action === "browser.open") step.account = "MEMBER-01";
        if (step.action === "browser.navigate") step.route = "reports";
        if (step.action === "whatsapp.resolve_contact") step.query = "Anna Rossi";
        if (step.action === "whatsapp.send") step.attachment = "reports/contract.pdf";
      }
    }
    const { id, revision } = studio.save({ definition });
    const { simulation, reviewId } = await studio.simulate(id, { revision, sampleData: starter?.sample });
    expect(simulation.valid, JSON.stringify(simulation)).toBe(true);
    expect(simulation.steps).toHaveLength(definition.checklist.length);
    if (name === "deliver-document" || name === "contact-delivery") expect(simulation.review.approvalSteps).toContain("deliver");
    const enabled = await studio.publish(id, { revision, reviewId });
    expect(enabled).toMatchObject({ enabled: true, mode: "live", handler: "workflow", revision: 1 });
    expect(approvals.listPendingActions()).toHaveLength(0);
    expect(provider).not.toHaveBeenCalled();

    // Install controlled providers only after publication. Exercise the actual definitions,
    // including references from later steps to attachment metadata and delivery receipts.
    const pdf = Buffer.from("%PDF-1.7\nSynthetic report\n%%EOF");
    const mail = {
      id: "email", accountSlug: "personal", uid: 3, mailbox: "INBOX", messageId: "<report@example.org>",
      fromAddr: "reports@example.org", toAddrs: "me@example.test", subject: "Signed invoice", snippet: "Report",
      textBody: "Check this document", sentAt: new Date().toISOString(), isRead: false, isFlagged: false,
    };
    const notify = vi.fn(async () => ({ sent: true as const, messageId: 7 }));
    const file = vi.fn(async () => ({ sent: true as const, messageId: 8 }));
    const deliveryFile = starter ? "contract.pdf" : "update.pdf";
    const deliver = vi.fn(async () => ({ sent: true, messageId: "receipt", fileName: deliveryFile }));
    approvals.registerHandler("send_whatsapp_message", deliver);
    services.whatsapp!.findChatsByQuery = () => [{ externalId: "390000000001@s.whatsapp.net", title: "Anna Rossi" }];
    services.telegram!.sendOwnerMessage = notify;
    services.telegram!.sendFile = file;
    services.email!.listEmails = () => [mail] as ReturnType<NonNullable<WorkflowServices["email"]>["listEmails"]>;
    services.fetchTriggeredMail = async () => ({
      ...mail, attachments: [{ filename: "report.pdf", contentType: "application/pdf", content: pdf }],
    });
    services.calendar!.listEvents = async () => [];
    services.aiProvider!.completeStructured = async <T>({ schemaName }: { schemaName: string }): Promise<T> => {
      if (schemaName === "workflow_ai_filter") return { matchedIndices: [0], reason: "Personal" } as T;
      if (schemaName === "workflow_ai_analyze") return { summary: "Reply", findings: ["Report"] } as T;
      return { text: "Report ready" } as T;
    };
    const delivery = name === "deliver-document" || name === "contact-delivery";
    if (delivery) {
      mkdirSync(join(root, "reports"), { mode: 0o700 });
      writeFileSync(join(root, "reports", deliveryFile), pdf, { mode: 0o600 });
    }
    const compare = name === "site-alert" || name === "website-change";
    for (const [index, page] of (compare ? ["first", "first", "second"] : ["first"]).entries()) {
      services.browserFactory = async ({ origin }) => ({
        origin, check: async () => "signed_in" as const, view: provider, input: provider,
        navigate: async (route: string) => ({ route }), extract: async () => page, close: async () => {},
        downloadDocument: async () => ({ filename: "report.pdf", bytes: pdf, mimeType: "application/pdf" }),
      });
      const run = store.admit(enabled.id, enabled.revision, "manual:visit-" + index);
      async function execute() {
        const claim = store.claim(store.due(1)[0], 60_000)!;
        const outcome = await engine.execute({
          ...claim, signal: new AbortController().signal,
          guard: () => { if (!store.owns(claim)) throw new Error("Claim lost"); },
          checkpoint: step => store.checkpoint(claim, step),
        });
        store.finish(claim, outcome);
      }
      await execute();
      if (delivery) {
        expect(store.run(run.id).status).toBe("waiting_for_approval");
        expect(deliver).not.toHaveBeenCalled();
        const [action] = approvals.listPendingActions();
        expect(approvals.getWhatsAppAttachment(action.id)?.content).toEqual(pdf);
        expect((await gate.approve(action.id, actionVersion(action))).executed).toBe(true);
        if (store.run(run.id).status === "queued") await execute();
        expect(deliver).toHaveBeenCalledOnce();
      }
      expect(store.run(run.id).status, JSON.stringify(recovery.listSteps(run.id))).toBe("succeeded");
      if (compare) expect(recovery.getStep(run.id, "notify")?.status).toBe(index === 2 ? "succeeded" : "skipped");
    }
    if (name === "attachment-archive") expect(readFileSync(join(root, starter ? "archive/email" : "reports/signed", "report.pdf"))).toEqual(pdf);
    if (name === "portal-document") expect(file).toHaveBeenCalledWith(expect.objectContaining({ bytes: pdf }));
    if (name === "retrieve-document") expect(readFileSync(join(root, "reports", "report.pdf"))).toEqual(pdf);
    if (name === "contact-delivery") expect(notify).toHaveBeenCalledWith("contract.pdf was sent to Anna Rossi.", expect.anything());
    const includesMessage = definition.checklist.some((step: { action: string }) =>
      step.action === "telegram.send" || step.action === "message.send");
    expect(notify).toHaveBeenCalledTimes(includesMessage ? 1 : 0);
    expect(provider).not.toHaveBeenCalled();
  } finally {
    gate.dispose();
    db.close();
    rmSync(root, { force: true, recursive: true });
  }
});
