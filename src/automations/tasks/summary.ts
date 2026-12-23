import type { Run } from "../contracts.js";
import type { Effect, Task } from "./ledger.js";
import { euros, showRange, toPlace } from "./text.js";
import type { Fact, TaskKind, TaskView, Value } from "./types.js";

/** Italian labels for the step codes that reach `event` and `checkpoint`. */
export const STEP_LABELS: Record<string, string> = {
  accepted: "Richiesta ricevuta",
  browser_opening: "Apertura del browser",
  reading_mail: "Lettura delle prenotazioni nella posta",
  duplicates_checked: "Controllo di acquisti o richieste già presenti",
  find_offers: "Ricerca dei viaggi",
  find_bookings: "Controllo delle prenotazioni sul sito",
  find_cases: "Controllo delle richieste già aperte",
  find_case_form: "Ricerca del modulo di assistenza",
  find_invoice_form: "Apertura del modulo della fattura",
  find_invoice_preview: "Compilazione e anteprima",
  find_invoices: "Controllo dei documenti emessi",
  repair_step: "Riparazione di un passaggio",
  offer_checked: "Controllo di prezzo e disponibilità",
  draft_autosave: "Salvataggio automatico bloccato",
  preview_read: "Controllo dell'anteprima",
  review_understood: "Revisione della richiesta",
  review_progress: "Revisione intermedia",
  review_preview: "Revisione dell'anteprima",
  submit_booking: "Invio della prenotazione",
  submit_support_request: "Invio della richiesta di assistenza",
  submit_invoice_transmission: "Trasmissione della fattura",
  submit_payment: "Pagamento",
  payment: "Pagamento",
  reconciling: "Verifica sul sito, senza inviare nulla",
  ticket_download: "Recupero del biglietto",
  needs_details: "Servono altri dati",
  needs_choice: "Serve una tua scelta",
  needs_approval: "Serve la tua conferma",
  needs_payment: "Serve il tuo pagamento",
  needs_takeover: "Serve il tuo intervento sulla pagina",
  needs_review: "Serve la tua revisione",
  needs_browser: "In attesa del browser",
  login_required: "Serve il tuo accesso",
  owner_answer: "Hai risposto", owner_choose: "Hai scelto", owner_approve: "Hai confermato", owner_reject: "Hai rifiutato",
  owner_accept_review: "Hai fatto la revisione", owner_keep_draft: "Hai tenuto la bozza", owner_returned: "Hai ridato il controllo",
};

const REASONS: Record<string, string> = {
  task_missing: "Questa esecuzione non viene da una richiesta.",
  unapproved_change_blocked: "Il sito ha provato a inviare dati senza la tua conferma. Li ho bloccati.",
  ambiguous_control: "Sul sito ci sono più comandi uguali. Non ho scelto a caso.",
  no_progress: "Tre tentativi uguali non hanno portato avanti la ricerca.",
  repair_failed: "Un comando del sito è cambiato e non sono riuscito a ritrovarlo.",
  unexpected_page: "Il sito ha mostrato una pagina diversa da quella prevista.",
  page_not_verified: "Non sono riuscito a verificare la pagina, nemmeno dopo il tuo intervento.",
  account_mismatch: "Sul sito è aperto un altro account.",
  history_ambiguous: "Sul sito c'è già una richiesta che sembra uguale, ma non ne riconosco il numero. Controllala prima di aprirne un'altra.",
  account_not_shown: "Il sito non mostra quale account è aperto, quindi mi sono fermato.",
  form_not_verified: "Il modulo è cambiato o i dati non coincidono con quelli confermati. Ho fermato l'invio.",
  draft_not_bounded: "Il sito richiede un salvataggio che non posso limitare alla bozza confermata. Ho fermato l'invio.",
  provider_unknown: "Non conosco un sito verificato per questa richiesta.",
  amounts_inconsistent: "Con le regole attuali non esiste un compenso che dia esattamente quel totale.",
  billing_settings_unresolved: "Le impostazioni di fatturazione non sono ancora state controllate.",
  customer_not_on_portal: "Il cliente non è presente nel portale di fatturazione.",
  invoice_rejected: "Il portale ha rifiutato la fattura.",
  prior_outcome_unverified: "Una richiesta uguale potrebbe essere già partita. Prima va chiarito quell'esito.",
  submission_not_sent: "L'invio non è partito. Se riprovi, ti chiederò una nuova conferma.",
  stopped_by_review: "La revisione ha fermato la richiesta.",
  ticket_missing: "Il pagamento è confermato, ma il biglietto non è ancora disponibile. Posso cercarlo di nuovo senza pagare.",
  price_not_shown: "Il sito non mostra un totale chiaro.",
  order_mismatch: "La prenotazione trovata non corrisponde a quella confermata.",
};

const GOALS: Record<TaskKind, (value: (name: string) => Value | undefined) => string> = {
  travel: (value) => {
    const stay = value("stay") as { city: string; checkIn: string; checkOut: string } | undefined;
    return [
      stay && `Ho trovato un soggiorno ${toPlace(stay.city)} per il ${showRange(stay.checkIn, stay.checkOut)}.`,
      value("origin") && value("destination") && `Viaggio da ${value("origin")} ${toPlace(String(value("destination")))}.`,
    ].filter(Boolean).join(" ") || "Preparo il viaggio.";
  },
  support: (value) => (value("issue") ? `Richiesta di assistenza: ${value("issue")}.` : "Preparo una richiesta di assistenza."),
  invoice: (value) => {
    const amount = value("amountCents");
    return `Fattura${typeof amount === "number" ? ` da ${euros(amount)}` : ""}${value("contact") ? ` per ${value("contact")}` : ""}.`;
  },
};

/** Verified facts and codes only. It never claims more than the ledger proves. */
export function summarize(task: Task, run: Run, facts: Fact[], effects: Effect[]): string {
  const about = GOALS[task.kind]((name) => facts.find((fact) => fact.name === name)?.value);
  const unsettled = effects.some((effect) => effect.state === "uncertain" || (effect.kind !== "remote_draft" && effect.state === "claimed"));
  if (task.note) return `${about} ${task.note}`;
  if (task.pending && ["waiting_for_login", "waiting_for_approval"].includes(run.status)) return `${about} ${task.pending.question}`;
  if (unsettled && !["queued", "running"].includes(run.status)) {
    return `${about} Il sito potrebbe aver ricevuto la richiesta. Non ho inviato nulla una seconda volta. Controlla sul sito prima di riprovare.`;
  }
  const sent = effects.filter(({ state }) => state === "verified");
  const done: Record<string, string> = {
    tickets_verified: "Prenotazione, pagamento e biglietto verificati.",
    existing_match: "Esiste già, quindi non ho inviato nulla.",
    case_verified: `Richiesta ricevuta con il numero ${task.outcome?.richiesta}.`,
    invoice_accepted: `Trasmessa e accettata con il riferimento ${task.outcome?.riferimento}.`,
    invoice_transmitted: `Trasmessa con il riferimento ${task.outcome?.riferimento}. L'esito finale non è ancora disponibile.`,
    draft_kept: `La bozza resta in Toro${sent.length ? " e sul sito" : ""}. Non ho trasmesso nulla.`,
    payment_declined: "Non hai pagato. La prenotazione sul sito non è confermata.",
    submission_declined: "Hai rinunciato e sul sito non risulta nessun invio.",
    owner_rejected: sent.some(({ kind }) => kind !== "remote_draft") ? "Hai rifiutato il resto. Quello che avevi già confermato resta valido."
      : sent.length ? "Hai rifiutato, quindi non ho trasmesso nulla. La bozza resta salvata sul sito." : "Hai rifiutato, quindi non ho inviato nulla.",
  };
  const status: Partial<Record<Run["status"], string>> = {
    queued: "In coda.", running: `${STEP_LABELS[task.phase] ?? "In corso"}.`, cancelled: "Annullata.",
    failed: "Mi sono fermato dopo più tentativi.", review: "Mi sono fermato: serve un controllo.",
  };
  return `${about} ${(run.result && !["queued", "running"].includes(run.status) && (done[run.result] ?? REASONS[run.result])) || status[run.status] || ""}`.trim();
}

/** For MCP, notifications and lock screens: progress without private data. */
export function redactTask({ runId, kind, revision, status, result, phase, pending, effects }: TaskView) {
  return {
    runId, kind, revision, status, result, phase, step: STEP_LABELS[phase] ?? null,
    pending: pending && { kind: pending.kind, fields: pending.fields?.map(({ name }) => name) ?? [] },
    effects: effects.map((effect) => ({ kind: effect.kind, state: effect.state })),
  };
}
