import { createHash, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";

export type Mode = "discovery" | "repair";
export type Charge = "model" | "tool" | "review";
const amount = z.number().int().nonnegative().safe();
export const allowance = z
  .object({
    models: amount.max(100),
    tools: amount.max(400),
    activeMs: amount.max(3_600_000),
    tokens: amount.max(500_000),
  })
  .strict();
type Limits = z.infer<typeof allowance>;
const workflowLimits = z
  .object({ discovery: allowance.partial().optional(), repair: allowance.partial().optional() })
  .strict();
export const overrides = z.string().transform((value, ctx) => {
  try {
    return z.record(z.enum(["workflow", "invoice", "travel", "support"]), workflowLimits).parse(JSON.parse(value));
  } catch {
    ctx.addIssue({ code: "custom", message: "Invalid navigation limits" });
    return z.NEVER;
  }
});
export const limits: Record<Mode, Limits> = {
  discovery: { models: 40, tools: 160, activeMs: 1_200_000, tokens: 100_000 },
  repair: { models: 20, tools: 80, activeMs: 600_000, tokens: 50_000 },
};

export function migrateNavigation(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS browser_budgets (
      run_id TEXT PRIMARY KEY, usage_json TEXT NOT NULL, owner TEXT, lease_until INTEGER
    );
    CREATE TABLE IF NOT EXISTS browser_repairs (
      scope TEXT NOT NULL, run_id TEXT NOT NULL, failed INTEGER NOT NULL, PRIMARY KEY(scope, run_id)
    );
    CREATE TABLE IF NOT EXISTS browser_interventions (
      run_id TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL, resolved_at INTEGER,
      PRIMARY KEY(run_id, reason)
    );
    CREATE TABLE IF NOT EXISTS browser_accounts (
      scope TEXT PRIMARY KEY, verified_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS browser_task_receipts (
      effect_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, recorded_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS browser_task_procedures (
      scope TEXT NOT NULL, version INTEGER NOT NULL, source TEXT UNIQUE NOT NULL, paths TEXT NOT NULL,
      active INTEGER NOT NULL CHECK(active IN (0,1)), created_at INTEGER NOT NULL, PRIMARY KEY(scope,version)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS browser_task_procedure_active ON browser_task_procedures(scope) WHERE active=1;
    CREATE TRIGGER IF NOT EXISTS browser_task_procedure_immutable BEFORE UPDATE OF
      scope,version,source,paths,created_at ON browser_task_procedures BEGIN
      SELECT RAISE(ABORT, 'immutable procedure');
    END;
    CREATE TABLE IF NOT EXISTS browser_chat (
      request_id TEXT PRIMARY KEY, run_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS browser_proposals (
      id TEXT PRIMARY KEY, goal TEXT NOT NULL, created_at INTEGER NOT NULL, run_id TEXT
    );
  `);
}

type Stop =
  | "models"
  | "tools"
  | "tokens"
  | "activeMs"
  | "loop"
  | "busy"
  | "blocked"
  | "agent_unavailable"
  | "repair_suspended"
  | "unverified";
export class NavigationStop extends Error {
  constructor(readonly reason: Stop) {
    super(reason);
  }
}

interface Usage {
  mode: Mode;
  limits: Limits;
  models: number;
  tools: number;
  reviews: number;
  activeMs: number;
  tokens: number | null;
  extensions: Limits[];
  stop: Stop | null;
  fingerprint?: string;
  failures: number;
  started?: number;
  measured?: number;
  call?: string;
  kind?: Charge;
}

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export const accountKey = (provider: string, account: string) => digest(JSON.stringify([provider, account]));

/** Each mutation is a synchronous SQLite transaction. No transaction spans site or model I/O. */
export class NavigationBudget {
  constructor(
    private db: Database.Database,
    private now = Date.now,
    private defaults = limits,
    private policies?: z.output<typeof overrides>,
  ) {}

  private select(id: string, mode: Mode) {
    const defaults = this.defaults[mode];
    if (!this.policies) return defaults;
    const kind = this.db
      .prepare(
        `SELECT COALESCE(t.kind,v.handler) FROM automation_runs r
      JOIN automation_revisions v ON r.automation_id=v.automation_id AND r.revision=v.revision
      LEFT JOIN automation_tasks t ON r.id=t.run_id WHERE r.id=?`,
      )
      .pluck()
      .get(id);
    if (kind !== "workflow" && kind !== "invoice" && kind !== "travel" && kind !== "support") return defaults;
    const selected = { ...defaults, ...this.policies[kind]?.[mode] };
    selected.tokens = Math.min(defaults.tokens, selected.tokens);
    return selected;
  }

  private read(id: string): Usage | null {
    const json = this.db.prepare("SELECT usage_json FROM browser_budgets WHERE run_id=?").pluck().get(id);
    return typeof json === "string" ? (JSON.parse(json) as Usage) : null;
  }

  usage(id: string) {
    const value = this.read(id);
    if (!value) return null;
    const { call, kind, fingerprint, started, measured, ...usage } = value;
    if (started !== undefined) usage.activeMs += Math.max(0, this.now() - started);
    return { ...usage, navigationCalls: value.models - value.reviews };
  }

  private update<T>(id: string, fn: (usage: Usage) => T, mode?: Mode) {
    return this.db
      .transaction(() => {
        const current = this.read(id);
        if (!current && !mode) throw new NavigationStop("blocked");
        const usage: Usage = current ?? {
          mode: mode!,
          limits: allowance.parse(this.select(id, mode!)),
          models: 0,
          tools: 0,
          activeMs: 0,
          reviews: 0,
          tokens: null,
          extensions: [],
          failures: 0,
          stop: null,
        };
        const result = fn(usage);
        this.db
          .prepare(
            `INSERT INTO browser_budgets(run_id,usage_json) VALUES(?,?)
        ON CONFLICT(run_id) DO UPDATE SET usage_json=excluded.usage_json`,
          )
          .run(id, JSON.stringify(usage));
        return result;
      })
      .immediate();
  }

  /** Fences simultaneous recovery loops, including two daemons sharing a file. */
  acquire(id: string, mode: Mode, claim?: string) {
    // A replacement worker presents the new ledger fence. A run id by itself cannot displace an owner.
    const owner = claim ? digest(claim) : randomUUID();
    this.db
      .transaction(() => {
        if (claim) {
          const current = this.db
            .prepare("SELECT claim_token FROM automation_runs WHERE id=? AND status='running'")
            .pluck()
            .get(id);
          if (current !== claim) throw new NavigationStop("blocked");
          this.db.prepare("UPDATE browser_budgets SET owner=NULL WHERE run_id=? AND owner<>?").run(id, owner);
        }
        this.update(
          id,
          (u) => {
            if (u.call) {
              // A killed read-only model call cannot have acted. Keep its cost. A tool needs reconciliation.
              // Round the last partial second up. Time spent waiting for a replacement is not agent work.
              const end = Math.min(this.now(), (u.measured ?? u.started!) + 1000);
              u.activeMs += Math.max(0, Math.min(u.limits.activeMs - u.activeMs, end - u.started!));
              delete u.call;
              delete u.started;
              delete u.measured;
              if (u.kind !== "model" && u.kind !== "review") u.stop = "unverified";
              delete u.kind;
            }
          },
          mode,
        );
        const change = this.db
          .prepare(
            `UPDATE browser_budgets SET owner=?, lease_until=?
        WHERE run_id=? AND (owner IS NULL OR lease_until<=?)`,
          )
          .run(owner, this.now() + 3_600_000, id, this.now());
        if (!change.changes) throw new NavigationStop("busy");
      })
      .immediate();
    return () =>
      this.db
        .prepare("UPDATE browser_budgets SET owner=NULL, lease_until=NULL WHERE run_id=? AND owner=?")
        .run(id, owner);
  }

  /** Only work inside this callback is billed. Login, review screens and backoff run outside it. */
  async charge<T>(
    id: string,
    mode: Mode,
    kind: Charge,
    work: () => Promise<T>,
    reported?: (value: T) => number | undefined,
  ): Promise<T> {
    const call = randomUUID();
    const before = this.update(
      id,
      (u) => {
        if (u.call) {
          if (this.now() - u.started! < u.limits.activeMs - u.activeMs) throw new NavigationStop("busy");
          u.activeMs = u.limits.activeMs;
          delete u.call;
          delete u.started;
          delete u.measured;
          delete u.kind;
          u.stop = "unverified";
        }
        if (u.stop) return { stop: u.stop, remaining: 0 };
        const key = kind === "tool" ? "tools" : "models";
        if ((u.tokens ?? 0) >= u.limits.tokens) u.stop = "tokens";
        if (u.activeMs >= u.limits.activeMs) u.stop = "activeMs";
        if (u[key] >= u.limits[key]) u.stop = key;
        if (u.stop) return { stop: u.stop, remaining: 0 };
        u[key]++;
        if (kind === "review") u.reviews++;
        u.started = this.now();
        u.call = call;
        u.kind = kind;
        return { stop: null, remaining: u.limits.activeMs - u.activeMs };
      },
      mode,
    );
    if (before.stop) throw new NavigationStop(before.stop);
    let timer: NodeJS.Timeout | undefined;
    let tokens: number | undefined;
    let timeout = false;
    const heartbeat = setInterval(() => {
      try {
        if (!this.db.open) return;
        this.update(id, (u) => {
          if (u.call === call) u.measured = this.now();
        });
      } catch {
        // A transient lock can delay sampling. Settlement still records the full elapsed time.
      }
    }, 1000).unref();
    try {
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timeout = true;
          reject(new NavigationStop("activeMs"));
        }, before.remaining);
      });
      const result = await Promise.race([work(), late]);
      tokens = reported?.(result);
      return result;
    } finally {
      clearTimeout(timer);
      clearInterval(heartbeat);
      const stopped = this.update(id, (u) => {
        if (u.call !== call) throw new NavigationStop("blocked");
        u.activeMs += Math.max(0, this.now() - u.started!);
        delete u.started;
        delete u.measured;
        delete u.call;
        delete u.kind;
        if (tokens !== undefined) u.tokens = (u.tokens ?? 0) + amount.parse(tokens);
        if (timeout || u.activeMs >= u.limits.activeMs) u.stop = "activeMs";
        if ((u.tokens ?? 0) >= u.limits.tokens) u.stop = "tokens";
        return u.stop;
      });
      if (stopped) throw new NavigationStop(stopped);
    }
  }

  progress(id: string, state: string, target: string, verified: boolean) {
    const fingerprint = digest(JSON.stringify([state, target]));
    const stopped = this.update(id, (u) => {
      u.failures = verified ? 0 : u.fingerprint === fingerprint ? u.failures + 1 : 1;
      u.fingerprint = verified ? undefined : fingerprint;
      if (u.failures >= 3) u.stop = "loop";
      return u.stop;
    });
    if (stopped) throw new NavigationStop(stopped);
  }

  extend(id: string, expectedCount: number, addition: Limits) {
    const extra = allowance.parse(addition);
    this.update(id, (u) => {
      if (
        !u.stop ||
        !Object.hasOwn(extra, u.stop) ||
        !extra[u.stop as keyof Limits] ||
        u.extensions.length !== expectedCount ||
        u.call
      )
        throw new NavigationStop("blocked");
      for (const key of Object.keys(extra) as (keyof Limits)[]) u.limits[key] += extra[key];
      u.extensions.push(extra);
      u.stop = null;
    });
    return this.usage(id);
  }

  suspended(scope: string) {
    const rows = this.db
      .prepare("SELECT failed FROM browser_repairs WHERE scope=? ORDER BY rowid DESC LIMIT 3")
      .pluck()
      .all(scope);
    return rows.length === 3 && rows.every(Boolean);
  }

  repair(scope: string, id: string, success: boolean) {
    this.db
      .prepare(
        `INSERT INTO browser_repairs VALUES(?,?,?) ON CONFLICT(scope,run_id)
      DO UPDATE SET failed=excluded.failed`,
      )
      .run(scope, id, success ? 0 : 1);
  }

  intervention(id: string, reason: string) {
    return (
      this.db
        .prepare(
          `INSERT INTO browser_interventions VALUES(?,?,?,NULL) ON CONFLICT(run_id,reason)
      DO UPDATE SET created_at=excluded.created_at,resolved_at=NULL WHERE resolved_at IS NOT NULL`,
        )
        .run(id, reason, this.now()).changes === 1
    );
  }

  resolve(id: string) {
    this.db
      .prepare("UPDATE browser_interventions SET resolved_at=? WHERE run_id=? AND resolved_at IS NULL")
      .run(this.now(), id);
  }
}
