import { amounts, cents, dates, line } from "./text.js";
import { TaskError, type TaskKind, type Value } from "./types.js";

interface Rule { label: string; parse(value: unknown): Value | null }

const words = (max: number, min = 2) => (value: unknown) => {
  const text = typeof value === "string" ? line(value, max + 1) : "";
  return text.length >= min && text.length <= max ? text : null;
};
const city = (value: unknown) => {
  const text = words(60)(value);
  return text && /^\p{L}[\p{L} .'’-]+$/u.test(text) ? text : null;
};
const day = (value: unknown) => (typeof value === "string" && dates(value).length === 1 ? dates(value)[0] : null);

/** Every fact the owner may state or correct. Anything else in an answer is refused. */
export const FIELDS: Record<TaskKind, Record<string, Rule>> = {
  travel: {
    destination: { label: "Destinazione", parse: city },
    origin: { label: "Città di partenza", parse: city },
    outboundDate: { label: "Data di andata", parse: day },
    returnTrip: { label: "Anche il ritorno", parse: (value) => (typeof value === "boolean" ? value : null) },
    returnDate: { label: "Data di ritorno", parse: day },
    passenger: { label: "Passeggero", parse: words(80) },
  },
  support: {
    issue: { label: "Problema", parse: words(300, 4) },
    invoiceNumber: { label: "Numero della fattura", parse: (value) => (typeof value === "string" && /^[\w][\w./-]{1,40}$/.test(value.trim()) ? value.trim() : null) },
    subject: { label: "Oggetto", parse: words(120, 3) },
    message: {
      label: "Testo",
      parse: (value) => {
        const text = typeof value === "string" ? value.normalize("NFC").replace(/\r\n?/g, "\n").trim() : "";
        return text.length >= 10 && text.length <= 4000 && !/[^\P{C}\n]/u.test(text) ? text : null;
      },
    },
    attachments: {
      label: "Allegati",
      parse: (value) => {
        const list = typeof value === "string" ? value.split(",").map((ref) => ref.trim()).filter(Boolean) : value;
        return Array.isArray(list) && list.length <= 5 && list.every((ref) => typeof ref === "string" && /^[\w-]{1,80}$/.test(ref)) ? list as string[] : null;
      },
    },
  },
  invoice: {
    contact: { label: "Cliente", parse: words(80) },
    amountCents: {
      label: "Importo",
      parse: (value) => {
        const amount = typeof value === "number" ? value : typeof value === "string" ? cents(value) ?? (amounts(value).length === 1 ? amounts(value)[0] : null) : null;
        return amount !== null && Number.isSafeInteger(amount) && amount > 0 && amount <= 100_000_000 ? amount : null;
      },
    },
    amountBasis: { label: "Significato dell'importo", parse: (value) => (value === "total" || value === "fee" ? value : null) },
    description: { label: "Descrizione", parse: words(200, 3) },
    legalName: { label: "Nome o ragione sociale", parse: words(120) },
    taxId: { label: "Codice fiscale o partita IVA", parse: (value) => (typeof value === "string" && /^[A-Za-z0-9]{8,16}$/.test(value.trim()) ? value.trim().toUpperCase() : null) },
  },
};

const OTHER_LABELS: Record<string, string> = {
  stay: "Soggiorno", stayRef: "Prenotazione scelta", providerId: "Sito", customerRef: "Anagrafica scelta", carrier: "Compagnia",
  provider: "Fornitore", caseDecision: "Richiesta simile", duplicateDecision: "Documento uguale", mailAllowed: "Posso leggere la posta",
  "offer.outbound": "Andata scelta", "offer.return": "Ritorno scelto",
};
export const labelOf = (kind: TaskKind, name: string) =>
  FIELDS[kind][name]?.label ?? OTHER_LABELS[name] ?? name.replace(/^form\./, "").replaceAll("_", " ");

/** What a corrected fact takes with it. Offers, reviews and approvals also carry the exact values they were made for. */
const DEPENDENTS: Record<string, string[]> = {
  destination: ["stay", "stayRef", "outboundDate", "returnDate", "offer.outbound", "offer.return", "_existing.outbound", "_existing.return"],
  origin: ["offer.outbound", "offer.return", "_existing.outbound", "_existing.return"],
  outboundDate: ["offer.outbound", "_existing.outbound"],
  returnDate: ["offer.return", "_existing.return"],
  returnTrip: ["offer.return", "_existing.return"],
  passenger: ["_existing.outbound", "_existing.return"],
  issue: ["subject", "message", "caseDecision"],
  invoiceNumber: ["subject", "message", "caseDecision"],
  contact: ["customerRef", "legalName", "taxId", "duplicateDecision"],
  amountCents: ["duplicateDecision"], amountBasis: ["duplicateDecision"], description: ["duplicateDecision"],
};
export const dependents = (name: string) => DEPENDENTS[name] ?? [];

export function parseField(kind: TaskKind, name: string, value: unknown, options?: { id: string }[]): Value {
  if (name.startsWith("form.")) {
    const text = words(300, 1)(value);
    if (text !== null && (!options || options.some(({ id }) => id === text))) return text;
  } else {
    const parsed = Object.hasOwn(FIELDS[kind], name) ? FIELDS[kind][name].parse(value) : null;
    if (parsed !== null) return parsed;
  }
  throw new TaskError(422, Object.hasOwn(FIELDS[kind], name) || name.startsWith("form.")
    ? `Il valore per "${labelOf(kind, name)}" non è valido.` : "Questo dato non fa parte della richiesta.");
}
