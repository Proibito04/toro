import type { RunStatus } from "../contracts.js";
import { STEP_LABELS } from "../tasks/summary.js";

/**
 * Everything the owner reads is written here, in Italian. The browser and the agent only choose
 * among codes: no text of theirs is ever shown.
 */

const STEPS: Record<string, string> = {
  // Bills
  retrieve: "Ricerca del documento",
  portal_download: "Download del documento dal sito",
  waiting_for_browser: "Attesa del browser",
  waiting_for_login: "Attesa del tuo accesso",
  validate: "Controllo del documento",
  archive: "Archiviazione del documento",
  propose: "Preparazione della proposta",
  heartbeat: "Controllo periodico",
  // Agent
  browser_snapshot: "Lettura della pagina",
  browser_navigate: "Apertura di una pagina",
  browser_click: "Uso di un comando della pagina",
  browser_select: "Scelta di un'opzione",
  browser_fill: "Compilazione di un campo",
  browser_scroll: "Scorrimento della pagina",
  browser_wait: "Attesa della pagina",
  browser_download: "Download di un file",
  browser_request_login: "Richiesta di accesso",
  browser_close: "Chiusura della pagina",
  teach: "Dimostrazione del percorso",
  // Requests
  ...STEP_LABELS,
};

/** Codes of the ledger that say more than their status does. */
const RESULTS: Record<string, string> = {
  paused_by_owner: "In pausa: lo hai chiesto tu",
  resume_wrong_origin: "La pagina non è più sul sito previsto",
  resume_wrong_account: "Sul sito è aperto un altro account",
  resume_login_required: "Il sito chiede di nuovo l'accesso",
  resume_page_lost: "La pagina si è chiusa o non risponde",
  resume_step_changed: "Il lavoro è cambiato mentre avevi il controllo",
  login_required: "Serve il tuo accesso",
  login_cancelled: "Hai annullato l'accesso",
  account_mismatch: "Sul sito è aperto un altro account",
  layout_changed: "La pagina è cambiata e Toro non la riconosce",
  download_rejected: "Il file scaricato non è quello atteso",
  navigation_blocked: "Il sito ha portato fuori dalle pagine consentite",
  navigation_loop: "Tre tentativi uguali senza progressi",
  navigation_models: "Limite di chiamate al modello raggiunto",
  navigation_tools: "Limite di azioni raggiunto",
  navigation_tokens: "Limite di token raggiunto",
  navigation_activeMs: "Tempo dell'assistente esaurito",
  navigation_agent_unavailable: "L'assistente non è disponibile",
  navigation_repair_suspended: "Riparazioni sospese dopo troppi tentativi",
  navigation_unverified: "Non è certo che l'azione sia andata a buon fine",
  prior_outcome_unverified: "Un invio precedente è ancora da verificare",
  submission_not_sent: "L'invio non è partito",
  payment_unverified: "Il pagamento è ancora da verificare",
  no_progress: "Tre tentativi uguali senza progressi",
  repair_failed: "Toro non ha ritrovato il comando sul sito",
  unexpected_page: "La pagina non è quella prevista",
  page_not_verified: "Toro non è riuscito a verificare la pagina",
  stopped_by_review: "La revisione ha fermato la richiesta",
  account_not_shown: "Il sito non indica l'account in uso",
  owner_recorded_receipt: "Hai registrato la ricevuta. Toro ha fermato i passaggi successivi",
  outcome_unverified: "Il sito potrebbe aver ricevuto la richiesta",
  timeout_unsettled: "Il lavoro è stato fermato senza sapere se l'azione è arrivata",
  checkpoint_failed: "Toro non è riuscito a registrare l'ultimo passaggio",
  portal_unavailable: "Il sito non risponde",
  attachment_unavailable: "L'allegato non è raggiungibile",
  timeout: "Tempo massimo superato",
  shutdown: "Toro si è riavviato",
  lease_expired: "Il lavoro si è interrotto",
  handler_error: "Errore durante il lavoro",
  handler_unavailable: "Questo tipo di lavoro non è installato",
  no_document: "Nessun documento trovato",
  identity_mismatch: "Il documento riguarda un altro contratto",
  invoice_conflict: "Il documento non coincide con quello già archiviato",
  duplicate_invoice: "Il documento era già archiviato",
  needs_browser: "Attesa del browser",
  payment_declined: "Il pagamento non è riuscito",
  order_not_shown: "Il sito non mostra l'ordine",
  existing_order_found: "Esiste già un ordine uguale",
  ticket_pending: "Pagamento confermato, biglietto in arrivo",
  ticket_missing: "Pagamento confermato, biglietto non ancora disponibile",
  preview_ok: "Anteprima riuscita",
  edited: "L'automazione è stata modificata",
  retired: "L'automazione è stata ritirata",
};

const STATUSES: Record<RunStatus, string> = {
  queued: "In coda",
  running: "In corso",
  waiting_for_login: "Attesa del tuo accesso",
  waiting_for_approval: "Attesa della tua conferma",
  review: "Da controllare",
  uncertain: "Esito non verificato",
  failed: "Non riuscito",
  cancelled: "Annullato",
  succeeded: "Riuscito",
  rejected: "Rifiutato",
  expired: "Scaduto",
};

const EVENTS: Record<string, string> = {
  session_open: "Browser aperto",
  session_login: "Pagina di accesso aperta",
  session_verified: "Accesso verificato",
  session_working: "Browser affidato a Toro",
  session_closed: "Browser chiuso",
  session_disconnected: "Browser interrotto",
  session_orphaned: "Browser rimasto aperto dopo un arresto e chiuso",
  tab_opened: "Scheda aperta",
  tab_closed: "Scheda chiusa",
  page_changed: "Pagina cambiata",
  page_crashed: "La pagina si è bloccata",
  pause_requested: "Pausa richiesta",
  paused: "In pausa",
  takeover_requested: "Controllo richiesto",
  owner: "Controllo passato a te",
  returning: "Controllo restituito, verifiche in corso",
  resumed: "Verifiche riuscite, Toro riprende",
  resume_refused: "Verifiche non riuscite",
  request_withdrawn: "Richiesta ritirata",
  hold_expired: "Tempo della pausa finito, browser liberato",
  controller_lost: "Controllo chiuso da un riavvio",
  cancel_requested: "Annullamento richiesto",
  retry_requested: "Nuovo tentativo richiesto",
  watch_opened: "Vista della pagina aperta",
  stalled: "Nessun progresso entro il tempo previsto",
  worker_lost: "Lavoro interrotto senza una risposta",
  recovered: "Il lavoro ha ripreso ad avanzare",
};

const PAGES: Record<string, string> = {
  "/": "Pagina iniziale",
  "/login": "Accesso",
  "/mfa": "Verifica in due passaggi",
  "/account": "Area clienti",
  "/bills": "Storico bollette",
  "/cases": "Le mie richieste",
  "/cases/new": "Richiesta di assistenza",
};

const own = (table: Record<string, string>, key: string) => Object.hasOwn(table, key) ? table[key] : undefined;

/** The same rule as the dispatcher's codes: no text, address or long number fits. */
const CODE = /^(?!.*\d{4})[a-z][a-z0-9_.:-]{0,63}$/i;
export const isCode = (value: unknown): value is string => typeof value === "string" && CODE.test(value);

export function stepLabel(code: string): string {
  const known = own(STEPS, code);
  if (known) return known;
  if (code.startsWith("submit_")) return "Invio della richiesta al sito";
  if (code.startsWith("review_")) return "Controllo indipendente dei dati";
  return isCode(code) ? `Passaggio «${code.replace(/[_.:-]+/g, " ").trim()}»` : "Passaggio";
}

export function resultLabel(code: string | null): string | null {
  if (!code) return null;
  // Also `portal_unavailable:retry`-like codes and the store's own words stay codes
  return own(RESULTS, code) ?? (isCode(code) ? `Motivo: ${code.replace(/[_.:-]+/g, " ").trim()}` : null);
}

export const statusLabel = (status: RunStatus): string => STATUSES[status];
export const eventLabel = (code: string): string => own(EVENTS, code) ?? "Aggiornamento";

export const OUTCOMES = {
  proposed: "Proposto",
  attempted: "Tentato",
  verified: "Verificato",
  blocked: "Non riuscito",
  reached: "Raggiunto",
} as const;

export const ACTORS = { agent: "Assistente", worker: "Toro", owner: "Tu" } as const;

/** What may be said about a page. A path is only looked up, never stored: it can hold a customer number. */
export type PageLabel = (origin: string, path: string) => string | undefined;
export const pageLabel: PageLabel = (_origin, path) => own(PAGES, path);
