import { InvoiceReview, invoiceParser } from "../billing/parser.js";
import { BrowserError } from "../browser/errors.js";
import type { Invoice } from "../contracts.js";
import { LearningStop } from "./stop.js";
import type { Param, Wanted } from "./workflow.js";

/** What reviewed code knows about one portal. A learned workflow can use it but never change it. */
export interface Provider {
  name: string;
  /** Part of the key of every workflow: a new revision starts without the old ones. */
  revision: string;
  /** Where every page shows the account */
  account: string;
  /** An attribute that identifies a control when its name cannot */
  identifier: string;
  number: RegExp;
  period: RegExp;
  /** Form fields that only narrow the list, by their name */
  filters: Partial<Record<string, Param>>;
}

const FIXTURE: Provider = {
  name: "fixture",
  revision: "fixture-1",
  account: "[data-account]",
  identifier: "data-action",
  number: /(?<![\w-])FX-\d{4}-\d{4}(?![\w-])/g,
  period: /(?<![\w-])\d{4}-(?:0[1-9]|1[0-2])(?![\w-])/g,
  filters: { period: "billingPeriod", number: "invoiceNumber" },
};

export const providerFor = (name: string): Provider | null => name === FIXTURE.name ? FIXTURE : null;

/** Why this document is not the bill, or null when it is. */
export function identityProblem(invoice: Invoice, provider: string, account: string, wanted: Wanted): "account_mismatch" | "wrong_bill" | null {
  if (invoice.provider !== provider || invoice.account !== account) return "account_mismatch";
  return invoice.number === wanted.number && invoice.period === wanted.period ? null : "wrong_bill";
}

export async function verifyDocument(bytes: Buffer, provider: string, account: string, wanted: Wanted, signal: AbortSignal): Promise<void> {
  const invoice = await invoiceParser.parse(bytes, signal).catch((error) => {
    throw error instanceof InvoiceReview ? new LearningStop(error.code) : error;
  });
  const problem = identityProblem(invoice, provider, account, wanted);
  if (problem === "account_mismatch") throw new BrowserError(problem);
  if (problem) throw new LearningStop(problem);
}
