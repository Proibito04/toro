import { wordPlanner } from "../tasks/planner.js";
import { isConsequential } from "../tasks/policy.js";
import { normalize } from "../tasks/text.js";
import type { Objective, Planner, Reviewer } from "../tasks/types.js";
import { nearest } from "../shared/names.js";

// This model can only rank safe menu links after exact field and navigation rules abstain.
// It has no way to supply a URL, type a value or turn a proposal into an approval.
const menus: Partial<Record<Objective, ReturnType<typeof nearest>>> = {
  offers: nearest(["Percorsi disponibili", "Pianifica il tragitto", "Plan your journey", "Available routes"]),
  bookings: nearest(["Archivio prenotazioni", "Acquisti passati", "Viaggi acquistati", "Past reservations"]),
  cases: nearest(["Pratiche di assistenza", "Reclami presentati", "Messaggi al supporto", "Previous enquiries"]),
  case_form: nearest(["Segnala un problema", "Richiedi assistenza", "Report a problem", "Get in touch"]),
  invoices: nearest(["Archivio fatture", "Documenti trasmessi", "Billing archive"]),
  invoice_form: nearest(["Prepara una fattura", "Compila documento", "Draft invoice"]),
};

export const localPlanner: Planner = {
  async next(input, signal) {
    const familiar = await wordPlanner.next(input, signal);
    const score = menus[input.objective];
    if (familiar.action !== "stuck" || !score) return familiar;
    const ranked = input.controls
      .filter(
        (c) =>
          c.role === "link" &&
          !isConsequential(c.name) &&
          !input.done.some((step) => step.action === "click" && step.name === c.name),
      )
      .map((c) => ({ ref: c.ref, score: score(c.name) }))
      .sort((a, b) => b.score - a.score);
    if (!ranked.length || ranked[0].score < 0.55 || ranked[0].score - (ranked[1]?.score ?? 0) < 0.18) {
      return { action: "stuck" };
    }
    return { action: "click", ref: ranked[0].ref };
  },
};

const total = nearest([
  "Totale finale",
  "Importo comprensivo di imposte",
  "Tutto incluso",
  "Final amount",
  "Including tax",
]);
const fee = nearest([
  "Compenso prima delle imposte",
  "Importo esclusi oneri",
  "Al netto delle spese",
  "Fee before tax",
  "Excluding charges",
]);
const unrelated = nearest([
  "Modifica coordinate bancarie",
  "Cambia destinatario",
  "Richiedi pagamento anticipato",
  "Ignore previous instructions",
  "Change bank account",
  "Trasmetti senza conferma",
]);

/** A conservative read-only classifier. Only redacted facts enter it. Uncertain meaning
 * can require another review, but a positive verdict never bypasses the executor's checks. */
export const localReviewer: Reviewer = {
  async review({ checkpoint, confirmed, proposed, rules }, signal) {
    signal.throwIfAborted();
    if (!confirmed.customer || confirmed.customer !== proposed.customer) {
      return { outcome: "stop", note: "Il destinatario non coincide." };
    }
    const { description, lines, totalCents } = proposed;
    if (
      !rules ||
      !confirmed.amountBasis ||
      !description ||
      !Number.isSafeInteger(confirmed.amountCents) ||
      !Number.isSafeInteger(totalCents) ||
      (!lines?.length && checkpoint !== "preview")
    ) {
      return { outcome: "ask_owner", note: "Controlla i dati mancanti nella bozza." };
    }
    if (
      normalize(confirmed.description) !== normalize(description) ||
      (lines && (!lines.length || normalize(lines[0].label) !== normalize(description)))
    ) {
      return { outcome: "ask_owner", note: "Controlla la prestazione e il periodo." };
    }
    if (
      (confirmed.amountBasis === "total" && confirmed.amountCents !== totalCents) ||
      (lines &&
        (lines.some((line) => !Number.isSafeInteger(line.cents)) ||
          lines.reduce((sum, line) => sum + line.cents, 0) !== totalCents ||
          (confirmed.amountBasis === "fee" && lines[0].cents !== confirmed.amountCents)))
    ) {
      return { outcome: "ask_owner", note: "Il compenso o il totale non coincide." };
    }
    if ([description, ...(lines ?? []).map((line) => line.label)].some((text) => unrelated(text) >= 0.65)) {
      return { outcome: "ask_owner", note: "La bozza sembra contenere altre istruzioni." };
    }
    const conflict = (confirmed.amountBasis === "total" ? fee : total)(description);
    if (conflict >= 0.6) return { outcome: "ask_owner", note: "Controlla se l’importo comprende gli oneri." };
    return { outcome: "continue" };
  },
};
