import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tickCalendar } from "../src/automations/calendar.js";
import { AutomationMail } from "../src/automations/mail.js";
import { MAX_DOCUMENT_BYTES, sha256 } from "../src/automations/shared/files.js";
import { AutomationStore } from "../src/automations/store.js";
import {
  WorkflowEngine, WorkflowRecoveryStore, buildWorkflowCapabilities, toAutomationDefinition,
  workflowDefinitionSchema, type WorkflowActionContext, type WorkflowServices,
} from "../src/automations/workflow/index.js";
import type { StructuredCompletionParams } from "../src/providers/ai-provider.js";
import { emailFixture, ME } from "./email-fixture.js";

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const weekly = "Read email received in the last seven days and include my replies in each thread.";
const pdf = (filename: string, text: string) => ({
  filename, contentType: "application/pdf", content: Buffer.from("%PDF-1.7 " + text),
});

describe("Workflow email and private files", () => {
  let t: ReturnType<typeof emailFixture>;
  let store: AutomationStore;
  let mail: AutomationMail;
  let engine: WorkflowEngine;
  let services: WorkflowServices;
  let temp: string;
  let root: string;

  beforeEach(() => {
    vi.setSystemTime(new Date("2026-03-06T17:00:00.000Z")); // Friday, 18:00 in Rome
    t = emailFixture();
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "toro-workflow-mail-"));
    root = path.join(temp, "workspace");
    store = new AutomationStore(t.database);
    mail = new AutomationMail(t.database, store, t.emails);
    services = { email: t.emails, filesRoot: root, fetchTriggeredMail: (ctx) => mail.fetchTriggerOriginal(ctx) };
    engine = new WorkflowEngine({ services, recovery: new WorkflowRecoveryStore(t.database.sqlite), store });
  });

  afterEach(() => {
    mail.stop();
    t.database.close();
    fs.rmSync(temp, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function context(trigger?: Record<string, unknown>): WorkflowActionContext {
    return {
      runId: "run", automationId: "automation", stepIndex: 0, preview: false,
      step: { id: "step", action: "email.read" },
      signal: new AbortController().signal, guard: () => {}, services,
      templateContext: { parameters: {}, outputs: {}, steps: {}, previous: {}, trigger },
      runtimeState: { browserSessions: new Map(), activeBrowserKey: null, cleanups: [] },
    };
  }

  function enable(definition: Record<string, unknown>, nextAt: string | null = null) {
    const def = workflowDefinitionSchema.parse({ mode: "live", policy: { onError: "fail", maxRetries: 0 }, ...definition });
    expect(engine.validate(def).issues).toEqual([]);
    const created = store.create(toAutomationDefinition(def), nextAt);
    return store.setState(created.id, created.revision, "resume");
  }

  async function runNext() {
    expect(store.due(10)).toHaveLength(1);
    const claim = store.claim(store.due(1)[0]!, 60_000)!;
    const outcome = await engine.execute({
      ...claim, signal: new AbortController().signal,
      guard() { expect(store.owns(claim)).toBe(true); },
      checkpoint(step) { store.checkpoint(claim, step); },
    });
    store.finish(claim, outcome);
    expect(outcome).toMatchObject({ status: "succeeded" });
    return claim.run;
  }

  async function syncHome() {
    await t.emails.syncAccount("home", { mailbox: "INBOX" });
    await t.emails.syncAccount("home", { mailbox: "Sent" });
  }

  it("runs the Friday checklist with an inclusive seven-day window and a genuine cached sent reply", async () => {
    t.inbox({ sentAt: ago(7.001), subject: "Expired" });
    const answered = t.inbox({ sentAt: ago(7), subject: "Garden plan" });
    t.outbox({
      sentAt: ago(5), isRead: true, subject: "Re: Garden plan", textBody: "I can make it on Tuesday.",
      headers: { inReplyTo: answered.messageId },
    });
    t.inbox({ sentAt: ago(2), subject: "Confirm the venue" });
    t.inbox({ sentAt: ago(1), subject: "Newsletter" });
    t.outbox({ sentAt: ago(0.5), subject: "Re: Confirm the venue", textBody: "Unrelated message" });
    await syncHome();
    const sent = vi.fn(async (_text: string) => ({ sent: true as const }));
    services.telegram = { isConfigured: () => true, sendOwnerMessage: sent };
    const prompts: string[] = [];
    services.aiProvider = {
      ...t.ai,
      async completeStructured<T>(request: StructuredCompletionParams): Promise<T> {
        expect(request.untrusted).toBe(true);
        prompts.push(request.userPrompt);
        const data = JSON.parse(/<<<UNTRUSTED_DATA_[a-f0-9]+>>>\n([\s\S]*?)\n<<<END_UNTRUSTED_DATA_/.exec(request.userPrompt)![1]!);
        if (request.schemaName === "workflow_ai_filter") {
          const selected = data.filter((entry: { item: { subject: string } }) => entry.item.subject !== "Newsletter");
          return { matchedIndices: selected.map((entry: { index: number }) => entry.index), reason: "Personal mail" } as T;
        }
        if (request.schemaName === "workflow_ai_analyze") {
          const pending = data.filter((item: { thread: { outgoing: boolean }[] }) => !item.thread.some((m) => m.outgoing));
          return { summary: "Needs a reply", findings: pending.map((item: { subject: string }) => item.subject) } as T;
        }
        return { text: "High priority: " + data.findings.join(", ") } as T;
      },
    };
    const auto = enable({
      name: "Weekly email summary", parameters: { mailbox: "home" },
      trigger: { kind: "cron", expression: "0 18 * * 5", timezone: "Europe/Rome" },
      checklist: [
        { id: "read", action: "email.read", account: "{{parameters.mailbox}}", instruction: weekly, output: "emails" },
        { id: "filter", action: "ai.filter", input: "{{emails}}", instruction: "Exclude newsletters.", output: "filtered" },
        { id: "find", action: "ai.analyze", input: "{{filtered}}", instruction: "Find unanswered email.", output: "pending" },
        { id: "summary", action: "ai.compose", input: "{{pending}}", instruction: "Group by priority.", output: "report" },
        { id: "notify", action: "message.send", channel: "telegram", recipient: "owner", text: "{{report}}" },
      ],
    }, ago(0));
    tickCalendar(store, new Date());
    tickCalendar(store, new Date());
    const run = await runNext();
    expect(store.history(auto.id)).toHaveLength(1);
    expect(engine.recovery.getSnapshot(auto.id, "read")?.output).toMatchObject([
      { subject: "Newsletter", thread: [] },
      { subject: "Confirm the venue", thread: [] },
      { subject: "Garden plan", thread: [{ outgoing: true, mailbox: "Sent", textBody: "I can make it on Tuesday." }] },
    ]);
    expect(engine.recovery.getStep(run.id, "read")?.previewJson).toContain(ago(7));
    expect(prompts[1]).toContain("I can make it on Tuesday.");
    expect(prompts.join(" ")).not.toMatch(/Expired|Unrelated message/);
    expect(sent).toHaveBeenCalledExactlyOnceWith("High priority: Confirm the venue", expect.anything());
  });

  it("scopes threads and searches to enabled accounts, including when two accounts share a Message-ID", async () => {
    const inbound = t.inbox({ sentAt: ago(4), textBody: "Confirm plans" });
    const first = t.outbox({ sentAt: ago(3), isRead: true, headers: { inReplyTo: inbound.messageId }, textBody: "First reply" });
    t.outbox({ sentAt: ago(2), isRead: true, headers: { inReplyTo: first.messageId }, textBody: "Latest reply" });
    await syncHome();
    t.emails.addAccount({
      slug: "work", emailAddress: "office@example.test", imapHost: "imap.example.test",
      smtpHost: "smtp.example.test", username: "office", password: "fixture",
    });
    vi.spyOn(t.transport, "fetchMessages")
      .mockResolvedValueOnce([{ ...first, fromAddr: "office@example.test", textBody: "Private work reply" }])
      .mockResolvedValueOnce([{ ...inbound, textBody: "Confirm work" }]);
    await t.emails.syncAccount("work", { mailbox: "Sent" });
    await t.emails.syncAccount("work", { mailbox: "INBOX" });
    const ctx = context({ kind: "mail", account: "home" });
    const read = engine.catalog.require("email.read");
    const scoped = await read.execute({ unreadOnly: true, includeReplies: true, threadLimit: 1, limit: 1 }, ctx);
    expect(scoped.output).toMatchObject([
      { accountSlug: "home", threadTruncated: true, thread: [{ outgoing: true, textBody: "Latest reply" }] },
    ]);
    expect((await engine.catalog.require("email.search").execute({ query: "Confirm" }, ctx)).output)
      .toMatchObject([{ accountSlug: "home", textBody: "Confirm plans" }]);
    const both = (await read.execute({ includeReplies: true }, context())).output as Array<{ accountSlug: string; thread: unknown[] }>;
    expect(both).toHaveLength(2);
    expect(both.find((m) => m.accountSlug === "home")!.thread).toMatchObject([{ textBody: "First reply" }, { textBody: "Latest reply" }]);
    expect(both.find((m) => m.accountSlug === "work")!.thread).toMatchObject([{ textBody: "Private work reply" }]);
    t.database.sqlite.exec("UPDATE email_accounts SET enabled = 0 WHERE slug = 'work'");
    await expect(read.execute({ account: "work" }, context())).rejects.toMatchObject({ code: "unknown_email_account" });
    await expect(read.execute({ account: undefined }, context())).rejects.toMatchObject({ code: "unknown_email_account" });
    expect(JSON.stringify((await read.execute({ instruction: weekly }, context())).output)).not.toContain("work");
    expect((await read.execute({ instruction: weekly, days: 1 }, ctx)).output).toEqual([]);
    expect(JSON.stringify((await read.execute({ instruction: weekly, includeReplies: false }, ctx)).output)).not.toContain("thread");
  });

  it("bounds cache scans, message bodies, thread size and total serialized results", async () => {
    const message = t.inbox({ sentAt: ago(1), textBody: "x".repeat(12_000) });
    await syncHome();
    const row = t.emails.listEmails({ limit: 1 })[0]!;
    const list = vi.spyOn(t.emails, "listEmails").mockImplementation(({ mailbox, limit } = {}) => {
      const base = Array.from({ length: limit! }, (_, n) => ({
        ...row, id: "row_" + n, messageId: "<row-" + n + ">", threadRefs: "<row-" + n + ">",
      }));
      return mailbox ? base : base.map((item) => ({
        ...item, mailbox: "Sent", fromAddr: ME, id: item.id + "_reply",
        messageId: item.messageId + "-reply", threadRefs: item.threadRefs + " <reply-" + item.id + ">",
      }));
    });
    const read = engine.catalog.require("email.read");
    const result = await read.execute({ account: "home", includeReplies: true, limit: 200 }, context());
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[1][0]).toMatchObject({ accountSlug: "home", limit: 200 });
    expect(result.preview).toMatchObject({ truncated: true });
    const rows = result.output as Array<{ textBody: string; thread: { textBody: string }[]; threadTruncated: boolean }>;
    expect(rows[0].textBody).toBe(message.textBody.slice(0, 4000));
    expect(rows[0].thread[0].textBody).toHaveLength(1000);
    expect(rows[0].threadTruncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(rows))).toBeLessThanOrEqual(256 * 1024);
    expect(read.inputSchema.safeParse({ threadLimit: 500 }).success).toBe(false);
    expect(read.inputSchema.safeParse({ since: "yesterday" }).success).toBe(false);
    expect(read.inputFields.map((f) => f.name)).toEqual(expect.arrayContaining(["days", "includeReplies", "threadLimit"]));
  });

  it("applies sender filters to addresses without trusting a forged display name", async () => {
    const input = [
      { fromAddr: '"reports@lab.test" <elsewhere@example.test>' },
      { fromAddr: "Reports <reports@lab.test>" },
    ];
    const result = await engine.catalog.require("email.filter").execute({ input, from: "@lab.test" }, context());
    expect(result.output).toEqual([input[1]]);
  });

  it("archives one filtered mail event with its original UIDVALIDITY and persists references only", async () => {
    t.boxes.INBOX.uidValidity = "874591";
    await t.listen();
    const auto = enable({
      name: "Archive signed reports",
      trigger: { kind: "mail", account: "home", filter: { and: [
        { field: "from", op: "is", value: "reports@lab.test" },
        { field: "subject", op: "contains", value: "signed" },
      ] } },
      parameters: { folder: "reports/2026" },
      checklist: [
        { id: "archive", action: "email.attachments", filenamePattern: ".pdf", contentType: "application/pdf",
          saveToFolder: "{{parameters.folder}}", output: "documents" },
        { id: "receipt", action: "files.save", folder: "logs", filename: "archive.txt", content: "{{documents[0].fileRef}}" },
      ],
    });
    mail.start();
    t.inbox({ fromAddr: "elsewhere@example.test", subject: "Signed" });
    t.inbox({ fromAddr: "reports@lab.test", subject: "Draft" });
    const incoming = t.inbox({ fromAddr: "Lab <reports@lab.test>", subject: "Signed report" });
    const attachment = pdf("report.PDF", "private signed contents");
    const fetch = vi.fn(async () => ({
      ...incoming, attachments: [
        attachment, pdf("malicious.pdf.exe", "wrong extension"),
        { ...pdf("other.pdf", "wrong MIME"), contentType: "application/pdf-fake" },
      ],
    }));
    t.transport.fetchOriginal = fetch;
    await t.emails.collectNewMail("home");
    await t.emails.collectNewMail("home");
    const run = await runNext();
    expect(store.history(auto.id)).toHaveLength(1);
    expect(store.admit(auto.id, auto.revision, run.eventKey).id).toBe(run.id);
    expect(store.due(10)).toEqual([]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ slug: "home" }),
      { mailbox: "INBOX", uidValidity: "874591", uid: incoming.uid, messageId: incoming.messageId },
      expect.any(AbortSignal),
    );
    const archived = path.join(root, "reports", "2026", "report.PDF");
    expect(fs.readdirSync(path.dirname(archived))).toEqual(["report.PDF"]);
    expect(fs.readFileSync(archived)).toEqual(attachment.content);
    expect(fs.statSync(archived).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(root, "logs", "archive.txt"), "utf8")).toBe("reports/2026/report.PDF");
    const snapshot = engine.recovery.getSnapshot(auto.id, "archive");
    expect(snapshot?.output).toEqual([{
      filename: "report.PDF", fileRef: "reports/2026/report.PDF", contentType: "application/pdf",
      sizeBytes: attachment.content.length, sha256: sha256(attachment.content),
    }]);
    const persisted = JSON.stringify([engine.recovery.listSteps(run.id), snapshot]);
    expect(persisted).not.toContain(attachment.content.toString("base64"));
    expect(persisted).not.toMatch(/contentBase64|private signed contents/);
  });

  it("replays an interrupted archive without replacing a same-name document or its .part neighbor", async () => {
    const folder = "reports";
    const dir = path.join(root, folder);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, "scan.pdf.part"), "keep", { mode: 0o600 });
    const first = pdf("scan.pdf", "one");
    const second = pdf("../../private\\scan.pdf", "two");
    const ctx = context({ account: "home", attachments: [first, second, first] });
    const archive = engine.catalog.require("email.attachments");
    const args = { saveToFolder: folder };
    const stop = vi.fn().mockImplementationOnce(() => {}).mockImplementation(() => { throw new Error("lease lost"); });
    await expect(archive.execute(args, { ...ctx, guard: stop })).rejects.toThrow("lease lost");
    expect(fs.readFileSync(path.join(dir, "scan.pdf"))).toEqual(first.content);
    const inode = fs.statSync(path.join(dir, "scan.pdf")).ino;
    const resumed = await archive.execute(args, ctx);
    expect(await archive.execute(args, ctx)).toEqual(resumed);
    const suffix = "scan-" + sha256(second.content).slice(0, 16) + ".pdf";
    expect(fs.readdirSync(dir).sort()).toEqual(["scan.pdf.part", "scan.pdf", suffix].sort());
    expect(fs.statSync(path.join(dir, "scan.pdf")).ino).toBe(inode);
    expect(fs.readFileSync(path.join(dir, suffix))).toEqual(second.content);
    expect(fs.readFileSync(path.join(dir, "scan.pdf.part"), "utf8")).toBe("keep");
    expect(resumed.output).toMatchObject([
      { fileRef: "reports/scan.pdf" }, { fileRef: "reports/" + suffix }, { fileRef: "reports/scan.pdf" },
    ]);
    const save = engine.catalog.require("files.save");
    const target = { folder, filename: "scan.pdf" };
    expect((await save.execute({ ...target, content: first.content }, ctx)).output).toMatchObject({ deduplicated: true });
    await expect(save.execute({ ...target, content: "conflict" }, ctx)).rejects.toMatchObject({ code: "file_exists" });
    expect(fs.readFileSync(path.join(dir, "scan.pdf"))).toEqual(first.content);
  });

  it("never fetches a made-up or cached IMAP reference, or falls back to another trigger's bytes", async () => {
    const incoming = t.inbox();
    const unrelated = t.inbox();
    await syncHome();
    const rows = t.emails.listEmails();
    const cached = rows.find((m) => m.uid === incoming.uid)!;
    const other = rows.find((m) => m.uid === unrelated.uid)!;
    const fetch = vi.spyOn(t.emails, "fetchOriginal");
    const archive = engine.catalog.require("email.attachments");
    const unverified = { code: "unverified_mail_reference" };
    await expect(archive.execute({ emailId: cached.id }, context())).rejects.toMatchObject(unverified);
    await expect(archive.execute({ email: { ...cached, uidValidity: "999" } }, context())).rejects.toMatchObject(unverified);
    const trigger = { account: "home", ...incoming, attachments: [pdf("test.pdf", "private")] };
    const ctx = context(trigger);
    await expect(archive.execute({ emailId: other.id }, ctx)).rejects.toMatchObject(unverified);
    await expect(archive.execute({ account: "other" }, ctx)).rejects.toMatchObject({ code: "email_account_mismatch" });
    const onlyMeta = await archive.execute({ emailId: cached.id }, ctx);
    expect(onlyMeta.output).toMatchObject([{ filename: "test.pdf" }]);
    expect(JSON.stringify(onlyMeta.output)).not.toContain("contentBase64");
    const inline = await archive.execute({ includeContent: true }, ctx);
    expect(inline.output).toMatchObject([{ contentBase64: trigger.attachments[0].content.toString("base64") }]);
    expect(fetch).not.toHaveBeenCalled();
    expect(fs.existsSync(root)).toBe(false);
  });

  it("validates the whole batch and requires a files capability before archiving", async () => {
    const archive = engine.catalog.require("email.attachments");
    const args = { saveToFolder: "reports" };
    const first = pdf("one.pdf", "first");
    for (const invalid of [{ contentBase64: "%not-base64" }, { content: { path: "/etc/passwd" } }, { content: Buffer.alloc(MAX_DOCUMENT_BYTES + 1) }]) {
      await expect(archive.execute({ ...args, email: { attachments: [first, invalid] } }, context())).rejects.toThrow();
      expect(fs.existsSync(root)).toBe(false);
    }
    const withoutFiles = { email: t.emails };
    const validation = engine.catalog.validateStep(
      { id: "save", action: archive.id, ...args }, buildWorkflowCapabilities(withoutFiles),
    );
    expect(validation.missingIntegrations).toEqual(["files"]);
    expect(archive.permissions).toContain("write_files");
    expect(archive.previewBehavior).toBe("side_effect_preview");
    await expect(archive.execute(args, { ...context(), services: withoutFiles })).rejects.toMatchObject({ code: "missing_integration" });
    expect(archive.inputSchema.safeParse({ ...args, includeContent: true }).success).toBe(false);
  });

  it("simulates with samples and no mailbox, cache, real attachment bytes, or workspace writes", async () => {
    const queries = [vi.spyOn(t.emails, "listEmails"), vi.spyOn(t.emails, "searchEmails"), vi.spyOn(t.emails, "syncAccount"),
      vi.spyOn(t.emails, "fetchOriginal"), vi.spyOn(t.emails, "readEmail"), vi.spyOn(services, "fetchTriggeredMail")];
    const def = workflowDefinitionSchema.parse({
      name: "Sample archive", trigger: { kind: "mail", account: "home" },
      checklist: [
        { id: "read", action: "email.read", sync: true, instruction: weekly },
        { id: "search", action: "email.search", query: "report" },
        { id: "archive", action: "email.attachments", saveToFolder: "reports", output: "docs" },
        { id: "move", action: "files.rename", fileRef: "{{docs[0].fileRef}}", newName: "result.pdf" },
      ],
    });
    const result = await engine.simulate(def, { sampleTrigger: { attachments: [pdf("sample.pdf", "sample data")] } });
    expect(result.valid, JSON.stringify(result.steps)).toBe(true);
    expect(result.review.expectedFiles).toEqual(expect.arrayContaining(["reports/sample.pdf", "reports/result.pdf"]));
    expect(result.review.accounts).toEqual(["home"]);
    expect(result.steps[2]!.output).toEqual([{ filename: "sample.pdf", contentType: "application/pdf", fileRef: "reports/sample.pdf", simulated: true }]);
    const preview = { ...context({ account: "home", attachments: [pdf("test.pdf", "preview")] }), preview: true };
    await engine.catalog.require("email.attachments").execute({ saveToFolder: "reports" }, preview);
    await engine.catalog.require("files.save").execute({ filename: "test.txt", content: "preview" }, preview);
    expect(fs.existsSync(root)).toBe(false);
    for (const query of queries) expect(query).not.toHaveBeenCalled();
  });

  it("rejects unsafe archive folders and file paths both live and during simulation", async () => {
    const ctx = context({ account: "home", attachments: [] });
    for (const [action, input] of [
      ["email.attachments", { saveToFolder: "../escape" }],
      ["email.attachments", { saveToFolder: "C:\\external" }],
      ["files.save", { filename: "folder/note.txt" }],
      ["files.read", { fileRef: "/tmp/private" }],
      ["files.rename", { fileRef: "report.txt", newName: "../outside" }],
      ["files.organize", { files: [{ filename: "a/b" }], targetFolder: "archive" }],
    ] as const) {
      const def = engine.catalog.require(action);
      expect(engine.catalog.validateStep({ id: "check", action, ...input }).valid).toBe(false);
      await expect(def.simulate(input, ctx)).rejects.toThrow();
      await expect(def.execute(input, ctx)).rejects.toThrow();
    }
    expect(fs.existsSync(root)).toBe(false);
  });

  it("does not turn an explicitly empty attachment list into a request to move an entire folder", async () => {
    const ctx = context();
    const save = engine.catalog.require("files.save");
    const doc = { folder: "incoming", filename: "keep.txt", content: "unchanged" };
    await save.execute(doc, ctx);
    const organize = engine.catalog.require("files.organize");
    const args = { sourceFolder: "incoming", files: [], targetFolder: "processed" };
    expect((await organize.execute(args, ctx)).output).toEqual({ moved: [], count: 0 });
    expect(fs.readFileSync(path.join(root, "incoming", doc.filename), "utf8")).toBe(doc.content);
    expect(fs.existsSync(path.join(root, "processed"))).toBe(false);
  });

  it("refuses intermediate, dangling and leaf symlinks before opening or moving files", async () => {
    fs.mkdirSync(root, { mode: 0o700 });
    const outside = path.join(temp, "outside");
    fs.mkdirSync(outside, { mode: 0o700 });
    const original = path.join(outside, "report.pdf");
    fs.writeFileSync(original, "keep", { mode: 0o600 });
    fs.symlinkSync(outside, path.join(root, "linked"));
    fs.symlinkSync(path.join(outside, "missing"), path.join(root, "dangling"));
    fs.symlinkSync(original, path.join(root, "leaf.pdf"));
    const ctx = context({ account: "home", attachments: [pdf("report.pdf", "new")] });
    const unsafe = { code: "unsafe_file_path" };
    for (const folder of ["linked/reports", "dangling/reports"]) {
      await expect(engine.catalog.require("email.attachments").execute({ saveToFolder: folder }, ctx)).rejects.toMatchObject(unsafe);
    }
    await expect(engine.catalog.require("files.organize").execute({ sourceFolder: "linked", targetFolder: "out" }, ctx))
      .rejects.toMatchObject(unsafe);
    await expect(engine.catalog.require("files.read").execute({ fileRef: "leaf.pdf" }, ctx)).rejects.toMatchObject(unsafe);
    expect(fs.readdirSync(outside)).toEqual(["report.pdf"]);
    expect(fs.readFileSync(original, "utf8")).toBe("keep");
  });

  it("skips internal workspace scratch files during files.organize and refuses overwriting on non-overwrite rename", async () => {
    const ctx = context();
    const save = engine.catalog.require("files.save");
    await save.execute({ folder: "inbox", filename: "keep.txt", content: "ok" }, ctx);
    await save.execute({ folder: "archive", filename: "taken.txt", content: "original" }, ctx);
    fs.writeFileSync(path.join(root, "inbox", ".toro-in-flight"), "tmp", { mode: 0o600 });
    fs.writeFileSync(path.join(root, "inbox", "partial.pdf.part"), "tmp", { mode: 0o600 });

    const org = await engine.catalog.require("files.organize").execute({
      sourceFolder: "inbox", targetFolder: "done",
    }, ctx);
    expect(org.output).toEqual({ moved: [{ fromRef: "inbox/keep.txt", toRef: "done/keep.txt" }], count: 1 });
    expect(fs.existsSync(path.join(root, "inbox", ".toro-in-flight"))).toBe(true);
    expect(fs.existsSync(path.join(root, "inbox", "partial.pdf.part"))).toBe(true);

    await expect(engine.catalog.require("files.rename").execute({
      fileRef: "done/keep.txt", targetFolder: "archive", newName: "taken.txt", overwrite: false,
    }, ctx)).rejects.toMatchObject({ code: "file_exists" });
    expect(fs.readFileSync(path.join(root, "archive", "taken.txt"), "utf8")).toBe("original");
    expect(fs.readFileSync(path.join(root, "done", "keep.txt"), "utf8")).toBe("ok");
  });

  it("rejects malformed or oversized inline base64 attachments and ignores digit-less contact phones", async () => {
    const ctx = context();
    const waSend = engine.catalog.require("whatsapp.send");
    await expect(waSend.prepareApproval!({
      jid: "393330001111@s.whatsapp.net",
      text: "Check",
      attachment: { filename: "bad.pdf", contentBase64: "%%%not-base64%%%" },
    }, ctx)).rejects.toMatchObject({ code: "invalid_base64" });

    const oversized = "A".repeat(4 * Math.ceil((10 * 1024 * 1024 + 3) / 3));
    await expect(waSend.prepareApproval!({
      jid: "393330001111@s.whatsapp.net",
      text: "Check",
      attachment: { filename: "huge.pdf", contentBase64: oversized },
    }, ctx)).rejects.toMatchObject({ code: "file_too_large" });

    const resolveContact = engine.catalog.require("whatsapp.resolve_contact");
    const contactCtx = {
      ...ctx,
      services: {
        ...ctx.services,
        contacts: {
          search: async () => [
            { uid: "c1", fullName: "No Digits", phones: [{ value: "ext." }], emails: [] },
            { uid: "c2", fullName: "Real Person", phones: [{ value: "+39 333 123 4567" }], emails: [] },
          ],
        },
      },
    } as typeof ctx;
    const resolved = await resolveContact.execute({ query: "Person" }, contactCtx);
    expect(resolved.output).toEqual({
      jid: "393331234567@s.whatsapp.net", name: "Real Person", source: "contacts",
    });
  });
});
