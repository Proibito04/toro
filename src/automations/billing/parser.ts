import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { z } from "zod";
import type { Invoice, InvoiceParser } from "../contracts.js";
import { FIXTURE_HEADER } from "./fixture.js";

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_PAGES = 20;
const MAX_CHARS = 200_000;
const PARSE_TIMEOUT_MS = 20_000;

/** Providers whose bills Toro can read. Add one only with a sanitized sample of its real layout. */
export const SUPPORTED_PROVIDERS = ["fixture"];

/** The document needs the owner's eyes. The code says why and never quotes the document. */
export class InvoiceReview extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/**
 * Bills come from outside, so pdf.js runs in a thread that can be killed: a hostile or broken file
 * cannot block Toro's event loop or fill its heap. Plain JavaScript in a string because the same
 * code must load from src (tsx, vitest) and from dist.
 */
const WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
async function extract(getDocument) {
  const pdf = await getDocument({
    data: workerData.bytes, stopAtErrors: true, disableFontFace: true, useSystemFonts: false, verbosity: 0,
  }).promise;
  if (pdf.numPages > workerData.maxPages) return { code: "pdf_too_long" };
  let text = "";
  for (let number = 1; number <= pdf.numPages; number++) {
    const page = await pdf.getPage(number);
    for (const item of (await page.getTextContent()).items) text += item.str + (item.hasEOL ? "\\n" : "");
    text += "\\n";
    if (text.length > workerData.maxChars) return { code: "pdf_too_long" };
  }
  return { text };
}
// If pdf.js itself cannot load, the thread crashes: that is not the document's fault
import(workerData.pdfjs).then(async ({ getDocument }) => {
  parentPort.postMessage(await extract(getDocument).catch((error) => (
    { code: error?.name === "PasswordException" ? "pdf_encrypted" : "pdf_unreadable" }
  )));
});
`;

async function extractLines(bytes: Buffer, signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted();
  const pdfjs = createRequire(import.meta.url).resolve("pdfjs-dist/legacy/build/pdf.mjs");
  const worker = new Worker(WORKER, {
    eval: true,
    // Nothing from Toro's environment or launch flags reaches the thread
    env: {},
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 256 },
    workerData: {
      pdfjs: pathToFileURL(pdfjs).href, bytes: new Uint8Array(bytes), maxPages: MAX_PAGES, maxChars: MAX_CHARS,
    },
  });
  let stop = () => {};
  let timer: NodeJS.Timeout | undefined;
  try {
    const result = await new Promise<{ text?: string; code?: string }>((resolve, reject) => {
      stop = () => reject(signal?.reason);
      signal?.addEventListener("abort", stop, { once: true });
      timer = setTimeout(() => resolve({ code: "pdf_timeout" }), PARSE_TIMEOUT_MS);
      worker.once("message", resolve);
      worker.once("error", (error: NodeJS.ErrnoException) => (
        error.code === "ERR_WORKER_OUT_OF_MEMORY" ? resolve({ code: "pdf_unreadable" }) : reject(error)
      ));
      worker.once("exit", () => reject(new Error("The PDF reader stopped without an answer")));
    });
    if (result.text === undefined) throw new InvoiceReview(result.code ?? "pdf_unreadable");
    return result.text.split("\n").map((line) => line.trim()).filter(Boolean);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    await worker.terminate();
  }
}

const LABEL = /^(Document|Account|Number|Period|Due|Total):\s*(.*)$/;

/** Reads the synthetic layout. Anything missing, repeated or unclear goes to review: nothing is guessed. */
function readFixture(lines: string[]): Invoice {
  const fields = new Map<string, string>();
  for (const line of lines) {
    const [, label, value] = LABEL.exec(line) ?? [];
    if (!label) continue;
    // Two totals, or two bills in one file
    if (fields.has(label)) throw new InvoiceReview(`duplicate_${label.toLowerCase()}`);
    fields.set(label, value);
  }
  const read = (label: string, valid: z.ZodType<string>) => {
    const value = fields.get(label);
    if (!value) throw new InvoiceReview(`missing_${label.toLowerCase()}`);
    if (!valid.safeParse(value).success) throw new InvoiceReview(`invalid_${label.toLowerCase()}`);
    return value;
  };

  const kind = read("Document", z.enum(["invoice", "credit note"]));
  const total = read("Total", z.string().regex(/^[A-Z]{3} -?\d{1,5}\.\d{2}$/));
  if (kind === "credit note" || total.includes("-")) throw new InvoiceReview("credit_note");
  if (!total.startsWith("EUR ")) throw new InvoiceReview("unsupported_currency");
  // Digits only, never a float: "83.41" is 8341 cents
  const totalCents = Number(total.slice(4).replace(".", ""));
  if (totalCents === 0) throw new InvoiceReview("nothing_due");

  return {
    provider: "fixture",
    account: read("Account", z.string().max(64)),
    number: read("Number", z.string().regex(/^[A-Z0-9][A-Z0-9/._-]{0,39}$/)),
    // 03/04/2026 could be March or April: only ISO dates are accepted
    period: read("Period", z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)),
    due: read("Due", z.string().date()),
    currency: "EUR",
    totalCents,
  };
}

export const invoiceParser = {
  async parse(bytes: Buffer, signal?: AbortSignal): Promise<Invoice> {
    if (bytes.length > MAX_BYTES) throw new InvoiceReview("pdf_too_large");
    if (!bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw new InvoiceReview("not_a_pdf");
    // pdf.js repairs a file cut short by a failed download, silently losing what came after
    if (!bytes.subarray(-1024).includes("%%EOF")) throw new InvoiceReview("pdf_truncated");
    const lines = await extractLines(bytes, signal);
    if (lines.length === 0) throw new InvoiceReview("pdf_without_text");
    if (lines[0] !== FIXTURE_HEADER) throw new InvoiceReview("unsupported_format");
    return readFixture(lines);
  },
} satisfies InvoiceParser;
