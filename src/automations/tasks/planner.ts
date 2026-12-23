import { isConsequential } from "./policy.js";
import { normalize } from "./text.js";
import type { Control, Objective, Planner, PlannerInput, Proposal } from "./types.js";

export const OBJECTIVES: Record<Objective, string> = {
  offers: "Search journeys with the given inputs until the page lists offers with times and prices.",
  bookings: "Open the list of the customer's existing bookings.",
  cases: "Open the list of the customer's existing support requests.",
  case_form: "Open the empty form for a new support request.",
  invoice_form: "Open the empty form for a new invoice.",
  invoice_preview: "Fill in the invoice form with the given inputs and open its preview.",
  invoices: "Open the list of issued invoices.",
};

/** Ordinary words for ordinary fields, in two languages. Nothing here belongs to one site. */
const FIELDS: Record<string, RegExp> = {
  from: /^(?:da|from|partenza|citta di partenza|origine?|departure(?: city)?|leaving from|dove parti)\b/,
  to: /^(?:a|to|per|arrivo|citta di arrivo|destinazione|destination|arrival(?: city)?|going to|dove vai)\b/,
  date: /\b(?:data|date|giorno|quando|when|day)\b/,
  customer: /\b(?:client[ei]|customer|destinatario|intestatario|bill to|recipient)\b/,
  description: /\b(?:descrizione|description|prestazione|servizio|service|causale)\b/,
  fee: /\b(?:compenso|importo|fee|amount|prezzo|price)\b/,
};
const GOALS: Record<Objective, { go: RegExp; submit?: RegExp }> = {
  offers: { go: /\b(?:cerca|orari|viaggi|biglietti|search|find|trips?|timetable|tickets?)\b/, submit: /\b(?:cerca|trova|mostra|search|find|show)\b/ },
  bookings: { go: /\b(?:(?:mie|miei|my|your)\b.*\b(?:prenotazion\w+|viagg\w+|bigliett\w+|ordin\w+|bookings?|trips?|orders?|tickets?)|prenotazioni|bookings|orders|ordini)\b/ },
  cases: { go: /\b(?:(?:mie|miei|my|your)\b.*\b(?:richieste|segnalazioni|ticket|cases|requests|tickets)|storico|history|richieste inviate|cases)\b/ },
  case_form: { go: /\b(?:nuov[ao]|apri|new|open|contatt\w+|contact|scrivi\w*|write)\b.*\b(?:richiesta|segnalazione|ticket|request|case|assistenza|support|ci|us)\b/ },
  invoice_form: { go: /\b(?:nuov[ao]|crea|new|create)\b.*\b(?:fattura|documento|invoice)\b/ },
  invoice_preview: { go: /\b(?:anteprima|preview|riepilogo|summary)\b/, submit: /\b(?:anteprima|preview|riepilogo|summary)\b/ },
  invoices: { go: /\b(?:documenti emessi|fatture emesse|fatture|storico|issued|invoices|history)\b/ },
};
/** A menu that often hides the destination */
const SECTION: Partial<Record<Objective, RegExp>> = {
  bookings: /\b(?:account|profilo|profile|area personale)\b/,
  cases: /\b(?:assistenza|aiuto|supporto|support|help)\b/,
  case_form: /\b(?:assistenza|aiuto|supporto|support|help)\b/,
};

/**
 * A small offline policy that reads labels. It stands in for a configured model in tests and never sees a value, a
 * page's text or an address. Being a word list, it proves the boundary and not general understanding.
 */
export const wordPlanner: Planner = {
  async next({ objective, inputs, controls, done }: PlannerInput, signal): Promise<Proposal> {
    signal.throwIfAborted();
    const used = (action: string, name: string) => done.some((step) => step.action === action && step.name === name);
    for (const input of inputs) {
      const pattern = FIELDS[input];
      const fields = controls.filter((control) => ["textbox", "combobox"].includes(control.role) && pattern?.test(normalize(control.name)));
      if (fields.length !== 1) continue;
      const [field] = fields;
      const action = field.role === "combobox" ? "select" : "fill";
      if (!used(action, field.name)) return { action, ref: field.ref, input };
    }
    const { go, submit } = GOALS[objective];
    const filled = done.some(({ action }) => action !== "click");
    const best = (pattern: RegExp, roles: Control["role"][]) => controls.filter((control) =>
      roles.includes(control.role) && pattern.test(normalize(control.name)) && !isConsequential(control.name) && !used("click", control.name));
    if (submit && filled) {
      const [button, ...others] = best(submit, ["button"]);
      if (button && !others.length) return { action: "click", ref: button.ref };
    }
    for (const pattern of [go, SECTION[objective]]) {
      const [control] = pattern ? best(pattern, ["link", "button"]) : [];
      if (control) return { action: "click", ref: control.ref };
    }
    return { action: "stuck" };
  },
};
