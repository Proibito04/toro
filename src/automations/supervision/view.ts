import type { RunStatus } from "../contracts.js";
import { ACTORS, eventLabel, isCode, OUTCOMES, resultLabel, statusLabel, stepLabel } from "./labels.js";
import { PAUSED_RESULT } from "./schema.js";

export type StepOutcome = "proposed" | "attempted" | "verified" | "blocked";
export type Actor = "agent" | "worker" | "owner";
export type ControlState = "toro" | "pause_requested" | "paused" | "takeover_requested" | "owner" | "returning";
export type ControlAction = "pause" | "resume" | "takeover" | "return" | "cancel" | "retry";
export type RunState =
  | "queued" | "running" | "waiting_site" | "waiting_model" | "owner" | "paused" | "retry" | "stalled" | "unverified"
  | "finished";
export type Need = "login" | "approval" | "information" | "payment" | "takeover" | "review" | "teach";
export type Wait = "queue" | "profile_lock" | "browser_slot" | "automation_paused" | "retry" | "site" | "model" | "owner";

/** How long each kind of operation may take before it counts as stalled. */
export const DEADLINES = {
  download: 5 * 60_000,
  model: 3 * 60_000,
  /** One action on a page */
  page: 90_000,
  /** Any other step, and the silence between two steps */
  step: 3 * 60_000,
};
export type Deadlines = typeof DEADLINES;

/** One run joined with its automation, its dispatch and its supervision row. */
export interface RunRow {
  id: string;
  automationId: string;
  runRevision: number;
  preview: number;
  whileDisabled: number;
  status: RunStatus;
  attempts: number;
  step: string;
  result: string | null;
  leaseUntil: string | null;
  createdAt: string;
  updatedAt: string;
  goal: string;
  handler: string;
  /** The revision of the automation now, not of the run */
  currentRevision: number;
  enabled: number;
  retired: number;
  availableAt: string | null;
  dispatchedAt: string | null;
  revision: number;
  control: ControlState;
  controller: string | null;
  controlUntil: string | null;
  epoch: number;
  alert: string | null;
  progressAt: string;
  loginState: "waiting" | "verified" | "deferred" | null;
}

export interface EventRow {
  seq: number;
  at: string;
  attempt: number;
  kind: "status" | "step" | "browser" | "control" | "health";
  code: string;
  outcome: StepOutcome | "reached" | null;
  actor: Actor;
  deadlineAt: string | null;
  sessionId: string | null;
  tabId: string | null;
  parentTabId: string | null;
  origin: string | null;
  label: string | null;
}

export interface TabView {
  id: string;
  parentId: string | null;
  /** Null when the tab is not on the reviewed site */
  origin: string | null;
  label: string | null;
  /** The page Toro acts on */
  acting: boolean;
  openedAt: string;
}
export interface SessionView {
  id: string;
  contextId: string;
  attempt: number;
  phase: string;
  origin: string;
  openedAt: string;
  closedAt: string | null;
  endReason: "closed" | "disconnected" | "orphaned" | null;
  tabs: TabView[];
}

/** What only this process knows. */
export interface Surroundings {
  now: number;
  deadlines: Deadlines;
  /** This process is executing the run */
  working: boolean;
  heartbeatAt: string | null;
  /** The browser the run has open now */
  session: SessionView | null;
  /** Its page can be shown and handed over */
  reachable: boolean;
  watchable: boolean;
  /** The last browser of the run ended by itself */
  browserLost: boolean;
  /** Why a run that waits for a browser cannot have it */
  browserWait: "profile_lock" | "browser_slot";
  /** Another run occupies the worker */
  otherRunning: boolean;
  /** Digest of the phone or web session that asks */
  client: string | null;
  link: string | null;
  request: string | null;
  usesBrowser: boolean;
}

export interface Fact { code: string; label: string; at: string; ref: string }

export interface RunCard {
  id: string;
  automationId: string;
  goal: string;
  mode: "preview" | "live";
  browser: boolean;
  /** The task owner surface handles its own login, including when that surface is temporarily unavailable. */
  task: boolean;
  /** Send it back with every control */
  revision: number;
  seq: number;
  status: RunStatus;
  state: RunState;
  stateLabel: string;
  /** What only the owner can do now */
  need: { kind: Need; label: string } | null;
  wait: { reason: Wait; label: string; since: string; until: string | null } | null;
  step: (Fact & { deadlineAt: string | null }) | null;
  page: { origin: string | null; label: string | null } | null;
  health: { worker: "ok" | "idle" | "lost"; heartbeatAt: string | null; browser: "none" | "connected" | "lost" };
  control: { state: ControlState; label: string | null; mine: boolean; until: string | null };
  allowed: (ControlAction | "watch")[];
  progressAt: string;
  createdAt: string;
  updatedAt: string;
  attempts: number;
  result: { outcome: "success" | "failure" | "cancelled" | "unverified"; code: string | null; label: string; partial: boolean } | null;
  link: string | null;
  /** The owner's page of the request behind this run: there he answers, approves and pays. Null = it has none. */
  request: string | null;
}

export interface Budget {
  mode: string | null;
  /** Navigation calls and reviews are parts of the model calls and share their limit */
  items: { id: string; label: string; used: number | null; limit: number | null }[];
  stop: string | null;
  extensions: number;
}

export interface RunDetail extends RunCard {
  summary: string;
  activity: {
    objective: string;
    verified: Fact[];
    attempted: Fact | null;
    next: Fact | null;
    reason: string | null;
    question: string | null;
    advice: string | null;
  };
  elapsedMs: number;
  waitedMs: number;
  /** Null = no AI has been used. "unknown" = the count could not be read. */
  budget: Budget | null | "unknown";
  sessions: SessionView[];
  timeline: {
    seq: number;
    ref: string;
    at: string;
    attempt: number;
    kind: EventRow["kind"];
    code: string;
    outcome: EventRow["outcome"];
    outcomeLabel: string | null;
    actor: Actor;
    actorLabel: string;
    text: string;
    sessionId: string | null;
    tabId: string | null;
    parentTabId: string | null;
  }[];
}

const TERMINAL: readonly RunStatus[] = ["failed", "cancelled", "succeeded", "rejected", "expired"];
export const isActive = (status: RunStatus): boolean => status !== "uncertain" && !TERMINAL.includes(status);

/** Looking and moving around. Everything else may have had an effect if its outcome is missing. */
const READ_ONLY =
  /(^|_)(snapshot|read|reading|scroll|wait|navigate|open|opening|search|find|retrieve|download|validate|review|reconciling|close|request_login|teach|heartbeat)(_|$)/;
/** Nobody watches the page while one of these is in progress. */
export const SENSITIVE_STEP = /(^|_)(login|signin|mfa|otp|password|pay|payment|checkout|card)(_|$)/;

const usesModel = (code: string, actor: Actor): boolean =>
  actor === "agent" && /^(model|agent|planner|review)/.test(code) && !/download/.test(code);

export function deadlineOf(code: string, actor: Actor, limits: Deadlines): number {
  if (/download/.test(code)) return limits.download;
  if (usesModel(code, actor)) return limits.model;
  return code.startsWith("browser_") ? limits.page : limits.step;
}

const NEEDS: Record<string, Need> = {
  needs_details: "information", needs_choice: "information", needs_approval: "approval", needs_payment: "payment",
  needs_takeover: "takeover", needs_review: "review",
};
const NEED_LABELS: Record<Need, string> = {
  teach: "In attesa della tua dimostrazione",
  login: "Serve il tuo accesso",
  approval: "Serve la tua conferma",
  information: "Manca un'informazione",
  payment: "Il pagamento tocca a te",
  takeover: "Serve che tu prenda il controllo",
  review: "Da controllare",
};
const CONTROL_LABELS: Record<ControlState, string | null> = {
  toro: null,
  pause_requested: "Pausa richiesta: Toro si ferma al prossimo punto sicuro",
  paused: "In pausa",
  takeover_requested: "Controllo richiesto: Toro finisce l'azione in corso",
  owner: "Il controllo è tuo",
  returning: "Verifiche prima di riprendere",
};

const time = (iso: string) => Date.parse(iso);
const steps = (events: EventRow[], attempt?: number) =>
  events.filter((event) => event.kind === "step" && (attempt === undefined || event.attempt === attempt));
const fact = ({ code, at, seq }: EventRow): Fact => ({ code, label: stepLabel(code), at, ref: `E${seq}` });

/** An action without an outcome that may have reached the site. */
function openEffect(events: EventRow[]): EventRow | null {
  const settled = new Set<string>();
  for (const event of steps(events).reverse()) {
    if (event.outcome === "verified" || event.outcome === "blocked") settled.add(event.code);
    else if (event.outcome === "attempted" && !settled.has(event.code) && !READ_ONLY.test(event.code)) return event;
  }
  return null;
}

/** The same action failed three times in a row with nothing verified in between. */
function isLooping(events: EventRow[]): boolean {
  let code: string | undefined;
  let failures = 0;
  for (const event of [...events].reverse()) {
    if (event.outcome === "verified" || event.outcome === "reached") return false;
    if (event.outcome !== "blocked") continue;
    if (code !== undefined && event.code !== code) return false;
    code = event.code;
    if (++failures === 3) return true;
  }
  return false;
}

/** The same rules as the owner's retry in /automations, and nothing whose effect is unknown. */
export function canRetry(row: RunRow, events: EventRow[]): boolean {
  return (row.status === "failed" || row.status === "review") && !row.preview && !row.retired && !!row.enabled &&
    row.runRevision === row.currentRevision && !openEffect(events);
}

export function card(row: RunRow, events: EventRow[], around: Surroundings): RunCard {
  const { now, session } = around;
  const recent = steps(events, row.attempts);
  const last = recent.at(-1) ?? null;
  const paused = row.control === "paused" || (row.status === "review" && row.result === PAUSED_RESULT);
  /** Also after a crash, a failure or a cancellation: the site may have received something */
  const receipt = row.status === "cancelled" && row.result === "owner_recorded_receipt";
  const unverified = row.status === "uncertain" ||
    (!receipt && ["failed", "review", "cancelled", "expired"].includes(row.status) && openEffect(events) !== null);
  // The owner reads a code only if it is one: older runs can hold other text
  const code = isCode(row.result) ? row.result : null;

  // While a step runs, the last one is what the run is doing. Afterwards it is only history.
  const running = row.status === "running";
  const teaching = running && recent.findLast(event => event.code === "teach")?.outcome === "attempted";
  const since = last?.at ?? (events.findLast((event) => event.kind === "status")?.at ?? row.updatedAt);
  const open = last && (last.outcome === "attempted" || last.outcome === "reached") ? last : null;
  const limit = last && open
    ? (last.deadlineAt ? time(last.deadlineAt) - time(last.at) : deadlineOf(last.code, last.actor, around.deadlines))
    : around.deadlines.step;
  const deadlineAt = running && !teaching ? new Date(time(since) + limit).toISOString() : null;

  const lost = running && ((!around.working && now - time(row.updatedAt) > 5_000) ||
    (row.leaseUntil !== null && time(row.leaseUntil) <= now));
  const stalled = deadlineAt !== null && row.control === "toro" && (isLooping(recent) || now > time(deadlineAt));

  const holdsPage = row.control === "owner" || row.control === "returning";
  const need = ((): Need | null => {
    if (teaching) return "teach";
    if (row.status === "waiting_for_login") return row.loginState === "deferred" || row.step === "waiting_for_browser" ? null : "login";
    if (row.status === "waiting_for_approval") {
      return code === "needs_browser" ? null : (code && Object.hasOwn(NEEDS, code) ? NEEDS[code] : "approval");
    }
    return row.status === "review" && !paused ? "review" : null;
  })();

  const wait = ((): RunCard["wait"] => {
    const waits = (reason: Wait, label: string, until: string | null = null) => ({ reason, label, since: row.updatedAt, until });
    if (row.status === "queued") {
      if (!row.enabled && !row.whileDisabled) return waits("automation_paused", "L'automazione è in pausa");
      // A dispatch that was handed over also has a later time, for a redelivery
      if (row.dispatchedAt === null && row.availableAt !== null && time(row.availableAt) > now) {
        return waits("retry", resultLabel(code) ?? "Errore temporaneo", row.availableAt);
      }
      return waits("queue", around.otherRunning ? "Un altro lavoro occupa Toro" : "In partenza");
    }
    if (need) return waits("owner", NEED_LABELS[need]);
    if (row.status === "waiting_for_login" || row.status === "waiting_for_approval") {
      return waits(around.browserWait, around.browserWait === "profile_lock"
        ? "Un altro lavoro usa lo stesso account" : "Il browser è impegnato con un altro lavoro");
    }
    if (paused || holdsPage) return { reason: "owner", label: CONTROL_LABELS[holdsPage ? row.control : "paused"]!, since, until: row.controlUntil };
    if (!running || !open || open.outcome !== "attempted") return null;
    const model = usesModel(open.code, open.actor);
    return { reason: model ? "model" : "site", label: stepLabel(open.code), since: open.at, until: deadlineAt };
  })();

  const state = ((): RunState => {
    if (unverified) return "unverified";
    if (!isActive(row.status)) return "finished";
    if (holdsPage) return "owner";
    if (paused) return "paused";
    if (need) return "owner";
    if (wait?.reason === "retry") return "retry";
    if (row.status !== "running") return "queued";
    if (stalled) return "stalled";
    return wait?.reason === "model" ? "waiting_model" : wait?.reason === "site" ? "waiting_site" : "running";
  })();

  const evidence = steps(events).some((event) => event.outcome === "verified");
  const result = ((): RunCard["result"] => {
    if (isActive(row.status)) return null;
    const outcome = row.status === "succeeded" ? "success" : unverified ? "unverified"
      : row.status === "failed" ? "failure" : "cancelled";
    // Only what went wrong needs a reason
    const label = [unverified ? statusLabel("uncertain") : statusLabel(row.status),
      outcome === "success" || (row.status === "cancelled" && !receipt) ? null : resultLabel(code)]
      .filter(Boolean).join(". ");
    return { outcome, code, label, partial: receipt || (outcome !== "success" && evidence) };
  })();

  const mine = row.controller !== null && row.controller === around.client;
  const allowed = ((): RunCard["allowed"] => {
    if (row.status === "review" || row.status === "failed") {
      const retry = canRetry(row, events);
      const actions: RunCard["allowed"] = retry ? [paused ? "resume" : "retry"] : [];
      return row.status === "review" ? [...actions, "cancel"] : actions;
    }
    if (!isActive(row.status)) return [];
    const watch: RunCard["allowed"] = around.watchable && !holdsPage ? ["watch"] : [];
    // The stream only shows the page. Semantic teaching actions go through Teaching.control.
    if (teaching) return ["cancel", ...watch];
    const takeover: RunCard["allowed"] = running && around.reachable ? ["takeover"] : [];
    if (row.status !== "queued" && !running) return ["cancel", ...watch];
    switch (row.control) {
      case "toro": return ["pause", ...takeover, "cancel", ...watch];
      case "pause_requested": return ["resume", ...takeover, "cancel", ...watch];
      case "paused": return ["resume", ...takeover, "cancel", ...watch];
      case "takeover_requested":
      case "owner": return mine ? ["return", "cancel"] : ["cancel"];
      case "returning": return ["cancel"];
    }
  })();

  const acting = session?.tabs.find((tab) => tab.acting);
  return {
    id: row.id,
    automationId: row.automationId,
    goal: row.goal,
    mode: row.preview ? "preview" : "live",
    browser: around.usesBrowser || session !== null,
    task: row.handler === "browser_task",
    revision: row.revision,
    seq: events.at(-1)?.seq ?? 0,
    status: row.status,
    state,
    stateLabel: {
      queued: "In coda",
      running: "In corso",
      waiting_site: "Attesa del sito",
      waiting_model: "Attesa del modello",
      owner: holdsPage ? CONTROL_LABELS[row.control]! : need ? NEED_LABELS[need] : "Tocca a te",
      paused: "In pausa",
      retry: "Nuovo tentativo programmato",
      stalled: "Bloccato",
      unverified: "Esito non verificato",
      finished: statusLabel(row.status),
    }[state],
    need: need && {
      kind: need,
      label: need === "review" ? resultLabel(code) ?? NEED_LABELS.review : NEED_LABELS[need],
    },
    wait,
    step: running && last ? { ...fact(last), deadlineAt } : row.step ? {
      ...(recent.findLast((event) => event.code === row.step) ? fact(recent.findLast((event) => event.code === row.step)!)
        : { code: isCode(row.step) ? row.step : "step", label: stepLabel(row.step), at: row.updatedAt, ref: "" }),
      deadlineAt: null,
    } : null,
    page: session ? { origin: acting ? acting.origin : session.origin, label: acting?.label ?? null } : null,
    health: {
      worker: lost ? "lost" : running ? "ok" : "idle",
      heartbeatAt: around.heartbeatAt,
      browser: session ? "connected" : around.browserLost && isActive(row.status) ? "lost" : "none",
    },
    control: { state: row.control, label: CONTROL_LABELS[row.control], mine, until: row.controlUntil },
    allowed,
    progressAt: row.progressAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    attempts: row.attempts,
    result,
    link: around.link,
    request: teaching && around.link ? new URL("/procedure", around.link).href : around.request,
  };
}

/** Waiting = the queue, a retry, the owner or a pause. A step in progress is work. */
function waited(row: RunRow, events: EventRow[], now: number): number {
  let total = 0;
  let from: number | null = null;
  let status: string = "queued";
  let control: string = "toro";
  let teaching = false;
  for (const event of events) {
    if (event.kind === "status") {
      status = event.code;
      teaching = false;
    } else if (event.kind === "step" && event.code === "teach") teaching = event.outcome === "attempted";
    else if (event.kind === "control") {
      if (event.code === "paused" || event.code === "owner") control = "held";
      else if (["resumed", "hold_expired", "resume_refused", "controller_lost"].includes(event.code)) control = "toro";
    } else continue;
    const waits = isActive(status as RunStatus) && (teaching || status !== "running" || control === "held");
    if (waits && from === null) from = time(event.at);
    else if (!waits && from !== null) {
      total += time(event.at) - from;
      from = null;
    }
  }
  return Math.max(0, from === null ? total : total + now - from);
}

function adviceFor(view: RunCard): string | null {
  if (view.need?.kind === "teach") return "Apri le procedure per registrare i passaggi, metterli in pausa o restituire il controllo a Toro.";
  if (view.task && view.need && !view.request) return "La pagina delle richieste non è disponibile. Controlla la configurazione di Toro.";
  if (!view.task && view.need?.kind === "approval") return "Controlla la proposta su Telegram prima di confermare.";
  if (view.health.worker === "lost") return "Toro riprova da solo quando scade il tempo del lavoro interrotto.";
  if (view.state === "stalled") {
    return view.allowed.includes("takeover") ? "Guarda la pagina, metti in pausa o prendi il controllo. L'azione in corso non viene ripetuta."
      : "Metti in pausa o annulla. L'azione in corso non viene ripetuta.";
  }
  if (view.state === "unverified") return "Controlla sul sito se la richiesta è arrivata. Toro non la ripete.";
  return null;
}

export function detail(
  row: RunRow, events: EventRow[], around: Surroundings, sessions: SessionView[], budget: RunDetail["budget"],
): RunDetail {
  const view = card(row, events, around);
  const all = steps(events);
  const verified: Fact[] = [];
  for (const event of [...all].reverse()) {
    if (event.outcome === "verified" && !verified.some((item) => item.code === event.code)) verified.push(fact(event));
    if (verified.length === 5) break;
  }
  verified.reverse();
  const attempted = all.findLast((event) => event.outcome === "attempted") ?? null;
  // A proposal is the next step only until something is done about it
  const proposed = all.findLast((event) => event.outcome === "proposed") ?? null;
  const next = proposed && isActive(row.status) &&
    !all.some((event) => event.seq > proposed.seq && event.code === proposed.code) ? fact(proposed) : null;
  const settled = all.findLast((event) => event.outcome === "verified" || event.outcome === "blocked");
  const reason = !next || !settled ? null
    : settled.outcome === "verified" ? `${stepLabel(settled.code)}: verificato` : `${stepLabel(settled.code)}: non riuscito`;
  const question = view.need?.label ?? null;
  const advice = adviceFor(view);

  const sentences = [
    verified.length ? `Verificato: ${verified.map((item) => item.label).join(", ")}.` : null,
    view.result ? `${view.result.label}.` : null,
    view.result?.partial && view.result.code !== "owner_recorded_receipt"
      ? "Alcuni passaggi sono riusciti. Controlla le verifiche nella cronologia." : null,
    !view.result && view.step && row.status === "running" ? `In corso: ${view.step.label}.` : null,
    next ? `Prossimo passo: ${next.label}.` : null,
    question ? `${question}.` : null,
    !view.result && !question && view.wait && row.status !== "running" ? `${view.wait.label}.` : null,
  ];
  const finished = isActive(row.status) ? null : time(row.updatedAt);
  return {
    ...view,
    summary: sentences.filter(Boolean).join(" ") || `${view.stateLabel}.`,
    activity: {
      objective: view.goal, verified, attempted: attempted && fact(attempted), next, reason, question, advice,
    },
    elapsedMs: Math.max(0, (finished ?? around.now) - time(row.createdAt)),
    waitedMs: waited(row, events, finished ?? around.now),
    budget,
    sessions,
    timeline: events.slice(-100).map((event) => ({
      seq: event.seq,
      ref: `E${event.seq}`,
      at: event.at,
      attempt: event.attempt,
      kind: event.kind,
      code: event.code,
      outcome: event.outcome,
      outcomeLabel: event.outcome && OUTCOMES[event.outcome],
      actor: event.actor,
      actorLabel: ACTORS[event.actor],
      text: [
        event.kind === "step" ? stepLabel(event.code)
          : event.kind === "status" ? statusLabel(event.code as RunStatus) ?? "Aggiornamento" : eventLabel(event.code),
        event.label ?? event.origin,
      ].filter(Boolean).join(" · "),
      sessionId: event.sessionId,
      tabId: event.tabId,
      parentTabId: event.parentTabId,
    })),
  };
}

const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

/** Only known counters pass. Whatever else the usage hook returns stays on the server. */
export function budgetView(usage: unknown): Budget | null {
  if (!usage || typeof usage !== "object") return null;
  const value = usage as Record<string, unknown>;
  const limits = (value.limits ?? {}) as Record<string, unknown>;
  const mode = value.mode === "discovery" ? "Esplorazione" : value.mode === "repair" ? "Riparazione" : null;
  return {
    mode,
    items: [
      ["models", "Chiamate al modello"], ["navigationCalls", "Di cui per navigare"], ["reviews", "Di cui per controllare"],
      ["tools", "Azioni nel browser"], ["activeMs", "Tempo attivo"], ["tokens", "Token"],
    ].map(([id, label]) => ({ id, label, used: count(value[id]), limit: count(limits[id]) })),
    stop: isCode(value.stop) ? resultLabel(`navigation_${value.stop}`) : null,
    extensions: Array.isArray(value.extensions) ? value.extensions.length : 0,
  };
}
