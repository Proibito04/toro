import { MAX_DOCUMENT_BYTES } from "../shared/files.js";
import type { DocumentIdentity } from "./provider.js";
import { LearningStop } from "./stop.js";

/** Only text PDFs with one unambiguous set of labelled identity fields are supported. */
export async function parseVerifiedPdf(bytes: Buffer, provider: string, signal: AbortSignal): Promise<DocumentIdentity> {
  signal.throwIfAborted();
  if (bytes.length > MAX_DOCUMENT_BYTES || bytes.subarray(0, 5).toString() !== "%PDF-" ||
      !/%%EOF\s*$/.test(bytes.subarray(-128).toString("latin1"))) throw new LearningStop("invalid_document");
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  bounded.throwIfAborted();
  const task = getDocument({
    data: new Uint8Array(bytes), stopAtErrors: true, useSystemFonts: false,
    disableFontFace: true, useWorkerFetch: false, verbosity: 0,
  });
  const stop = () => void task.destroy().catch(() => {});
  bounded.addEventListener("abort", stop, { once: true });
  try {
    const pdf = await task.promise;
    if (pdf.numPages > 30) throw new LearningStop("invalid_document");
    const fields = new Map<string, string>();
    for (let n = 1; n <= pdf.numPages; n++) {
      bounded.throwIfAborted();
      const page = await pdf.getPage(n);
      const content = await page.getTextContent();
      const text = content.items.map((item) => "str" in item ? item.str + (item.hasEOL ? "\n" : "") : "").join("");
      if (text.length > 100_000) throw new LearningStop("invalid_document");
      for (const line of text.split("\n")) {
        const match = /^(Account|Number|Period)\s*:\s*(.*)$/i.exec(line.trim());
        if (!match) continue;
        const key = match[1].toLowerCase();
        if (fields.has(key) || !match[2]) throw new LearningStop("invalid_document");
        fields.set(key, match[2]);
      }
    }
    const account = fields.get("account"), number = fields.get("number"), period = fields.get("period");
    if (!account || !number || !period) throw new LearningStop("invalid_document");
    bounded.throwIfAborted();
    return { provider, account, number, period };
  } catch {
    signal.throwIfAborted();
    throw new LearningStop("invalid_document");
  } finally {
    bounded.removeEventListener("abort", stop);
    await task.destroy().catch(() => {});
  }
}
