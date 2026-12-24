import crypto from "node:crypto";
import { escapeRichHtml } from "../bot/rich.js";
import { clip } from "../utils/text.js";

export type JobKind = "brain" | "codex" | "triage" | "email" | "automation";
export type JobStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface JobStep {
  label: string;
  status: "running" | "done" | "failed";
  startedAt: number;
  finishedAt?: number;
  detail?: string;
}

export interface JobMeta {
  chatId?: string;
  projectSlug?: string;
  sessionId?: string;
  conversationId?: string;
}

export interface TrackedJob {
  id: string;
  kind: JobKind;
  title: string;
  status: JobStatus;
  phase: string;
  steps: JobStep[];
  startedAt: number;
  phaseStartedAt: number;
  updatedAt: number;
  finishedAt?: number;
  summary?: string;
  error?: string;
  meta?: JobMeta;
  canCancel: boolean;
}

export interface StartJobInput {
  id?: string;
  kind: JobKind;
  title: string;
  phase: string;
  status?: "queued" | "running";
  meta?: JobMeta;
  cancel?: () => void;
}

export interface JobHandle {
  readonly id: string;
  setPhase(phase: string, status?: "queued" | "running"): void;
  startStep(label: string): number;
  finishStep(index: number, status: "done" | "failed", detail?: string): void;
  addMilestone(label: string, status?: "done" | "failed", detail?: string): void;
  setCancel(fn: (() => void) | null): void;
  setMeta(patch: Partial<JobMeta>): void;
  complete(summary?: string): void;
  fail(error: string): void;
  cancel(reason?: string): void;
  isFinished(): boolean;
}

export interface PendingTriageWindowSummary {
  projectSlug: string;
  chatTitle: string;
  platform?: string;
  messageCount: number;
  nextCheckAt: string | null;
}

export interface PendingApprovalSummary {
  id: string;
  actionType: string;
  previewText: string;
  expiresAt?: string;
}

const ACTION_TYPE_LABEL: Record<string, string> = {
  send_telegram_message: "Telegram Reply",
  send_whatsapp_message: "WhatsApp Reply",
  send_email: "Send Email",
  start_t3_thread: "Start T3",
  continue_t3_thread: "Continue in T3",
  start_codex_session: "Run Codex",
  continue_codex_session: "Resume Codex",
  save_memory: "Save Memory",
  create_reminder: "Set Reminder",
  create_goal: "Create Goal",
  external_mcp_tool: "External MCP Tool",
};

export function formatActionTypeLabel(actionType: string): string {
  return ACTION_TYPE_LABEL[actionType] ?? actionType;
}

export interface RunChange {
  runId: string;
  /** What an owner's control must name: it grows whenever the allowed controls may have changed */
  revision: number;
  /** Position in the ledger, over all runs */
  seq: number;
}

/**
 * Durable automation runs, also while no worker holds them. The tracker only knows what this process
 * is executing; the run supervisor attaches itself here so that the jobs list and its live updates
 * can show the rest.
 */
export interface RunSource {
  snapshot(): unknown;
  cursor(): number;
  /** `reset` = some changes are no longer known, so the reader must load the snapshot again */
  since(cursor: number): { reset: boolean; cursor: number; changes: RunChange[] };
  onChange(listener: () => void): () => void;
  /** Null for an unknown run */
  job(id: string): TrackedJob | null;
  cancel(id: string): void;
}

interface InternalJob {
  data: TrackedJob;
  cancelFn: (() => void) | null;
  finish: (status: "completed" | "failed" | "cancelled", opts?: { summary?: string; error?: string }) => void;
}

const MAX_STEPS_PER_JOB = 12;
const MAX_RECENT_JOBS = 20;
const SINGLE_LINE = { whitespace: "collapse" } as const;

const KIND_ICON: Record<JobKind, string> = {
  brain: "🧠",
  codex: "🤖",
  triage: "🔍",
  email: "📧",
  automation: "⏱",
};

function shortJobId(): string {
  return `job_${crypto.randomBytes(3).toString("hex")}`;
}

export function formatDuration(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  if (mins < 60) {
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

/** The Jobs table only has room for a one-line summary. */
export function jobsApprovalPreview(text: string): string {
  return clip(text.replace(/\n+/g, " · "), 75, SINGLE_LINE);
}

function cloneJob(job: TrackedJob): TrackedJob {
  return {
    ...job,
    steps: job.steps.map((s) => ({ ...s })),
    meta: job.meta ? { ...job.meta } : undefined,
  };
}

/**
 * In-memory registry of active and recently finished Toro work (brain turns,
 * Codex workers, smart triage runs, email syncs, automations). Powers `/jobs`, `/cancel`,
 * and `GET /api/jobs` so the user can always see what Toro is doing.
 */
export class JobTrackerService {
  private readonly active = new Map<string, InternalJob>();
  private readonly recent: TrackedJob[] = [];
  private readonly listeners = new Set<() => void>();
  private source?: RunSource;

  /** The durable runs, when supervision is on. */
  get runs(): RunSource | undefined {
    return this.source;
  }

  attachRuns(source: RunSource): () => void {
    this.source = source;
    return () => {
      if (this.source === source) this.source = undefined;
    };
  }

  /** Subscribes to job lifecycle updates (used to keep the live ⚙️ Jobs dashboard in sync). */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // never let a listener break job tracking
      }
    }
  }

  startJob(input: StartJobInput): JobHandle {
    const now = Date.now();
    let id = input.id?.trim();
    if (!id) {
      do {
        id = shortJobId();
      } while (this.active.has(id));
    }
    const finish = (status: "completed" | "failed" | "cancelled", opts?: { summary?: string; error?: string }) => {
      if (!isActive()) return;
      const doneAt = Date.now();
      for (const s of internal.data.steps) {
        if (s.status === "running") {
          s.status = status === "completed" ? "done" : "failed";
          s.finishedAt = doneAt;
        }
      }
      internal.data.status = status;
      internal.data.updatedAt = doneAt;
      internal.data.finishedAt = doneAt;
      internal.data.canCancel = false;
      internal.cancelFn = null;
      if (opts?.summary) internal.data.summary = clip(opts.summary, 160, SINGLE_LINE);
      if (opts?.error) internal.data.error = clip(opts.error, 200, SINGLE_LINE);
      if (status === "completed") internal.data.phase = "Done";
      else if (status === "cancelled") internal.data.phase = "Cancelled";
      else internal.data.phase = "Failed";

      this.active.delete(id);
      this.recent.unshift(cloneJob(internal.data));
      if (this.recent.length > MAX_RECENT_JOBS) {
        this.recent.length = MAX_RECENT_JOBS;
      }
      this.emitChange();
    };
    const internal: InternalJob = {
      data: {
        id,
        kind: input.kind,
        title: clip(input.title, 100, SINGLE_LINE),
        status: input.status ?? "running",
        phase: clip(input.phase, 140, SINGLE_LINE),
        steps: [],
        startedAt: now,
        phaseStartedAt: now,
        updatedAt: now,
        meta: input.meta ? { ...input.meta } : undefined,
        canCancel: Boolean(input.cancel),
      },
      cancelFn: input.cancel ?? null,
      finish,
    };

    const isActive = () => this.active.get(id) === internal;
    this.active.set(id, internal);
    this.emitChange();

    // Handles outlive their positions in the rolling history.
    let firstStep = 0;
    const appendStep = (step: JobStep) => {
      const { steps } = internal.data;
      const handle = firstStep + steps.length;
      steps.push(step);
      if (steps.length > MAX_STEPS_PER_JOB) {
        steps.shift();
        firstStep++;
      }
      internal.data.updatedAt = step.startedAt;
      this.emitChange();
      return handle;
    };

    return {
      id,
      setPhase: (phase, status) => {
        if (!isActive()) return;
        const ts = Date.now();
        const nextPhase = clip(phase, 140, SINGLE_LINE);
        const changed = nextPhase !== internal.data.phase || (status !== undefined && status !== internal.data.status);
        if (nextPhase !== internal.data.phase) {
          internal.data.phase = nextPhase;
          internal.data.phaseStartedAt = ts;
        }
        if (status) internal.data.status = status;
        internal.data.updatedAt = ts;
        if (changed) this.emitChange();
      },
      startStep: (label) => {
        if (!isActive()) return -1;
        return appendStep({ label: clip(label, 120, SINGLE_LINE), status: "running", startedAt: Date.now() });
      },
      finishStep: (index, status, detail) => {
        if (!isActive()) return;
        const step = internal.data.steps[index - firstStep];
        if (!step) return;
        step.status = status;
        step.finishedAt = Date.now();
        if (detail) step.detail = clip(detail, 120, SINGLE_LINE);
        internal.data.updatedAt = step.finishedAt;
        this.emitChange();
      },
      addMilestone: (label, status = "done", detail) => {
        if (!isActive()) return;
        const ts = Date.now();
        appendStep({
          label: clip(label, 120, SINGLE_LINE),
          status,
          startedAt: ts,
          finishedAt: ts,
          ...(detail ? { detail: clip(detail, 120, SINGLE_LINE) } : {}),
        });
      },
      setCancel: (fn) => {
        if (!isActive()) return;
        const nextCanCancel = Boolean(fn);
        const changed = nextCanCancel !== internal.data.canCancel;
        internal.cancelFn = fn;
        internal.data.canCancel = nextCanCancel;
        if (changed) {
          internal.data.updatedAt = Date.now();
          this.emitChange();
        }
      },
      setMeta: (patch) => {
        if (!isActive()) return;
        internal.data.meta = { ...(internal.data.meta ?? {}), ...patch };
      },
      complete: (summary) => finish("completed", { summary }),
      fail: (error) => finish("failed", { error }),
      cancel: (reason) => finish("cancelled", { error: reason }),
      isFinished: () => !isActive(),
    };
  }

  listActive(): TrackedJob[] {
    return [...this.active.values()]
      .map((entry) => cloneJob(entry.data))
      .sort((a, b) => a.startedAt - b.startedAt);
  }

  listRecent(limit: number = 6): TrackedJob[] {
    return this.recent.slice(0, Math.max(0, limit)).map(cloneJob);
  }

  getJob(id: string): TrackedJob | null {
    const active = this.active.get(id);
    if (active) return cloneJob(active.data);
    // The ledger is newer than the last thing this process did for the run
    const run = this.source?.job(id);
    if (run) return run;
    const recent = this.recent.find((j) => j.id === id);
    return recent ? cloneJob(recent) : null;
  }

  cancelJob(id: string): { ok: boolean; job?: TrackedJob; reason?: string } {
    const entry = this.active.get(id);
    if (!entry) {
      // A run that waits, for example for a sign-in, is not executing here but can still be stopped
      if (this.source?.job(id)?.canCancel) {
        try {
          this.source.cancel(id);
        } catch (err) {
          return { ok: false, reason: err instanceof Error ? err.message : String(err) };
        }
        return { ok: true, job: this.getJob(id) ?? undefined };
      }
      const recent = this.recent.find((j) => j.id === id);
      if (recent) {
        return { ok: false, job: cloneJob(recent), reason: `Job ${id} already ${recent.status}.` };
      }
      return { ok: false, reason: `Job not found: ${id}` };
    }
    if (!entry.cancelFn) {
      return { ok: false, job: cloneJob(entry.data), reason: `Job ${id} cannot be cancelled.` };
    }

    const cancelFn = entry.cancelFn;
    const prevPhase = entry.data.phase;
    entry.cancelFn = null;
    entry.data.canCancel = false;
    entry.data.phase = "Cancelling…";
    entry.data.updatedAt = Date.now();

    try {
      cancelFn();
    } catch (err) {
      if (this.active.get(id) === entry) {
        entry.cancelFn = cancelFn;
        entry.data.canCancel = true;
        entry.data.phase = prevPhase;
        entry.data.updatedAt = Date.now();
      }
      return {
        ok: false,
        job: cloneJob(entry.data),
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    // If the cancel callback did not synchronously finalize the job, finalize it now.
    if (this.active.get(id) === entry) {
      entry.finish("cancelled");
    }

    return { ok: true, job: this.getJob(id) ?? cloneJob(entry.data) };
  }
}

/**
 * Renders the `/jobs` report as Telegram rich HTML: headings per section, a
 * collapsible step checklist per active job, pending approvals, and tables for triage and history.
 */
export function formatJobsReport(input: {
  active: TrackedJob[];
  recent: TrackedJob[];
  pendingTriageWindows?: PendingTriageWindowSummary[];
  pendingActions?: PendingApprovalSummary[];
  pendingApprovalsCount?: number;
  activeProjectSlug?: string | null;
  now?: number;
}): string {
  const now = input.now ?? Date.now();
  const pendingWindows = input.pendingTriageWindows ?? [];
  const pendingList = input.pendingActions ?? [];
  const pendingApprovals = input.pendingApprovalsCount ?? pendingList.length;
  const esc = escapeRichHtml;

  const blocks: string[] = ["<h3>⚙️ Toro activity</h3>"];
  if (input.activeProjectSlug) {
    blocks.push(
      `<p>📂 <b>Project mode:</b> <code>${esc(input.activeProjectSlug)}</code> · /project status · /exit to leave</p>`
    );
  }

  if (input.active.length === 0) {
    blocks.push("<p>All clear — no active jobs running right now.</p>");
  } else {
    blocks.push(`<h4>Active · ${input.active.length}</h4>`);
    for (const job of input.active) {
      const icon = KIND_ICON[job.kind] ?? "⚙️";
      const phaseElapsed = now - job.phaseStartedAt;
      const phaseSuffix = phaseElapsed >= 3000 ? ` <i>(${formatDuration(phaseElapsed)})</i>` : "";
      const stateTag = job.status === "queued" ? " <i>(queued)</i>" : "";
      blocks.push(
        `<p>${icon} <b>${esc(clip(job.title, 120, SINGLE_LINE))}</b>${stateTag}<br>` +
          `<code>${esc(job.id)}</code> · ${formatDuration(now - job.startedAt)}<br>` +
          `↳ ${esc(job.phase)}${phaseSuffix}</p>`
      );

      const finished = job.steps.filter((step) => step.status !== "running");
      if (finished.length > 0) {
        const failed = finished.filter((step) => step.status === "failed").length;
        const items = finished.map((step) => {
          const dur =
            step.finishedAt && step.finishedAt - step.startedAt >= 1000
              ? ` <i>(${formatDuration(step.finishedAt - step.startedAt)})</i>`
              : "";
          const det = step.detail ? ` — ${esc(clip(step.detail, 100, SINGLE_LINE))}` : "";
          return step.status === "done"
            ? `<li><input type="checkbox" checked>${esc(step.label)}${dur}${det}</li>`
            : `<li>❌ ${esc(step.label)}${dur}${det}</li>`;
        });
        const count = `${finished.length} step${finished.length === 1 ? "" : "s"}`;
        const summary = failed > 0 ? `${count} · ${failed} failed` : `${count} done`;
        // Failures stay unfolded so they are seen without a tap.
        blocks.push(
          `<details${failed > 0 ? " open" : ""}><summary>${summary}</summary><ul>${items.join("")}</ul></details>`
        );
      }
    }
  }

  if (pendingList.length > 0) {
    const shownPending = pendingList.slice(0, 6);
    blocks.push(`<h4>⏳ Pending approval · ${pendingApprovals}</h4>`);
    const rows = shownPending.map((act, idx) => {
      const label = formatActionTypeLabel(act.actionType);
      const preview = jobsApprovalPreview(act.previewText);
      return `<tr><td>${idx + 1}</td><td><b>${esc(label)}</b></td><td>${esc(preview)}</td></tr>`;
    });
    blocks.push(
      `<table compact><tr><th>#</th><th>Action</th><th>Details</th></tr>${rows.join("")}</table>`
    );
    if (pendingApprovals > shownPending.length) {
      blocks.push(`<p><i>…and ${pendingApprovals - shownPending.length} more (/pending)</i></p>`);
    }
  }

  if (pendingWindows.length > 0) {
    blocks.push(`<h4>Waiting for triage · ${pendingWindows.length}</h4>`);
    const rows = pendingWindows.map((w) => {
      let timing = "soon";
      if (w.nextCheckAt) {
        const remaining = Date.parse(w.nextCheckAt) - now;
        timing = remaining > 0 ? `in ${formatDuration(remaining)}` : "due now";
      }
      const plat = w.platform ? `${esc(w.platform)} · ` : "";
      return (
        `<tr><td><b>${esc(w.projectSlug)}</b></td><td>${plat}${esc(clip(w.chatTitle, 40, SINGLE_LINE))}</td>` +
        `<td align="right">${w.messageCount}</td><td align="right">${timing}</td></tr>`
      );
    });
    blocks.push(
      `<table compact><tr><th>Project</th><th>Chat</th><th align="right">Msgs</th><th align="right">Check</th></tr>${rows.join("")}</table>`
    );
  }

  if (input.recent.length > 0) {
    const shown = input.recent.slice(0, 5);
    blocks.push(`<h4>Recently finished · ${shown.length}</h4>`);
    const rows = shown.map((job) => {
      // An automation that ended without finishing its work says what it waits for.
      const held = job.kind === "automation" && job.status === "completed" ? job.summary : undefined;
      const mark = held ? "⏸" : job.status === "completed" ? "✅" : job.status === "cancelled" ? "⏹" : "❌";
      const dur = job.finishedAt ? formatDuration(job.finishedAt - job.startedAt) : "?";
      const ago = job.finishedAt ? `${formatDuration(now - job.finishedAt)} ago` : "";
      const note =
        job.status === "failed" && job.error
          ? ` — <i>${esc(clip(job.error, 80, SINGLE_LINE))}</i>`
          : job.status === "cancelled"
            ? " — <i>cancelled</i>"
            : held
              ? ` — <i>${esc(clip(held, 80, SINGLE_LINE))}</i>`
              : "";
      return (
        `<tr><td>${mark}</td><td>${esc(clip(job.title, 60, SINGLE_LINE))}${note}</td>` +
        `<td align="right">${dur}</td><td align="right">${ago}</td></tr>`
      );
    });
    blocks.push(
      `<table compact striped><tr><th></th><th>Job</th><th align="right">Took</th><th align="right">Ended</th></tr>${rows.join("")}</table>`
    );
  }

  const footer: string[] = [];
  if (pendingApprovals > 0 && pendingList.length === 0) {
    footer.push(`${pendingApprovals} pending approval(s) — /pending`);
  }
  if (input.active.some((j) => j.canCancel)) {
    footer.push("Stop a stuck job with <code>/cancel &lt;job_id&gt;</code> or the buttons below.");
  }
  if (footer.length > 0) {
    blocks.push(`<footer>${footer.join(" · ")}</footer>`);
  }

  return blocks.join("");
}
