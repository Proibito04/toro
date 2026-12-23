import type { Outcome } from "../contracts.js";
import { digest, type Effect, type EffectDraft } from "./ledger.js";
import { checkAccount, complete, fieldFor, slug } from "./form.js";
import { look, optionFor, reach } from "./navigate.js";
import { choose } from "./providers.js";
import { withoutIdentifiers } from "./policy.js";
import { review, type Comparison, type TaskRun } from "./run.js";
import { amounts, euros, line, mask, normalize } from "./text.js";
import { listsRecords, rowsWithReference } from "./travel.js";
import {
  type BillingSettings, type Customer, type Field, type Page, type Procedure, type Provider, type ReviewInput,
  type TaskBrowser, type Value,
} from "./types.js";

const REVIEW_TTL_MS = 24 * 60 * 60_000;

type Recipient = { ref: string; legalName: string; taxId: string };
type Draft = { lines: { label: string; cents: number }[]; feeCents: number; totalCents: number; rules: string };

async function recipient(t: TaskRun): Promise<Recipient> {
  const typed = t.fact<string>("legalName");
  const taxId = t.fact<string>("taxId");
  if (typed && taxId) return { ref: "owner", legalName: typed, taxId };
  const contact = t.fact<string>("contact")!;
  const found: Customer[] = typed || taxId ? [] : (await t.deps.billing.customers(contact))
    .filter((entry) => entry.verified && entry.ref && entry.legalName.trim() && entry.taxId.trim());
  t.alive();
  const chosen = t.fact("customerRef") ? found.find(({ ref }) => ref === t.fact("customerRef")) : found.length === 1 ? found[0] : undefined;
  if (chosen) {
    if (!t.fact("customerRef")) t.put("customerRef", chosen.ref, "directory");
    return { ref: chosen.ref, legalName: chosen.legalName, taxId: chosen.taxId };
  }
  if (!found.length) {
    return t.ask({
      kind: "details", actions: ["answer", "reject"],
      question: `Non ho dati di fatturazione verificati per ${contact}. Inseriscili qui: restano in questa attività.`,
      fields: ([
        { name: "legalName", label: "Nome o ragione sociale", type: "text" },
        { name: "taxId", label: "Codice fiscale o partita IVA", type: "text" },
      ] satisfies Field[]).filter(({ name }) => !t.fact(name)),
    });
  }
  // Checked before anything is typed on the portal
  return t.choose(`A chi intesto la fattura per ${contact}?`,
    "customerRef", found.map(({ ref, legalName, taxId, verified }) => ({
      id: ref, label: `${legalName} · ${mask(taxId)}`, details: { verificato: verified },
    })));
}

function askMissing(t: TaskRun): void {
  const cents = t.fact<number>("amountCents");
  const missing: [boolean, Field, string][] = [
    [!t.fact("contact"), { name: "contact", label: "Cliente", type: "text" }, "A chi devo intestare la fattura?"],
    [!cents, { name: "amountCents", label: "Importo", type: "text" }, "Qual è l'importo?"],
    [!t.fact("description"), { name: "description", label: "Descrizione", type: "text" }, "Quale descrizione uso nella fattura?"],
    [!t.fact("amountBasis"), {
      name: "amountBasis", label: "Significato dell'importo", type: "choice",
      options: [{ id: "total", label: "Totale finale" }, { id: "fee", label: "Compenso prima di eventuali altre voci" }],
    }, `${cents ? euros(cents) : "L'importo"} è il totale finale o il compenso prima di eventuali altre voci?`],
  ];
  const open = missing.filter(([needed]) => needed);
  if (!open.length) return;
  t.ask({
    kind: "details", question: open.map(([, , question]) => question).join(" "),
    fields: open.map(([, field]) => field), actions: ["answer"],
  });
}

/** Integer cents and reviewed rules only. A total that no fee produces exactly is an error, not a rounding. */
export function calculate(amount: number, basis: "total" | "fee", description: string, settings: BillingSettings): Draft | null {
  if (!settings.reviewed || !settings.issuer.trim() || !settings.version.trim() || !Number.isSafeInteger(amount) || amount <= 0 ||
      settings.charges.some(({ label, bps, cents }) => !label.trim() || (bps === undefined) === (cents === undefined) ||
        !Number.isSafeInteger(bps ?? cents) || (bps ?? cents!) < 0 ||
        (bps !== undefined && !Number.isSafeInteger(amount * bps)))) return null;
  const build = (fee: number): Draft => {
    const charges = settings.charges.map(({ label, bps, cents }) => ({ label, cents: cents ?? Math.round((fee * (bps ?? 0)) / 10_000) }));
    return {
      lines: [{ label: description, cents: fee }, ...charges], feeCents: fee, rules: settings.version,
      totalCents: charges.reduce((sum, { cents }) => sum + cents, fee),
    };
  };
  const maximum = build(amount);
  if (!Number.isSafeInteger(maximum.totalCents)) return null;
  if (basis === "fee") return maximum;
  // Each charge rounds on its own. Search integer fees to avoid accumulating rounding errors.
  let low = 1, high = amount;
  while (low <= high) {
    const fee = low + Math.floor((high - low) / 2);
    const draft = build(fee);
    if (draft.totalCents === amount) return draft;
    if (draft.totalCents < amount) low = fee + 1;
    else high = fee - 1;
  }
  return null;
}

type Shown = { recipient: string; description: string; totalCents: number };
/** The portal's own summary, read back. A pressed button proves nothing. */
export function readPreview(page: Page): Shown | null {
  const find = (pattern: RegExp) => Object.entries(page.details).filter(([label]) => pattern.test(normalize(label)));
  const to = find(/^(?:cliente|destinatario|intestatario|bill to|customer|recipient)$/);
  const text = find(/^(?:descrizione|prestazione|causale|description|service)$/);
  const total = find(/^(?:totale|total)\b/).flatMap(([, value]) => amounts(value));
  return to.length === 1 && text.length === 1 && total.length === 1
    ? { recipient: to[0][1], description: text[0][1], totalCents: total[0] } : null;
}
const PREVIEW = /\b(?:anteprima|preview|riepilogo|summary)\b/;
const isPreview = (page: Page) => readPreview(page) !== null;
const isForm = (page: Page) => page.controls.filter(({ role }) => role === "textbox").length >= 2 &&
  page.controls.some(({ role, name }) => role === "button" && PREVIEW.test(normalize(name)));

interface Issued { reference: string; lines: string[]; status: "accettata" | "rifiutata" | "in attesa di esito" }
/** A matching amount alone or a name embedded in another customer's name proves nothing. */
function matchesInvoice(entry: Issued, name: string, description: string, cents: number): boolean {
  const cells = entry.lines.map(normalize);
  return cells.includes(normalize(name)) && cells.includes(normalize(description)) &&
    entry.lines.some((value) => amounts(value).length === 1 && amounts(value)[0] === cents);
}
const isHistory = (page: Page) => /\b(?:documenti|fatture|invoices|documents)\b/i.test(page.heading) &&
  (listsRecords(page) || /\b(?:nessun\w*|no documents|no invoices)\b/i.test(page.text));
async function issued(t: TaskRun, browser: TaskBrowser, provider: Provider, procedure: Procedure | null): Promise<Issued[]> {
  const page = await reach(t, browser, { provider, objective: "invoices", procedure, done: isHistory });
  checkAccount(page, provider);
  return rowsWithReference(page, [t.fact<string>("description") ?? ""]).map(({ reference, lines }) => {
    const status = lines.at(-1) ?? "";
    return { reference, lines, status: /^(?:rifiutat[ao]|scartat[ao]|rejected)$/i.test(status) ? "rifiutata"
      : /^(?:accettat[ao]|accepted)$/i.test(status) ? "accettata" : "in attesa di esito" };
  });
}

/** Portal fields that the known procedure does not cover are new choices, often fiscal ones. Toro never picks. */
function newChoices(t: TaskRun, page: Page, procedure: Procedure | null) {
  const known = new Set((procedure?.paths.invoice_preview ?? []).flatMap(({ name, alternatives }) => [name, ...alternatives ?? []]).map(normalize));
  const fresh = page.controls.filter(({ role, name, required }) => required && (role === "textbox" || role === "combobox") &&
    !known.has(normalize(name)) && !/\b(?:client|customer|destinatari|descri|importo|compenso|fee|amount|prestazion)/.test(normalize(name)));
  const open = fresh.filter(({ name }) => t.fact(slug(name)) === undefined);
  if (open.length) {
    t.ask({
      kind: "details", actions: ["answer", "keep_draft"], fields: open.map(fieldFor),
      question: open.length === 1 ? `Il portale chiede una nuova scelta: "${open[0].name}". Cosa devo indicare?` : "Il portale chiede nuove scelte. Cosa devo indicare?",
    });
  }
  return fresh.map((control) => ({ control, value: t.fact<string>(slug(control.name))! }));
}

/** Lets a reviewer see whether two sides mean the same person, and nothing about who it is. */
const customerRef = (t: TaskRun, recipient: Recipient) => `customer_${digest(["customer", t.id, recipient]).slice(0, 12)}`;

export async function invoice(t: TaskRun): Promise<Outcome> {
  if (t.fact("contact") === undefined) askMissing(t);
  let sent = t.latest("invoice_transmission");
  const provider = await choose(t, null);
  const procedure = await t.deps.procedures.find("invoice", provider);
  t.alive();

  if (!sent || !["claimed", "verified", "uncertain"].includes(sent.state)) {
    const to = await recipient(t);
    askMissing(t);
    const settings = await t.deps.billing.settings();
    t.alive();
    if (!settings?.reviewed) throw review("billing_settings_unresolved");
    const [amount, basis, description] = [t.fact<number>("amountCents")!, t.fact<"total" | "fee">("amountBasis")!, t.fact<string>("description")!];
    const draft = calculate(amount, basis, description, settings);
    if (!draft) throw review("amounts_inconsistent");
    const said = { destinatario: to.legalName, descrizione: description, importo: euros(amount), significato: basis === "total" ? "totale finale" : "compenso" };

    const content: Record<string, Value> = {
      emittente: settings.issuer, destinatario: to.legalName, codiceFiscale: mask(to.taxId),
      righe: draft.lines.map(({ label, cents }) => ({ voce: label, importo: euros(cents) })),
      totaleCents: draft.totalCents, totale: euros(draft.totalCents), regole: draft.rules,
    };
    t.finish({ stato: "bozza", ...content });
    const { required, progressAfter } = t.deps.checkpoints;
    const reviewed = async (...evidence: [ReviewInput, Comparison]) =>
      (required.includes(evidence[0].checkpoint) ? t.checkpoint(...evidence) : "continue");
    const names = [to.legalName, t.fact<string>("contact") ?? "", settings.issuer];
    const asked: ReviewInput["confirmed"] = {
      customer: customerRef(t, to), description: withoutIdentifiers(description, names), amountCents: amount, amountBasis: basis,
    };
    const lines = draft.lines.map(({ label, cents }) => ({ label: withoutIdentifiers(label, names), cents }));
    const drafted = { customer: asked.customer, description: asked.description, lines, totalCents: draft.totalCents };
    const understood: [ReviewInput, Comparison] = [
      { checkpoint: "understood", confirmed: asked, proposed: drafted, rules: settings.version }, { richiesti: said, trovati: content },
    ];
    if (await reviewed(...understood) === "repair") return t.manualReview(...understood);

    const browser = await t.open(provider);
    const history = await issued(t, browser, provider, procedure);
    const business = await notIssuedYet(t, provider, to, description, draft, history);
    if (progressAfter > 0 && t.verified >= progressAfter) {
      // Unchanged evidence is not reviewed again
      const progress: [ReviewInput, Comparison] = [{ ...understood[0], checkpoint: "progress" }, understood[1]];
      if (await t.checkpoint(...progress) === "repair") return t.manualReview(...progress);
    }
    const prepare = () => preview(t, browser, provider, procedure, to, description, draft, content);
    let page = await prepare();
    const comparison = (): [ReviewInput, Comparison] => {
      const shown = readPreview(page)!;
      return [{
        checkpoint: "preview", confirmed: asked, rules: settings.version,
        proposed: { customer: asked.customer, description: withoutIdentifiers(shown.description, names), totalCents: shown.totalCents },
      }, { richiesti: said, trovati: { destinatario: shown.recipient, descrizione: shown.description, totale: euros(shown.totalCents) } }];
    };
    if (await reviewed(...comparison()) === "repair") {
      // Bounded: one fresh form, then the owner looks
      page = await prepare();
      if (await reviewed(...comparison()) === "repair") return t.manualReview(...comparison());
    }

    const effectDraft: EffectDraft = {
      kind: "invoice_transmission", scope: "", origin: provider.origin, account: provider.account, binding: digest(to),
      payload: { destinazione: provider.name, ...content }, business, ttlMs: REVIEW_TTL_MS,
    };
    const step = procedure?.paths.transmit?.[0];
    const labels = step && [step.name, ...step.alternatives ?? []].map(normalize);
    const baseline = history.map(({ reference }) => reference);
    sent = await t.submit(browser, page, effectDraft, baseline,
      `L'anteprima del portale coincide con la bozza: ${euros(draft.totalCents)} a ${to.legalName}. Vuoi trasmetterla, modificarla o tenere solo la bozza?`,
      { actions: ["keep_draft"], labels });
  }
  return outcome(t, provider, procedure, sent);
}

async function outcome(t: TaskRun, provider: Provider, procedure: Procedure | null, sent: Effect): Promise<Outcome> {
  const { baseline, payload } = sent;
  const description = (payload.righe as { voce: string }[])[0].voce;
  const matches = (entry: Issued) => !baseline.includes(entry.reference) &&
    matchesInvoice(entry, payload.destinatario as string, description, payload.totaleCents as number);
  let found: Issued | undefined;
  const effect = await t.settle(sent, async () => {
    const mine = (await issued(t, await t.open(provider), provider, procedure)).filter(matches);
    if (mine.length > 1) throw review("history_ambiguous");
    found = mine[0];
    return found ?? null;
  });
  const { stato: _, ...content } = t.ledger.get(t.id).outcome ?? {};
  found ??= (await issued(t, await t.open(provider), provider, procedure)).find((entry) => entry.reference === effect.reference && matches(entry));
  const status = found?.status ?? "in attesa di esito";
  t.finish({ stato: status, riferimento: effect.reference, ...content });
  if (status === "rifiutata") throw review("invoice_rejected");
  return { status: "succeeded", result: status === "accettata" ? "invoice_accepted" : "invoice_transmitted" };
}

/** An identical document may be a repetition or next month's work, so the owner tells. The amount alone proves nothing. */
async function notIssuedYet(t: TaskRun, provider: Provider, to: Recipient, description: string, draft: Draft, portal: Issued[]): Promise<string> {
  const business = digest(["invoice", provider.origin, to.ref === "owner" ? normalize(to.legalName) : to.ref, normalize(description), draft.totalCents]);
  const history = await t.deps.billing.history();
  t.alive();
  const others = t.ledger.elsewhere(t.id, business);
  if (others.some(({ state }) => state !== "verified")) throw review("prior_outcome_unverified");
  const known = [...new Set([
    ...history.filter((entry) => entry.customerRef === to.ref && entry.status !== "rejected" &&
      normalize(entry.description) === normalize(description) && entry.totalCents === draft.totalCents).map(({ number }) => number),
    ...others.flatMap((effect) => effect.reference ?? []),
    ...portal.filter((entry) => entry.status !== "rifiutata" && matchesInvoice(entry, to.legalName, description, draft.totalCents))
      .map(({ reference }) => reference),
  ])].sort();
  if (!known.length) return business;
  const again = `new:${digest(known).slice(0, 12)}`;
  if (t.fact("duplicateDecision") !== again) {
    return t.choose(`Esiste già un documento uguale (${[...new Set(known)].join(", ")}): stesso cliente, descrizione e totale. Ne serve davvero un altro?`,
      "duplicateDecision", [{ id: again, label: "Sì, preparane un altro" }]);
  }
  // Two requests that acknowledge the same documents are still the same request
  return `${business}|${again}`;
}

/** Fills the known form locally and compares the portal's preview with the draft. No model decides whether they agree. */
async function preview(
  t: TaskRun, browser: TaskBrowser, provider: Provider, procedure: Procedure | null, to: Recipient, description: string,
  draft: Draft, content: Record<string, Value>,
): Promise<Page> {
  const form = await reach(t, browser, { provider, objective: "invoice_form", procedure, done: isForm });
  checkAccount(form, provider);
  const customer = form.controls.find(({ role, name }) => role === "combobox" && /\b(?:cliente|customer|destinatario)\b/.test(normalize(name)));
  if (customer && optionFor(customer, to.legalName) === null) throw review("customer_not_on_portal");
  const choices = newChoices(t, form, procedure);
  if (choices.length) content.scelte = Object.fromEntries(choices.map(({ control, value }) => [control.name, value]));
  t.finish({ stato: "bozza", ...content });
  let page = form;
  await complete(t, browser, provider, choices, content, async () => {
    page = await reach(t, browser, {
      provider, objective: "invoice_preview", procedure, here: true, done: isPreview,
      inputs: { customer: to.legalName, description, fee: euros(draft.feeCents).replace(/[ €.]/g, "") },
    });
  });
  page = await look(t, browser);
  const shown = readPreview(page);
  if (!shown) throw review("preview_not_verified");
  t.event("preview_read", "verified");
  const differs = shown.totalCents !== draft.totalCents ? { result: "preview_total_mismatch",
    note: `L'anteprima mostra ${euros(shown.totalCents)}. Il totale confermato è ${euros(draft.totalCents)}. Ho fermato la trasmissione.` }
    : normalize(shown.recipient) !== normalize(to.legalName) ? { result: "preview_recipient_mismatch",
      note: `L'anteprima è intestata a ${line(shown.recipient, 80)}, non a ${to.legalName}. Ho fermato la trasmissione.` }
      : normalize(shown.description) !== normalize(description) ? { result: "preview_text_mismatch",
        note: "La descrizione nell'anteprima è diversa da quella confermata. Ho fermato la trasmissione." } : null;
  if (differs) {
    t.note(differs.note);
    t.event("preview_read", "blocked");
    throw review(differs.result);
  }
  return page;
}
