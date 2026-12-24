import { existsSync } from "node:fs";
import type { Locator } from "playwright";
import { z } from "zod";
import { BrowserError } from "../../browser/errors.js";
import type { SiteAutomation, SiteSession } from "../../browser/session.js";
import { MAX_DOCUMENT_BYTES, readVerifiedDocument, sha256, writeAtomicPrivateFile } from "../../shared/files.js";
import { classifySiteUrl } from "../../shared/sites.js";
import { approvedRoute, browserInputs, executionPlan, filename } from "../browser-inputs.js";
import { assertSignedIn, needsClarification, withBrowser, type BrowserStep } from "../browser-runtime.js";
import { WorkflowStepError, type ActionDefinition, type WorkflowActionContext, type WorkflowBrowserHandle } from "../types.js";
import { runFencedAiCompletion } from "./ai.js";
import { safeResolveInFilesRoot } from "./files.js";

export { validateBrowserWorkflow } from "../browser-inputs.js";

function scriptable(session: WorkflowBrowserHandle): session is SiteSession {
  return typeof (session as Partial<SiteSession>).automate === "function";
}

async function unique(locator: Locator): Promise<Locator> {
  const count = await locator.count();
  if (count > 1) throw needsClarification("ambiguous_control", "Several controls match. Which one should the workflow use?");
  if (!count || !(await locator.isVisible()) || !(await locator.isEnabled())) throw new BrowserError("layout_changed");
  return locator;
}

/** Never inspect a sign-in screen or send an action to an unapproved page. */
async function onPage<T>(
  { site, session }: BrowserStep,
  ctx: WorkflowActionContext,
  work: (page: SiteAutomation) => Promise<T>,
): Promise<T> {
  if (!scriptable(session)) throw new BrowserError("unsupported_provider");
  return session.automate(ctx.signal, async (auto) => {
    const verify = async () => {
      await assertSignedIn(auto);
      const current = classifySiteUrl(new URL(auto.page.url()), site);
      if (auto.origin !== site.origin || !current || !("route" in current)) throw new BrowserError("navigation_blocked");
      auto.assertHealthy();
      ctx.guard();
    };
    await verify();
    const result = await work(auto);
    await verify();
    return result;
  });
}

const common = {
  category: "browser",
  requiredIntegrations: ["browser"],
  permissions: ["use_browser"],
  previewBehavior: "simulated",
  retryable: false,
} satisfies Partial<ActionDefinition>;

export const browserOpenAction: ActionDefinition = {
  ...common, id: "browser.open", label: "Open approved site",
  description: "Open the approved site in an isolated profile. Pause for owner sign-in or MFA when required.",
  inputSchema: browserInputs["browser.open"],
  inputFields: [
    { name: "siteId", type: "string", required: true, description: "Registered site ID", example: "records" },
    { name: "account", type: "string", required: true, description: "Approved account identifier" },
  ],
  outputDescription: "Verified account and site session",
  retryable: true, defaultMaxRetries: 1,
  async execute(raw, ctx) {
    const input = browserInputs["browser.open"].parse(raw);
    return withBrowser(ctx, executionPlan(ctx, "browser.open", input), async ({ site, account }) => ({
      output: { siteId: site.siteId, account, origin: site.origin, status: "signed_in" },
      preview: { action: "browser.open", siteId: site.siteId, origin: site.origin, status: "signed_in" },
    }));
  },
  async simulate(raw, ctx) {
    const { siteId, account } = browserInputs["browser.open"].parse(raw);
    const site = ctx.services.sites?.get(siteId);
    if (!site || (site.accounts && !site.accounts.includes(account))) {
      throw new WorkflowStepError("unknown_site", "The site and account must be approved before activation.");
    }
    return {
      output: { siteId, account, origin: site.origin, status: "simulated", simulated: true },
      preview: { action: "browser.open", siteId, origin: site.origin, simulated: true },
      dependsOnLiveData: true, reviewHints: { sites: [siteId], accounts: [account] },
    };
  },
};

export const browserNavigateAction: ActionDefinition = {
  ...common, id: "browser.navigate", label: "Navigate site route",
  description: "Open a named read-only route and verify its destination.",
  inputSchema: browserInputs["browser.navigate"],
  inputFields: [
    { name: "route", type: "string", required: true, description: "Named route registered on this site" },
    { name: "query", type: "object", description: "Parameters approved for this route" },
  ],
  outputDescription: "Verified route and site origin", retryable: true,
  async execute(raw, ctx) {
    const input = browserInputs["browser.navigate"].parse(raw);
    return withBrowser(ctx, executionPlan(ctx, "browser.navigate", input), async ({ site, session }) => {
      const { route, query } = input;
      const expected = approvedRoute(site, route, query);
      ctx.guard();
      if (scriptable(session)) {
        await session.automate(ctx.signal, async (auto) => {
          ctx.guard();
          await auto.goto(route, query);
          auto.assertHealthy();
          await assertSignedIn(auto);
          if (auto.page.url() !== expected.href) throw new BrowserError("navigation_blocked");
        });
      } else if (site.testOnly && session.navigate) {
        const result = await session.navigate(route, query);
        if (result.route !== route || (result.url && result.url !== expected.href)) throw new BrowserError("navigation_blocked");
      } else throw new BrowserError("unsupported_provider");
      return { output: { route, origin: site.origin }, preview: { action: "browser.navigate", route } };
    });
  },
  async simulate(raw) {
    const { route } = browserInputs["browser.navigate"].parse(raw);
    return {
      output: { route, simulated: true }, preview: { action: "browser.navigate", route, simulated: true },
      dependsOnLiveData: true,
    };
  },
};

export const browserClickAction: ActionDefinition = {
  ...common, id: "browser.click", label: "Follow approved link",
  description: "Follow one exact, visible link to an approved route. Submissions are disabled.",
  inputSchema: browserInputs["browser.click"],
  inputFields: [
    { name: "target", type: "string", description: "Exact accessible link name" },
    { name: "expectedRoute", type: "string", description: "Expected destination route, required on configured sites" },
  ],
  outputDescription: "Confirmed navigation and target",
  async execute(raw, ctx) {
    const input = browserInputs["browser.click"].parse(raw);
    const target = input.target ?? input.name!;
    return withBrowser(ctx, executionPlan(ctx, "browser.click", input), async (step) => {
      const { site, session } = step;
      let route = input.expectedRoute;
      if (scriptable(session)) {
        route = await onPage(step, ctx, async (auto) => {
          const locator = await unique(auto.page.getByRole(input.role ?? "link", { name: target, exact: true }));
          const href = await locator.evaluate((element) => {
            const node = element as unknown as { tagName: string; href: string; hasAttribute(s: string): boolean };
            return node.tagName === "A" && !node.hasAttribute("download") && !node.hasAttribute("target") ? node.href : null;
          }, undefined, { timeout: 5000 });
          const destination = href && URL.canParse(href) ? classifySiteUrl(new URL(href), site) : null;
          if (!destination || !("route" in destination) || (route && destination.route !== route) ||
              href !== approvedRoute(site, destination.route).href || href === auto.page.url()) {
            throw new BrowserError("navigation_blocked");
          }
          ctx.guard();
          await auto.act(() => locator.click({ timeout: 5000 }));
          await assertSignedIn(auto);
          if (auto.page.url() !== href) throw new BrowserError("layout_changed");
          return destination.route;
        });
      } else if (site.testOnly && session.click) {
        if (!(await session.click({ role: input.role, name: input.name, text: input.target })).clicked) {
          throw new BrowserError("layout_changed");
        }
      } else throw new BrowserError("unsupported_provider");
      return { output: { clicked: true, target, route }, preview: { action: "browser.click", target, route } };
    });
  },
  async simulate(raw) {
    const input = browserInputs["browser.click"].parse(raw);
    const target = input.target ?? input.name;
    return {
      output: { clicked: false, target, route: input.expectedRoute, simulated: true },
      preview: { action: "browser.click", target, route: input.expectedRoute, simulated: true }, dependsOnLiveData: true,
    };
  },
};

export const browserFillAction: ActionDefinition = {
  ...common, id: "browser.fill", label: "Fill an approved filter",
  description: "Fill a registered text or search filter and verify its value without submitting.",
  inputSchema: browserInputs["browser.fill"],
  inputFields: [
    { name: "label", type: "string", description: "Exact accessible filter label" },
    { name: "value", type: "string", required: true, description: "Fixed non-sensitive filter text" },
  ],
  outputDescription: "Verified filter label",
  async execute(raw, ctx) {
    const input = browserInputs["browser.fill"].parse(raw);
    const target = input.label ?? input.target!;
    return withBrowser(ctx, executionPlan(ctx, "browser.fill", input), async (step) => {
      const { session, site } = step;
      if (scriptable(session)) {
        await onPage(step, ctx, async (auto) => {
          const field = await unique(auto.page.getByLabel(target, { exact: true }));
          const name = await field.evaluate((element) => {
            const node = element as unknown as { tagName: string; name: string; type: string; autocomplete: string };
            return node.tagName === "INPUT" && ["text", "search"].includes(node.type) &&
              ["", "off"].includes(node.autocomplete) ? node.name : null;
          }, undefined, { timeout: 5000 });
          if (!name || !site.filters?.includes(name)) throw new BrowserError("input_rejected");
          const before = auto.page.url();
          ctx.guard();
          await auto.act(() => field.fill(input.value, { timeout: 5000 }));
          if (await field.inputValue({ timeout: 5000 }) !== input.value || auto.page.url() !== before) {
            throw new BrowserError("input_rejected");
          }
        });
      } else if (site.testOnly && session.fill) {
        if (!(await session.fill({ label: input.label, name: input.target }, input.value)).filled) throw new BrowserError("input_rejected");
      } else throw new BrowserError("unsupported_provider");
      return { output: { filled: true, target }, preview: { action: "browser.fill", target } };
    });
  },
  async simulate(raw) {
    const input = browserInputs["browser.fill"].parse(raw);
    const target = input.label ?? input.target;
    return {
      output: { filled: false, target, simulated: true },
      preview: { action: "browser.fill", target, simulated: true }, dependsOnLiveData: true,
    };
  },
};

export const browserDownloadAction: ActionDefinition = {
  ...common, id: "browser.download", label: "Retrieve verified PDF",
  description: "Retrieve one document by its number and period or the unique latest period. Verify its identity before saving.",
  inputSchema: browserInputs["browser.download"],
  inputFields: [
    { name: "objective", type: "string", description: "Stable name for this retrieval procedure", defaultValue: "download_document" },
    { name: "selection", type: "enum", enumValues: ["latest", "requested"], defaultValue: "latest", description: "Select one latest or requested item" },
    { name: "number", type: "string", description: "Document number for requested selection" },
    { name: "period", type: "string", description: "YYYY-MM period for requested selection" },
    { name: "target", type: "string", description: "Optional exact download control name" },
    { name: "filename", type: "string", description: "Optional private PDF filename" },
    { name: "saveToFolder", type: "string", description: "Private workspace folder", defaultValue: "downloads" },
    { name: "timeoutMs", type: "number", description: "Maximum wait for a download request in milliseconds" },
  ],
  permissions: ["use_browser", "write_files"], requiredIntegrations: ["browser", "files"],
  outputDescription: "Private file reference, filename, size, SHA-256 and MIME type",
  async execute(raw, ctx) {
    const input = browserInputs["browser.download"].parse(raw);
    const root = ctx.services.filesRoot;
    if (!root) throw new WorkflowStepError("missing_integration", "Private file storage is unavailable.");
    return withBrowser(ctx, executionPlan(ctx, "browser.download", input), async ({ site, session, runtime }) => {
      let bytes: Buffer;
      let suggested: string | undefined;
      const usage = () => runtime?.pilot.budget.usage(ctx.runId)?.navigationCalls ?? 0;
      const before = usage();
      if (runtime?.learning && ctx.execution && scriptable(session)) {
        const answer = ctx.ownerAnswer;
        const choice = typeof answer === "string" && answer !== "retry" ? answer : undefined;
        bytes = await runtime.pilot.runLearnedDownload(ctx.execution, session, choice);
      } else if (!runtime && site.testOnly && session.downloadDocument) {
        const file = await session.downloadDocument({ target: input.target, timeoutMs: input.timeoutMs });
        if (file.mimeType && file.mimeType !== "application/pdf") throw new BrowserError("download_rejected");
        bytes = file.bytes;
        suggested = file.filename;
      } else throw new BrowserError("unsupported_provider");
      if (bytes.length > MAX_DOCUMENT_BYTES || bytes.subarray(0, 5).toString() !== "%PDF-") {
        throw new BrowserError("download_rejected");
      }
      await assertSignedIn(session);
      ctx.guard();
      const digest = sha256(bytes);
      const name = filename.parse(input.filename ?? suggested ?? ("document-" + digest.slice(0, 20) + ".pdf"));
      const file = safeResolveInFilesRoot(root, { folder: input.saveToFolder ?? "downloads", filename: name });
      if (existsSync(file.fullPath)) {
        if (!readVerifiedDocument(file.directory, file.fullPath, digest)) {
          throw new WorkflowStepError("file_exists", "A different file already uses this name. Choose a new filename.");
        }
      } else {
        writeAtomicPrivateFile(file.directory, file.fullPath, bytes);
      }
      const result = { filename: name, fileRef: file.relativeRef, sizeBytes: bytes.length, sha256: digest, mimeType: "application/pdf" };
      return {
        output: result, outputRef: file.relativeRef, preview: { action: "browser.download", ...result },
        aiUsed: usage() > before, ...(usage() > before && { aiModel: "local" }),
      };
    });
  },
  async simulate(raw, ctx) {
    const input = browserInputs["browser.download"].parse(raw);
    const name = input.filename ?? "document-sample.pdf";
    const fileRef = (input.saveToFolder ?? "downloads") + "/" + name;
    return {
      output: ctx.sampleData?.[ctx.step.id] ?? { filename: name, fileRef, mimeType: "application/pdf", sizeBytes: 0, sha256: "", simulated: true },
      preview: { action: "browser.download", objective: input.objective, selection: input.selection, fileRef, simulated: true },
      dependsOnLiveData: true, reviewHints: { expectedFiles: [fileRef] },
    };
  },
};

const aiExtraction = z.object({ extractedJson: z.string().min(2).max(64_000) }).strict();

function extractFields(response: unknown, fields?: string[]): Record<string, unknown> {
  try {
    const { extractedJson } = aiExtraction.parse(response);
    const parsed: unknown = JSON.parse(extractedJson, (key, value: unknown) => {
      if (["__proto__", "prototype", "constructor"].includes(key) ||
          (typeof value === "number" && !Number.isFinite(value))) throw new Error();
      return value;
    });
    const result = z.record(z.unknown()).parse(parsed);
    if (fields && (Object.keys(result).length !== fields.length ||
        fields.some((key) => !Object.hasOwn(result, key) || result[key] == null))) throw new Error();
    return result;
  } catch {
    throw needsClarification("unverified_extraction", "The page data could not be verified. Check the requested fields before retrying.");
  }
}

export const browserExtractAction: ActionDefinition = {
  ...common, id: "browser.extract", label: "Extract page data",
  description: "Read a single visible main region or table from a verified page.",
  inputSchema: browserInputs["browser.extract"],
  inputFields: [
    { name: "fields", type: "array", description: "Named fields to extract with the instruction" },
    { name: "instruction", type: "string", description: "Optional AI instruction for the isolated page content" },
    { name: "format", type: "enum", enumValues: ["text", "json", "table"], defaultValue: "text", description: "Format to read" },
  ],
  outputDescription: "Visible text, JSON, or table rows", previewBehavior: "read_only", retryable: true,
  resolveRequiredIntegrations: (args) => args.instruction ? ["ai"] : [],
  async execute(raw, ctx) {
    const input = browserInputs["browser.extract"].parse(raw);
    return withBrowser(ctx, executionPlan(ctx, "browser.extract", input), async (step) => {
      const { site, session, runtime } = step;
      let data: unknown;
      if (scriptable(session)) {
        data = await onPage(step, ctx, async ({ page }) => {
          const main = await unique(page.getByRole("main"));
          if (await main.locator("input[type=password], [autocomplete=one-time-code], [autocomplete^=cc-]").count()) {
            throw new BrowserError("input_rejected");
          }
          const region = input.format === "table" ? await unique(main.getByRole("table")) : main;
          const text = await region.innerText({ timeout: 5000 });
          if (!text.trim() || text.length > 64_000) throw new BrowserError("layout_changed");
          if (input.format === "table") return text.trim().split("\n").map((row) => row.split("\t"));
          if (input.format === "json" && !input.instruction) return JSON.parse(text);
          return text;
        });
      } else if (site.testOnly && session.extract) {
        data = await session.extract({ fields: input.fields, format: input.format });
      } else throw new BrowserError("unsupported_provider");
      if (!input.instruction) return { output: data, preview: { action: "browser.extract", format: input.format } };
      const ai = ctx.services.aiProvider;
      if (!ai) throw new WorkflowStepError("missing_integration", "AI extraction is unavailable.");
      const work = () => runFencedAiCompletion<unknown>(ai, {
        task: "browser.extract",
        instruction: input.instruction + "\nEncode one JSON object as a string in extractedJson." +
          (input.fields ? "\nUse exactly these keys. Set missing values to null. " + JSON.stringify(input.fields) : ""),
        untrustedData: data, schemaName: "workflow_browser_extract", signal: ctx.signal,
        jsonSchema: {
          type: "object", properties: { extractedJson: { type: "string" } }, required: ["extractedJson"], additionalProperties: false,
        },
      });
      const result = runtime ? await runtime.pilot.charge(ctx.runId, "discovery", "model", work) : await work();
      const output = extractFields(result.data, input.fields);
      return { output, preview: { action: "browser.extract", aiAssisted: true }, aiUsed: true, aiModel: result.aiModel };
    });
  },
  async simulate(raw, ctx) {
    const input = browserInputs["browser.extract"].parse(raw);
    return {
      output: ctx.sampleData?.[ctx.step.id] ?? (input.format === "text" ? "" : {}),
      preview: { action: "browser.extract", format: input.format, simulated: true },
      aiUsed: Boolean(input.instruction), dependsOnLiveData: true,
    };
  },
};

export const browserActions: ActionDefinition[] = [
  browserOpenAction, browserNavigateAction, browserClickAction, browserFillAction, browserDownloadAction, browserExtractAction,
];
