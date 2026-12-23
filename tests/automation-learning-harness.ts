import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { expect, vi } from "vitest";
import { textPdf } from "../src/automations/billing/fixture.js";
import { exampleHistory, startFixture, type FixtureBill, type FixtureHistory } from "../src/automations/browser/index.js";
import type { PortalSession } from "../src/automations/browser/session.js";
import { Learning, migrateLearning, type RecoveryRequest } from "../src/automations/learning/index.js";
import { lines } from "./automation-billing-fixture.js";
import { context, database, dir } from "./automation-billing-harness.js";
import { closers, hits, open, signIn } from "./automation-browser-live.js";

/** Shared by the learning tests: real sandboxed Chromium on a private display, a file-backed database, the synthetic portal. */

export const pdf = (number: string, period: string, account = "DEMO-001") => textPdf(lines.map((line) =>
  line.replace("FX-2026-0042", number).replace("2026-11", period).replace("DEMO-001", account)));
export const bill = (number: string, period: string, account?: string): FixtureBill => ({ number, period, pdf: pdf(number, period, account) });
export const NOVEMBER = bill("FX-2026-0042", "2026-11");
export const DECEMBER = bill("FX-2026-0043", "2026-12");
export const JANUARY = bill("FX-2027-0001", "2027-01");

export type Override = (request: IncomingMessage, response: ServerResponse) => boolean;
/** Which bill a document is, so that a failed test prints a number and not a PDF. */
export const numberOf = (bytes: Buffer) => /Number: ([\w-]+)/.exec(bytes.toString("latin1"))?.[1];
export const documents = () => hits.filter((hit) => hit.includes(".pdf")).length;
export const noRecovery = vi.fn(async (_request: RecoveryRequest) => { throw new Error("a model was asked"); });

/** Null = the portal the original adapter was written for. */
export async function portal(history: FixtureHistory | null, override: Override = () => false, rememberIn?: string) {
  const fixture = await startFixture(NOVEMBER.pdf, (request, response) => {
    hits.push(`${request.method} ${request.url}`);
    return override(request, response);
  }, history ?? undefined, rememberIn);
  closers.push(fixture.close);
  return fixture;
}

export async function setup(history: FixtureHistory | null = exampleHistory(), override?: Override) {
  migrateLearning(database.sqlite);
  noRecovery.mockClear();
  const fixture = await portal(history, override);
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
export async function learned(learning: Learning, session: PortalSession, recover = agent("download")) {
  const first = await learning.download(context("run_learn").ctx, session, recover);
  const [version] = waiting(learning);
  expect(learning.command("approve", { versionId: version.id })).toMatchObject({ activated: true });
  hits.length = 0;
  return { first, version };
}
