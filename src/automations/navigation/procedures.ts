import type Database from "better-sqlite3";
import { z } from "zod";
import { isStableName } from "../learning/workflow.js";
import { digest } from "../tasks/ledger.js";
import { isConsequential, safeLabel } from "../tasks/policy.js";
import { mask, normalize } from "../tasks/text.js";
import type { Procedures, Provider, ProviderDirectory, TaskKind } from "../tasks/types.js";
import { NavigationStop } from "./budget.js";

// Only generic navigation words. Even an otherwise safe menu label can contain a customer's name.
const words = new Set(
  (
    "le la il lo l i alle delle miei mie tue tuoi del di a da per e centro area " +
    "supporto aiuto assistenza contatti storico richieste richiesta inviate segnalazioni segnalazione " +
    "nuova nuovo apri contatta contattaci scrivici scrivi ticket " +
    "the your my all help desk center support service customer cases case requests request tickets " +
    "history new open create start contact write to us"
  ).split(" "),
);
const label = z
  .string()
  .min(1)
  .max(60)
  .refine(
    (name) =>
      isStableName(name) &&
      safeLabel(name) === name &&
      !isConsequential(name) &&
      /^[\p{L} '’–-]+$/u.test(name) &&
      normalize(name)
        .split(" ")
        .every((word) => words.has(word)),
  );
const step = z.object({ action: z.literal("click"), role: z.enum(["link", "button"]), name: label }).strict();
const path = z.array(step).min(1).max(12);
const schema = z.object({ cases: path, case_form: path }).strict();

type Row = { scope: string; version: number; paths: string; active: number; source: string };
const blocked = (): never => {
  throw new NavigationStop("blocked");
};
const scopeOf = (p: Provider) => digest(["support", p.id, p.origin, p.account]);

/** Offline replay on a minimal semantic fixture. No URLs, form values, approvals or receipts survive here. */
function validate(raw: unknown) {
  const paths = schema.parse(raw);
  for (const steps of Object.values(paths)) {
    const seen = new Set<string>();
    for (const target of steps) {
      const match = (controls: typeof steps, account: boolean) =>
        account &&
        controls.filter((c) => c.role === target.role && normalize(c.name) === normalize(target.name)).length === 1;
      const key = target.role + ":" + normalize(target.name);
      if (
        seen.has(key) ||
        !match([target], true) ||
        match([], true) ||
        match([target, target], true) ||
        match([target], false)
      )
        blocked();
      seen.add(key);
    }
  }
  return paths;
}

/** The M9 owner review surface can also approve newly discovered support menus.
 * Bill definitions remain a separate typed schema, so neither kind can run as the other.
 */
export class SupportProcedures implements Procedures {
  constructor(
    private db: Database.Database,
    private providers: ProviderDirectory,
    private defaults: Procedures,
  ) {}

  async find(kind: TaskKind, provider: Provider) {
    if (kind === "support" && provider.verified && provider.kinds.includes(kind)) {
      const scope = scopeOf(provider);
      const row = this.db.prepare("SELECT * FROM browser_task_procedures WHERE scope=? AND active=1").get(scope) as
        | Row
        | undefined;
      if (row) return { id: scope, version: row.version, paths: validate(JSON.parse(row.paths)) };
    }
    return this.defaults.find(kind, provider);
  }

  private read(runId: string, providers: Provider[]) {
    const run = this.db
      .prepare(
        `SELECT t.revision,e.origin,e.account FROM automation_tasks t
      JOIN automation_runs r ON r.id=t.run_id JOIN automation_task_effects e ON e.run_id=t.run_id
      WHERE t.run_id=? AND t.kind='support' AND r.status='succeeded' AND e.kind='support_request'
        AND e.state='verified' AND e.reference IS NOT NULL`,
      )
      .get(runId) as { revision: number; origin: string; account: string } | undefined;
    if (!run) return blocked();
    const fact = (name: string) => {
      const value = this.db
        .prepare("SELECT value_json FROM automation_task_facts WHERE run_id=? AND name=?")
        .pluck()
        .get(runId, name);
      return typeof value === "string" ? (JSON.parse(value) as unknown) : undefined;
    };
    const providerId = fact("providerId");
    const matches = providers.filter(
      (p) =>
        p.id === providerId &&
        p.verified &&
        p.kinds.includes("support") &&
        p.origin === run.origin &&
        p.origin === fact("_origin") &&
        mask(p.account) === run.account &&
        digest([p.id, p.account]) === fact("_accountScope"),
    );
    if (matches.length !== 1) return blocked();
    const scope = scopeOf(matches[0]);
    const paths = validate({ cases: fact("_route.cases"), case_form: fact("_route.case_form") });
    const rows = this.db
      .prepare("SELECT * FROM browser_task_procedures WHERE scope=? ORDER BY version DESC")
      .all(scope) as Row[];
    const active = rows.find((row) => row.active)?.version ?? null;
    const versions = rows.map((row) => ({
      version: row.version,
      active: !!row.active,
      paths: validate(JSON.parse(row.paths)),
    }));
    const saved = rows.some((row) => row.source === runId);
    const review = digest([scope, runId, run.revision, paths, active, versions.length]);
    return { scope, view: { review, origin: run.origin, account: run.account, paths, versions, saved, active } };
  }

  async preview(runId: string) {
    return this.read(runId, await this.providers.find("support", null)).view;
  }

  /** Recheck the same evidence and active version inside the write lock. */
  async approve(runId: string, review: string, version?: number | null) {
    const directory = await this.providers.find("support", null);
    return this.db
      .transaction(() => {
        const { scope, view } = this.read(runId, directory);
        if (view.review !== review || (version === undefined && view.saved)) return blocked();
        this.db.prepare("UPDATE browser_task_procedures SET active=0 WHERE scope=? AND active=1").run(scope);
        if (version === undefined) {
          this.db
            .prepare("INSERT INTO browser_task_procedures VALUES(?,?,?,?,1,?)")
            .run(scope, view.versions.length + 1, runId, JSON.stringify(view.paths), Date.now());
        } else if (version !== null) {
          const updated = this.db
            .prepare("UPDATE browser_task_procedures SET active=1 WHERE scope=? AND version=?")
            .run(scope, version);
          if (!updated.changes) return blocked();
        }
        return this.read(runId, directory).view;
      })
      .immediate();
  }
}
