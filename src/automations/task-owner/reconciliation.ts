import { z } from "zod";
import type { ToroDatabase } from "../../db/client.js";
import { TaskError } from "../tasks/types.js";

export const receipt = z
  .object({
    action: z.literal("record_receipt"),
    revision: z.number().int().positive(),
    input: z
      .object({
        effectId: z.string().max(128),
        hash: z.string().regex(/^[0-9a-f]{64}$/),
        reference: z
          .string()
          .trim()
          .max(80)
          .regex(/^[A-Z]{2,5}-\d{3,10}(?:[-/]\d{1,10})*$/),
        checked: z.literal(true),
      })
      .strict(),
  })
  .strict();

/** A private owner may record a receipt found independently. This never dispatches, clears the
 * unique effect key, creates an approval, or declares that the entire task succeeded. */
export function recordReceipt(database: ToroDatabase, runId: string, { revision, input }: z.infer<typeof receipt>) {
  const db = database.sqlite;
  const { effectId, hash, reference } = input;
  const ts = new Date().toISOString();
  db.transaction(() => {
    const updated = db
      .prepare(
        `UPDATE automation_task_effects SET state='verified', reference=?, settled_at=?
      WHERE id=? AND run_id=? AND hash=? AND state='uncertain'
      AND EXISTS (SELECT 1 FROM automation_tasks t JOIN automation_runs r ON r.id=t.run_id
        WHERE t.run_id=? AND t.revision=? AND r.status='uncertain')`,
      )
      .run(reference, ts, effectId, runId, hash, runId, revision);
    if (!updated.changes) throw new TaskError(409, "Controlla di nuovo la richiesta e il riferimento.");
    db.prepare(`INSERT INTO browser_task_receipts(effect_id, revision, recorded_at) VALUES(?,?,?)`).run(
      effectId,
      revision,
      ts,
    );
    db.prepare(`UPDATE automation_tasks SET revision=revision+1, updated_at=?, pending_json=NULL WHERE run_id=?`).run(
      ts,
      runId,
    );
    db.prepare(
      `UPDATE automation_runs SET status='cancelled', result='owner_recorded_receipt', updated_at=?
      WHERE id=? AND NOT EXISTS (SELECT 1 FROM automation_task_effects
        WHERE run_id=? AND state IN ('uncertain','claimed'))`,
    ).run(ts, runId, runId);
  }).immediate();
}
