import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, vi } from "vitest";
import type { Execution } from "../src/automations/contracts.js";
import { Learning, migrateLearning, registerProvider, type RecoveryRequest } from "../src/automations/learning/index.js";
import { createDatabase, type ToroDatabase } from "../src/db/client.js";
import { closers, hits, open, signIn, type LiveSession } from "./automation-browser-live.js";
import {
  exampleCatalog,
  numberOf,
  SITE_ID,
  siteDoc,
  sitePdf,
  siteProvider,
  startSiteFixture,
  type SiteCatalog,
  type SiteDocument,
} from "./automation-site-fixture.js";

/** Shared by the learning tests: file-backed database, neutral test site, and real sandboxed Chromium. */

export const parameters = { siteId: SITE_ID, account: "DEMO-001" };
export let dir: string;
export let database: ToroDatabase;

/** Reopens the file-backed database (used to verify multi-process and restart persistence). */
export function openDatabase() {
  database = createDatabase(path.join(dir, "toro.db"));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "toro-learning-"));
  openDatabase();
  migrateLearning(database.sqlite);
  registerProvider(siteProvider());
});
afterEach(() => {
  database.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

export function context(runId = "run_1", over: { parameters?: object; mode?: "preview" | "live"; preview?: boolean } = {}) {
  const abort = new AbortController();
  const steps: string[] = [];
  const guard = vi.fn();
  const ctx: Execution = {
    config: {
      id: "aut_1", revision: 1, enabled: true, retired: false, nextAt: null, name: "Document sync", handler: "site_doc", version: 1,
      parameters: { ...parameters, ...over.parameters }, trigger: { kind: "manual" }, mode: over.mode ?? "live",
    },
    run: {
      id: runId, automationId: "aut_1", revision: 1, eventKey: runId, preview: over.preview ?? false,
      status: "running", attempts: 1, step: "", result: null, createdAt: "", updatedAt: "",
    },
    token: "token", signal: abort.signal, guard, checkpoint: (step) => { steps.push(step); },
  };
  return { ctx, abort, steps, guard };
}

export const pdf = (number: string, period: string, account = "DEMO-001") => sitePdf({ account, number, period });
export const doc = (number: string, period: string, account?: string): SiteDocument => siteDoc(number, period, account);
export const NOVEMBER = doc("DOC-2026-0042", "2026-11");
export const DECEMBER = doc("DOC-2026-0043", "2026-12");
export const JANUARY = doc("DOC-2027-0001", "2027-01");
export { numberOf };

export type Override = (request: IncomingMessage, response: ServerResponse) => boolean;
export const documents = () => hits.filter((hit) => hit.includes(".pdf")).length;
export const noRecovery = vi.fn(async (_request: RecoveryRequest) => { throw new Error("a model was asked"); });

/** Null = the portal layout with a single direct download link on `/account`. */
export async function portal(catalog: SiteCatalog | null, override: Override = () => false, rememberIn?: string) {
  const fixture = await startSiteFixture(
    NOVEMBER.pdf,
    (request, response) => {
      hits.push(`${request.method} ${request.url}`);
      return override(request, response);
    },
    catalog ?? undefined,
    rememberIn,
  );
  closers.push(fixture.close);
  return fixture;
}

export async function setup(catalog: SiteCatalog | null = exampleCatalog(), override?: Override) {
  migrateLearning(database.sqlite);
  registerProvider(siteProvider());
  noRecovery.mockClear();
  const fixture = await portal(catalog, override);
  const session = await open(fixture.origin);
  await signIn(session);
  hits.length = 0;
  return { fixture, session, learning: new Learning(database, path.join(dir, "learning")) };
}

/** An agent that sees only what the request offers, and presses the first control with this action. */
export const agent = (...actions: string[]) => async (request: RecoveryRequest) => {
  for (const action of actions) {
    const { controls } = await request.snapshot();
    const control = controls.find((item) => item.action === action)!;
    expect(await request.act(action, control.ref, control.input)).toMatchObject({ verified: true });
  }
  expect(request.done()).toBe(true);
};

export type View = { id: string; active: { id: string; number: number } | null; candidates: number };
export type Version = { id: string; number: number; status: string; source: string; change: string; questions: string[]; validation: { passed: boolean; compatible: boolean | null } };
export const workflow = (learning: Learning) => (learning.command("list", {}) as View[])[0];
export const waiting = (learning: Learning) => learning.command("review", {}) as Version[];
export const recent = (learning: Learning) => (learning.command("metrics", {}) as { recent: Record<string, unknown>[] }[])[0].recent;

/** One approved workflow, learned from the agent on the page with a "Download PDF" button. */
export async function learned(learning: Learning, session: LiveSession, recover = agent("download")) {
  const first = await learning.download(context("run_learn").ctx, session, recover);
  const [version] = waiting(learning);
  expect(learning.command("approve", { versionId: version.id })).toMatchObject({ activated: true });
  hits.length = 0;
  return { first, version };
}
