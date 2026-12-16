import crypto from "node:crypto";

export type JobKind = "brain" | "codex" | "triage" | "email";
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

interface InternalJob {
  data: TrackedJob;
  cancelFn: (() => void) | null;
}

const MAX_STEPS_PER_JOB = 12;
const MAX_RECENT_JOBS = 20;

const KIND_ICON: Record<JobKind, string> = {
  brain: "🧠",
  codex: "🤖",
  triage: "🔍",
  email: "📧",
};

function shortJobId(): string {
  return `job_${crypto.randomBytes(3).toString("hex")}`;
}

export function formatDuration(ms: number): string {
  const safe = Math.max(0, Math.floor(ms / 1000));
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

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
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
 * Codex workers, smart triage runs, email syncs). Powers `/jobs`, `/cancel`,
 * and `GET /api/jobs` so the user can always see what Toro is doing.
 */
export class JobTrackerService {
  private readonly active = new Map<string, InternalJob>();
  private readonly recent: TrackedJob[] = [];

  startJob(input: StartJobInput): JobHandle {
    const now = Date.now();
    const id = input.id?.trim() || shortJobId();
    const internal: InternalJob = {
      data: {
        id,
        kind: input.kind,
        title: clip(input.title, 100),
        status: input.status ?? "running",
        phase: clip(input.phase, 140),
        steps: [],
        startedAt: now,
        phaseStartedAt: now,
        updatedAt: now,
        meta: input.meta ? { ...input.meta } : undefined,
        canCancel: Boolean(input.cancel),
      },
      cancelFn: input.cancel ?? null,
    };

    this.active.set(id, internal);

    const isActive = () => this.active.get(id) === internal;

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
      if (opts?.summary) internal.data.summary = clip(opts.summary, 160);
      if (opts?.error) internal.data.error = clip(opts.error, 200);
      if (status === "completed") internal.data.phase = "Done";
      else if (status === "cancelled") internal.data.phase = "Cancelled";
      else internal.data.phase = "Failed";

      this.active.delete(id);
      this.recent.unshift(cloneJob(internal.data));
      if (this.recent.length > MAX_RECENT_JOBS) {
        this.recent.length = MAX_RECENT_JOBS;
      }
    };

    return {
      id,
      setPhase: (phase, status) => {
        if (!isActive()) return;
        const ts = Date.now();
        const nextPhase = clip(phase, 140);
        if (nextPhase !== internal.data.phase) {
          internal.data.phase = nextPhase;
          internal.data.phaseStartedAt = ts;
        }
        if (status) internal.data.status = status;
        internal.data.updatedAt = ts;
      },
      startStep: (label) => {
        if (!isActive()) return -1;
        const ts = Date.now();
        internal.data.steps.push({
          label: clip(label, 120),
          status: "running",
          startedAt: ts,
        });
        if (internal.data.steps.length > MAX_STEPS_PER_JOB) {
          internal.data.steps.splice(0, internal.data.steps.length - MAX_STEPS_PER_JOB);
        }
        internal.data.updatedAt = ts;
        return internal.data.steps.length - 1;
      },
      finishStep: (index, status, detail) => {
        if (!isActive()) return;
        const step = internal.data.steps[index];
        if (!step) return;
        step.status = status;
        step.finishedAt = Date.now();
        if (detail) step.detail = clip(detail, 120);
        internal.data.updatedAt = step.finishedAt;
      },
      addMilestone: (label, status = "done", detail) => {
        if (!isActive()) return;
        const ts = Date.now();
        internal.data.steps.push({
          label: clip(label, 120),
          status,
          startedAt: ts,
          finishedAt: ts,
          ...(detail ? { detail: clip(detail, 120) } : {}),
        });
        if (internal.data.steps.length > MAX_STEPS_PER_JOB) {
          internal.data.steps.splice(0, internal.data.steps.length - MAX_STEPS_PER_JOB);
        }
        internal.data.updatedAt = ts;
      },
      setCancel: (fn) => {
        if (!isActive()) return;
        internal.cancelFn = fn;
        internal.data.canCancel = Boolean(fn);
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
    const recent = this.recent.find((j) => j.id === id);
    return recent ? cloneJob(recent) : null;
  }

  cancelJob(id: string): { ok: boolean; job?: TrackedJob; reason?: string } {
    const entry = this.active.get(id);
    if (!entry) {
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
    entry.cancelFn = null;
    entry.data.canCancel = false;
    entry.data.phase = "Cancelling…";
    entry.data.updatedAt = Date.now();

    try {
      cancelFn();
    } catch (err) {
      return {
        ok: false,
        job: cloneJob(entry.data),
        reason: err instanceof Error ? err.message : String(err),
      };
    }

    // If the cancel callback did not synchronously finalize the job, finalize it now.
    if (this.active.has(id)) {
      const doneAt = Date.now();
      entry.data.status = "cancelled";
      entry.data.phase = "Cancelled";
      entry.data.updatedAt = doneAt;
      entry.data.finishedAt = doneAt;
      this.active.delete(id);
      this.recent.unshift(cloneJob(entry.data));
      if (this.recent.length > MAX_RECENT_JOBS) {
        this.recent.length = MAX_RECENT_JOBS;
      }
    }

    return { ok: true, job: this.getJob(id) ?? cloneJob(entry.data) };
  }
}

export function formatJobsReport(input: {
  active: TrackedJob[];
  recent: TrackedJob[];
  pendingTriageWindows?: PendingTriageWindowSummary[];
  pendingApprovalsCount?: number;
  activeProjectSlug?: string | null;
  now?: number;
}): string {
  const now = input.now ?? Date.now();
  const pendingWindows = input.pendingTriageWindows ?? [];
  const pendingApprovals = input.pendingApprovalsCount ?? 0;

  const sections: string[] = ["### Toro Activity & Jobs"];
  if (input.activeProjectSlug) {
    sections.push(`📂 **Project mode:** \`${input.activeProjectSlug}\` (\`/project\` status · \`/exit\` to leave)`);
  }

  if (input.active.length === 0) {
    sections.push("", "All clear — no active jobs running right now.");
  } else {
    sections.push("", `**Active (${input.active.length}):**`);
    for (const job of input.active) {
      const icon = KIND_ICON[job.kind] ?? "⚙️";
      const total = formatDuration(now - job.startedAt);
      const phaseElapsed = now - job.phaseStartedAt;
      const phaseSuffix = phaseElapsed >= 3000 ? ` (${formatDuration(phaseElapsed)})` : "";
      const stateTag = job.status === "queued" ? " _(queued)_" : "";
      const lines = [
        `${icon} **${job.title}**${stateTag} — \`${job.id}\` · ${total}`,
        `  ↳ ${job.phase}${phaseSuffix}`,
      ];

      const shownSteps = job.steps.slice(-4);
      for (const step of shownSteps) {
        if (step.status === "running") continue;
        const mark = step.status === "done" ? "✓" : "✗";
        const dur =
          step.finishedAt && step.finishedAt - step.startedAt >= 1000
            ? ` (${formatDuration(step.finishedAt - step.startedAt)})`
            : "";
        const det = step.detail ? ` — ${step.detail}` : "";
        lines.push(`  ${mark} ${step.label}${dur}${det}`);
      }
      sections.push(lines.join("\n"));
    }
  }

  if (pendingWindows.length > 0) {
    sections.push("", `**Waiting for triage (${pendingWindows.length}):**`);
    for (const w of pendingWindows) {
      const plat = w.platform ? `${w.platform} · ` : "";
      let timing = "soon";
      if (w.nextCheckAt) {
        const remaining = Date.parse(w.nextCheckAt) - now;
        timing = remaining > 0 ? `in ${formatDuration(remaining)}` : "due now";
      }
      sections.push(
        `- **${w.projectSlug}** ← ${plat}${w.chatTitle} (${w.messageCount} msg, check ${timing})`
      );
    }
  }

  if (input.recent.length > 0) {
    const shown = input.recent.slice(0, 5);
    sections.push("", `**Recently finished (${shown.length}):**`);
    for (const job of shown) {
      const mark = job.status === "completed" ? "✓" : job.status === "cancelled" ? "⏹" : "✗";
      const dur = job.finishedAt ? formatDuration(job.finishedAt - job.startedAt) : "?";
      const ago = job.finishedAt ? `${formatDuration(now - job.finishedAt)} ago` : "";
      const note =
        job.status === "failed" && job.error
          ? ` — ${clip(job.error, 80)}`
          : job.status === "cancelled"
            ? " — cancelled"
            : "";
      sections.push(`- ${mark} ${job.title} (${dur}${ago ? `, ${ago}` : ""})${note}`);
    }
  }

  const footer: string[] = [];
  if (pendingApprovals > 0) {
    footer.push(`${pendingApprovals} pending approval(s) — \`/pending\``);
  }
  if (input.active.some((j) => j.canCancel)) {
    footer.push("Stop a stuck job with `/cancel <job_id>` or the buttons below.");
  }
  if (footer.length > 0) {
    sections.push("", `_${footer.join(" · ")}_`);
  }

  return sections.join("\n");
}
