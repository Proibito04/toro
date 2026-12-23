import { createHash } from "node:crypto";
import type { Outcome } from "../contracts.js";
import { digest, type EffectDraft } from "./ledger.js";
import { checkAccount, complete, fieldFor, slug, type Entry } from "./form.js";
import { reach } from "./navigate.js";
import { choose } from "./providers.js";
import { review, type TaskRun } from "./run.js";
import { line, normalize, overlap, stems } from "./text.js";
import { listsRecords, records } from "./travel.js";
import { Stop, type Control, type Page, type Procedure, type Provider, type TaskBrowser, type Value } from "./types.js";

const REVIEW_TTL_MS = 24 * 60 * 60_000;
const CATEGORY = /\b(?:categoria|argomento|motivo|tipo|category|topic|reason|type)\b/;
const SUBJECT = /\b(?:oggetto|titolo|subject|title)\b/;
const MESSAGE = /\b(?:messaggio|descrizione|dettagli|testo|message|description|details|text)\b/;
const INVOICE = /\b(?:fattura|bolletta|invoice|bill)\b/;

interface Case { reference: string | null; text: string; lines: string[]; closed: boolean }
const readCases = (page: Page, quoted: string[]): Case[] => records(page, quoted).map(({ reference, text, lines }) => ({
  reference, text, lines, closed: lines.some((value) => /^(?:chius\w|risolt\w|closed|resolved)$/i.test(value)),
}));
const isCaseList = (page: Page) => /\b(?:richieste|segnalazioni|requests|cases)\b/i.test(page.heading) &&
  (listsRecords(page) || /\b(?:nessuna|non hai|no requests|no cases|you have no)\b/i.test(page.text));
const isCaseForm = (page: Page) => page.controls.filter(({ role, name }) => role === "textbox" && MESSAGE.test(normalize(name))).length === 1 &&
  page.controls.some(({ role }) => role === "button");

const cases = async (t: TaskRun, browser: TaskBrowser, provider: Provider, procedure: Procedure | null): Promise<Case[]> => {
  const page = await reach(t, browser, { provider, objective: "cases", procedure, done: isCaseList });
  checkAccount(page, provider);
  // The invoice in question is not the number of the request, wherever the site shows it
  const { subject, message } = compose(t);
  return readCases(page, [t.fact<string>("issue")!, t.fact<string>("invoiceNumber") ?? "", subject, message]);
};

/** The same invoice, or most of the meaningful words. The owner decides whether it is the same problem. */
function similar(entry: Case, issue: string, invoice: string | undefined): boolean {
  if (invoice && entry.text.includes(invoice)) return true;
  const words = stems(issue).size;
  return words > 0 && overlap(issue, entry.text) >= Math.max(2, Math.ceil(words * 0.6));
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** Only the owner's own words and confirmed facts. */
function compose(t: TaskRun): { subject: string; message: string } {
  const issue = t.fact<string>("issue")!;
  const invoice = t.fact<string>("invoiceNumber");
  return {
    subject: t.fact<string>("subject") ?? line(`${sentence(issue)}${invoice && !issue.includes(invoice) ? ` (${invoice})` : ""}`, 120),
    message: t.fact<string>("message") ?? [
      "Buongiorno,", `vi scrivo per questo motivo: ${issue}.`, ...(invoice ? [`Documento interessato: ${invoice}.`] : []),
      "Vi chiedo di verificare e di farmi sapere.", "Grazie",
    ].join("\n"),
  };
}

type Attachment = { ref: string; name: string; sha256: string; bytes: Buffer };
async function attachments(t: TaskRun): Promise<Attachment[]> {
  const found: Attachment[] = [];
  for (const ref of t.fact<string[]>("attachments") ?? []) {
    const document = await t.deps.documents.read(ref);
    if (!document) throw review("attachment_unavailable");
    found.push({ ref, name: line(document.name, 100), bytes: document.bytes, sha256: createHash("sha256").update(document.bytes).digest("hex") });
  }
  t.alive();
  return found;
}

/** Matches each field of an unknown form with a confirmed fact, and asks for the required ones that are left. */
function fill(t: TaskRun, page: Page, files: Attachment[]): { entries: Entry[]; shown: Record<string, Value> } {
  const { subject, message } = compose(t);
  const entries: Entry[] = [];
  const shown: Record<string, Value> = {};
  const missing: Control[] = [];
  const add = (control: Control, value: string) => {
    const key = line(control.name, 60);
    if (!key || Object.hasOwn(shown, key) || key === "__proto__") throw review("ambiguous_control");
    entries.push({ control, value });
    shown[key] = value;
  };
  for (const control of page.controls) {
    const label = normalize(control.name);
    const answered = t.fact<string>(slug(control.name));
    if (control.role === "file") {
      if (files.length) entries.push({ control, value: "", files });
    } else if (control.role !== "textbox" && control.role !== "combobox") continue;
    else if (answered !== undefined) add(control, answered);
    else if (control.role === "combobox") {
      if (!CATEGORY.test(label)) {
        if (control.required) missing.push(control);
        continue;
      }
      const scores = (control.options ?? []).map((option) => ({ option, score: overlap(`${t.fact("issue")}`, option) }));
      const top = Math.max(0, ...scores.map(({ score }) => score));
      const best = scores.filter(({ score }) => score === top);
      if (top > 0 && best.length === 1) add(control, best[0].option);
      else missing.push(control);
    } else if (SUBJECT.test(label)) add(control, subject);
    else if (MESSAGE.test(label)) add(control, message);
    else if (INVOICE.test(label)) {
      const invoice = t.fact<string>("invoiceNumber");
      if (invoice) add(control, invoice);
      else if (control.required) missing.push(control);
    } else if (control.required) missing.push(control);
  }
  if (files.length && !entries.some((entry) => entry.files)) throw review("attachments_not_accepted");
  if (missing.length) {
    t.ask({
      kind: "details", actions: ["answer", "reject"],
      question: missing.length === 1 ? `Il sito chiede anche "${missing[0].name}". Cosa devo indicare?` : "Il sito chiede altri dati. Cosa devo indicare?",
      fields: missing.map((control) => INVOICE.test(normalize(control.name)) && control.role === "textbox"
        ? { name: "invoiceNumber", label: "Numero della fattura", type: "text" as const } : fieldFor(control)),
    });
  }
  return { entries, shown };
}

export async function support(t: TaskRun): Promise<Outcome> {
  const provider = await choose(t, t.fact<string>("provider") ?? null);
  const issue = t.fact<string>("issue");
  if (!issue) {
    return t.ask({
      kind: "details", question: `Quale problema devo segnalare a ${provider.name}?`, actions: ["answer"],
      fields: [{ name: "issue", label: "Problema", type: "text" }],
    });
  }
  const invoice = t.fact<string>("invoiceNumber");
  const procedure = await t.deps.procedures.find("support", provider);
  t.alive();
  let request = t.latest("support_request");
  if (!request || !["claimed", "verified", "uncertain"].includes(request.state)) {
    const business = digest(["support", provider.origin, provider.account, normalize(invoice ?? ""), [...stems(issue)].sort()]);
    const before = t.elsewhere(business);
    if (before) {
      t.finish({ sito: provider.name, richiesta: before.reference, stato: "già presente" });
      return { status: "succeeded", result: "existing_match" };
    }
    const browser = await t.open(provider);
    const list = await cases(t, browser, provider, procedure);
    const same = list.filter((entry) => !entry.closed && similar(entry, issue, invoice));
    // It may be the same request, and without its number nobody can tell the owner which one it is
    if (same.some(({ reference }) => reference === null)) throw review("history_ambiguous");
    const decision = t.fact<string>("caseDecision");
    const kept = same.find(({ reference }) => reference === decision);
    if (kept) {
      t.finish({ sito: provider.name, richiesta: kept.reference, stato: "già presente", riepilogo: line(kept.text) });
      return { status: "succeeded", result: "existing_match" };
    }
    if (same.length && decision !== `new:${digest(same.map(({ reference }) => reference)).slice(0, 12)}`) {
      return t.choose(`Su ${provider.name} c'è già una richiesta simile. Vuoi guardare quella o aprirne una nuova?`, "caseDecision", [
        ...same.map(({ reference, text }) => ({ id: reference!, label: `Guarda ${reference}`, details: { riepilogo: line(text) } })),
        { id: `new:${digest(same.map(({ reference }) => reference)).slice(0, 12)}`, label: "Apri una nuova richiesta" },
      ]);
    }
    t.event("duplicates_checked", "verified");

    const page = await reach(t, browser, { provider, objective: "case_form", procedure, done: isCaseForm });
    checkAccount(page, provider);
    const files = await attachments(t);
    const { entries, shown } = fill(t, page, files);
    const listed = files.map(({ name, sha256 }) => ({ nome: name, sha256 }));
    await complete(t, browser, provider, entries, { campi: shown, allegati: listed });
    const draft: EffectDraft = {
      kind: "support_request", scope: "", origin: provider.origin, account: provider.account,
      payload: { destinatario: provider.name, campi: shown, allegati: listed }, business, ttlMs: REVIEW_TTL_MS,
    };
    const previous = request?.state === "approved" ? "Il contenuto è cambiato dopo la tua conferma. " : "";
    const baseline = list.flatMap(({ reference }) => reference ?? []);
    request = await t.submit(browser, page, draft, baseline, `${previous}Invio questa richiesta a ${provider.name}?`);
  }

  const { baseline, payload } = request;
  const title = Object.entries(payload.campi as Record<string, string>).find(([label]) => SUBJECT.test(normalize(label)))?.[1];
  request = await t.settle(request, async () => {
    const list = await cases(t, await t.open(provider), provider, procedure);
    const mine = list.flatMap(({ reference, lines }) =>
      reference && !baseline.includes(reference) && title && lines.some((field) => normalize(field) === normalize(title))
        ? [{ reference }] : []);
    if (mine.length > 1 || list.some(({ reference }) => !reference)) throw review("history_ambiguous");
    return mine.length === 1 ? mine[0] : null;
  });
  if (!request.reference) throw new Stop({ status: "uncertain", result: "outcome_unverified" });
  t.finish({ sito: provider.name, richiesta: request.reference, stato: "ricevuta" });
  return { status: "succeeded", result: "case_verified" };
}
