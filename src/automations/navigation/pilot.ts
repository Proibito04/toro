import type { AppConfig } from "../../config/env.js";
import type { ToroDatabase } from "../../db/client.js";
import type { BrowserSession, Execution, RunStore } from "../contracts.js";
import type { LoginBroker, LoginCallbacks, SessionPhase } from "../login/index.js";
import { recover, type Recovery } from "./agent.js";
import { limits, NavigationBudget, NavigationStop, type Charge, type Mode } from "./budget.js";
import { localNavigator } from "./local.js";
import { siteAccountOf, verifiedAccount } from "./owner.js";
import { Teaching } from "./teaching.js";

type StepOutcome = "proposed" | "attempted" | "verified" | "blocked";
interface Observer {
  event(runId: string, step: string, outcome: StepOutcome, actor: "agent" | "worker" | "owner"): void;
  lifecycle(id: string, session: BrowserSession, phase: SessionPhase): void;
  boundary(ctx: Execution): Promise<void>;
  epoch(runId: string): number;
}
interface Learner {
  download(
    ctx: Execution,
    session: BrowserSession,
    recover: (request: Recovery & { manual: boolean }) => Promise<void>,
    hooks: { documentChoice?: string; boundary: () => Promise<void>; event: (step: string, outcome: StepOutcome) => void },
  ): Promise<Buffer>;
  report(id: string, usage: { modelCalls: number; tokens: number | null }): void;
}

/** Runtime bridge. Only the broker or task runner can supply a session. No saved task or chat can choose a browser. */
export class BrowserPilot {
  readonly budget: NavigationBudget;
  readonly teaching = new Teaching();
  observer?: Observer;
  logins?: LoginBroker;
  notify?: (text: string) => Promise<void>;
  learner?: Learner;

  constructor(
    private config: AppConfig,
    private database: ToroDatabase,
    private store: RunStore,
  ) {
    const ceiling = config.TORO_NAVIGATION_TOKEN_LIMIT;
    this.budget = new NavigationBudget(
      database.sqlite,
      Date.now,
      ceiling
        ? {
            discovery: { ...limits.discovery, tokens: ceiling },
            repair: { ...limits.repair, tokens: ceiling },
          }
        : limits,
      config.TORO_NAVIGATION_LIMITS,
    );
  }

  readonly event = (id: string, step: string, outcome: StepOutcome, actor: "agent" | "worker" | "owner") => {
    this.observer?.event(id, step, outcome, actor);
  };

  readonly boundary = async (ctx: Execution) => {
    ctx.guard();
    await this.observer?.boundary(ctx);
    ctx.guard();
  };

  readonly lifecycle = (id: string, session: BrowserSession, phase: SessionPhase) => {
    this.observer?.lifecycle(id, session, phase);
  };

  // Reserve the agent only if a task needs one. Known local paths leave no budget record.
  private taskClaims = new Map<string, { ctx: Execution; release?: () => void }>();

  async executeTask<T>(ctx: Execution, work: () => Promise<T>) {
    const id = ctx.run.id;
    if (this.taskClaims.has(id)) throw new NavigationStop("busy");
    const grant: { ctx: Execution; release?: () => void } = { ctx };
    this.taskClaims.set(id, grant);
    try {
      return await work();
    } finally {
      this.taskClaims.delete(id);
      grant.release?.();
    }
  }

  readonly charge = async <T>(id: string, mode: Mode, kind: Charge, work: () => Promise<T>): Promise<T> => {
    try {
      const grant = this.taskClaims.get(id);
      if (!grant) throw new NavigationStop("blocked");
      await this.boundary(grant.ctx);
      grant.release ??= this.budget.acquire(id, mode, grant.ctx.token);
      const result = await this.budget.charge(id, mode, kind, work);
      grant.ctx.guard();
      return result;
    } catch (error) {
      if (!(error instanceof NavigationStop)) throw error;
      throw Object.assign(error, { outcome: { status: "review", result: "navigation_" + error.reason } });
    }
  };

  /** Executes a learned browser workflow with bounded recovery and owner teaching hooks. */
  async runLearnedDownload(ctx: Execution, session: BrowserSession, documentChoice?: string): Promise<Buffer> {
    const id = ctx.run.id;
    await this.boundary(ctx);
    const learning = this.learner;
    if (!learning) {
      if (!session.download) throw new NavigationStop("blocked");
      return session.download(ctx.signal);
    }
    const account = siteAccountOf(ctx.config.parameters);
    if (account) verifiedAccount(this.database, account);
    const boundary = () => this.boundary(ctx);
    const epoch = () => this.observer?.epoch(id) ?? 0;
    try {
      const doc = await learning.download(
        ctx,
        session,
        async (request) => {
          if (request.manual) {
            await boundary();
            this.event(id, "teach", "attempted", "owner");
            try {
              const result = await this.teaching.offer(ctx, session, request);
              this.event(id, "teach", "verified", "owner");
              if (result === "confirmed") return;
            } catch (error) {
              this.event(id, "teach", "blocked", "owner");
              throw error;
            }
          }
          // A prior AI extraction may have held this run's budget. Recovery takes its own bounded lease.
          const grant = this.taskClaims.get(id);
          if (grant?.release) {
            grant.release();
            grant.release = undefined;
          }
          await recover(
            {
              ctx,
              session,
              request,
              boundary,
              epoch,
              event: (step, outcome) => this.event(id, step, outcome, "agent"),
            },
            this.budget,
            this.config.TORO_NAVIGATION_AGENT === "local" ? localNavigator : undefined,
          );
        },
        { documentChoice, boundary, event: (step, outcome) => this.event(id, step, outcome, "worker") },
      );
      ctx.guard();
      this.budget.resolve(id);
      return doc;
    } finally {
      const used = this.budget.usage(id);
      if (used) learning.report(id, { modelCalls: used.navigationCalls, tokens: used.tokens });
    }
  }

  callbacks(): LoginCallbacks {
    return {
      lifecycle: this.lifecycle,
      workTimeoutMs: 35 * 60_000,
    };
  }

  /** Sign-in and external-action approvals have their own channels. No names or page data in alerts. */
  transition(id: string, result: string) {
    const run = this.store.run(id);
    const handler = this.store.get(run.automationId).handler;
    if (handler === "heartbeat") return;
    if (run.status === "succeeded" || run.status === "cancelled") this.budget.resolve(id);
    if (!this.notify || !this.config.TORO_PRIVATE_URL) return;
    const task = handler === "browser_task";
    if (
      ![
        "uncertain",
        "review",
        "failed",
        ...(task ? ["waiting_for_login", "waiting_for_approval", "succeeded"] : []),
      ].includes(run.status)
    )
      return;
    const taskRevision = task
      ? this.database.sqlite.prepare("SELECT revision FROM automation_tasks WHERE run_id=?").pluck().get(id)
      : null;
    if (!this.budget.intervention(id, result + (taskRevision ? "_" + String(taskRevision) : ""))) return;
    const url =
      new URL(this.config.TORO_PRIVATE_URL).origin +
      (task ? "/richieste#" + id : this.observer ? "/attivita#" + id : "/procedure");
    const text =
      run.status === "succeeded"
        ? "Attività verificata."
        : run.status === "uncertain"
          ? "Esito da verificare. Nessun nuovo tentativo automatico."
          : "Attività nel browser. Serve il tuo intervento.";
    void this.notify(text + "\n" + url).catch(() => {
      /* The durable card remains available even when Telegram is offline. */
    });
  }
}
