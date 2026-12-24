import { BrowserError } from "../browser/errors.js";
import { LearningStop } from "./stop.js";
import type { Param, Wanted } from "./workflow.js";

/** Parsed identity fields of a downloaded document verified by an approved provider adapter. */
export interface DocumentIdentity {
  provider: string;
  account: string;
  number: string;
  period: string;
}

/** What reviewed code knows about one approved site adapter. A learned workflow can use it but never change it. */
export interface Provider {
  name: string;
  /** Part of the key of every workflow: a new revision starts without the old ones. */
  revision: string;
  /** Named routes approved for this adapter (routeName -> pathname). */
  routes: Readonly<Record<string, string>>;
  /** Default starting route for teaching/discovery (defaults to the first key in `routes`). */
  entryRoute?: string;
  /** Default shortcut route for automated discovery (defaults to `entryRoute`). */
  discoveryRoute?: string;
  /** Optional query-string regex allowlist per named route. */
  routeQueryPatterns?: Readonly<Record<string, RegExp>>;
  /** Optional pathname regex for downloadable documents on this origin. */
  documentPattern?: RegExp;
  /** CSS selector where every page shows the account identifier. */
  account: string;
  /** HTML attribute that identifies a control when its accessible name cannot. */
  identifier: string;
  number: RegExp;
  period: RegExp;
  /** Form fields that only narrow the list, by their HTML name attribute. */
  filters: Partial<Record<string, Param>>;
  /** Parses and returns verified document identity fields, or throws `LearningStop` on invalid content. */
  parseDocument?: (bytes: Buffer, signal: AbortSignal) => Promise<DocumentIdentity>;
}

const providers = new Map<string, Provider>();

/** Registers an audited workflow provider adapter in code. No persisted setting can register one. */
export function registerProvider(provider: Provider): void {
  providers.set(provider.name, provider);
}

export const providerFor = (name: string): Provider | null => providers.get(name) ?? null;

/** Why this document does not match the expected item, or null when it does. */
export function identityProblem(
  doc: DocumentIdentity,
  provider: string,
  account: string,
  wanted: Wanted,
): "account_mismatch" | "wrong_document" | null {
  if (doc.provider !== provider || doc.account !== account) return "account_mismatch";
  return doc.number === wanted.number && doc.period === wanted.period ? null : "wrong_document";
}

export async function verifyDocument(
  bytes: Buffer,
  provider: Provider,
  account: string,
  wanted: Wanted,
  signal: AbortSignal,
): Promise<void> {
  if (!provider.parseDocument) throw new LearningStop("verifier_unavailable");
  const doc = await provider.parseDocument(bytes, signal);
  const problem = identityProblem(doc, provider.name, account, wanted);
  if (problem === "account_mismatch") throw new BrowserError(problem);
  if (problem) throw new LearningStop(problem);
}
