import { describe, it } from "vitest";
import { fixturePdf } from "../src/automations/billing/index.js";
import { textPdf } from "../src/automations/billing/fixture.js";
import { invoiceParser } from "../src/automations/billing/parser.js";
import { bill, lines } from "./automation-billing-fixture.js";

// Each case starts its own PDF thread and shares nothing: run a few at a time
describe.concurrent("reading a bill", () => {
  it("reads the fixture as integer cents", async ({ expect }) => {
    expect(textPdf(lines).equals(fixturePdf())).toBe(true);
    await expect(invoiceParser.parse(fixturePdf())).resolves.toEqual({
      provider: "fixture", account: "DEMO-001", number: "FX-2026-0042", period: "2026-11", due: "2027-01-15",
      currency: "EUR", totalCents: 8341,
    });
  });

  it.for<[string, string, Buffer]>([
    ["missing_total", "no total", bill("Total", null)],
    ["duplicate_total", "two totals", textPdf([...lines, "Total: EUR 90.00"])],
    ["duplicate_document", "two bills in one file", textPdf([...lines, ...lines])],
    ["invalid_total", "a decimal comma", bill("Total", "EUR 83,41")],
    ["invalid_total", "one decimal", bill("Total", "EUR 83.4")],
    ["nothing_due", "zero", bill("Total", "EUR 0.00")],
    ["credit_note", "a negative total", bill("Total", "EUR -83.41")],
    ["credit_note", "a credit note", bill("Document", "credit note")],
    ["unsupported_currency", "dollars", bill("Total", "USD 83.41")],
    ["invalid_due", "an ambiguous date", bill("Due", "03/04/2026")],
    ["invalid_due", "an impossible date", bill("Due", "2026-02-30")],
    ["invalid_period", "an impossible month", bill("Period", "2026-13")],
    ["invalid_number", "a path as number", bill("Number", "../../etc")],
    ["missing_account", "no account", bill("Account", null)],
    ["unsupported_format", "another layout", textPdf(["Another provider", "Total: EUR 83.41"])],
    ["pdf_without_text", "a blank page", textPdf([])],
    ["not_a_pdf", "a web page", Buffer.from("<html>login</html>")],
    ["not_a_pdf", "an empty file", Buffer.alloc(0)],
    ["pdf_truncated", "a partial download", fixturePdf().subarray(0, 700)],
    ["pdf_unreadable", "a broken file", Buffer.from("%PDF-1.4\ngarbage\n%%EOF\n")],
    ["pdf_too_large", "over 10 MiB", Buffer.alloc(10 * 1024 * 1024 + 1)],
  ])("%s: %s", async ([code, , document], { expect }) => {
    await expect(invoiceParser.parse(document)).rejects.toMatchObject({ name: "Error", code });
  });

  it("stops when the run is cancelled", async ({ expect }) => {
    const abort = new AbortController();
    const reading = invoiceParser.parse(fixturePdf(), abort.signal);
    abort.abort(new Error("cancelled"));
    await expect(reading).rejects.toThrow("cancelled");
  });
});
