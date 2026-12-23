import { textPdf } from "../src/automations/billing/fixture.js";

/** The text of fixturePdf(), to build variants of it. */
export const lines = [
  "Toro fixture bill v1", "Document: invoice", "Account: DEMO-001", "Number: FX-2026-0042",
  "Period: 2026-11", "Due: 2027-01-15", "Total: EUR 83.41",
];

/** The fixture bill with one line replaced or, with null, removed. */
export function bill(label: string, value: string | null): Buffer {
  const kept = lines.filter((line) => !line.startsWith(`${label}:`));
  return textPdf(value === null ? kept : [...kept, `${label}: ${value}`]);
}
