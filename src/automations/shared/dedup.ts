import type Database from "better-sqlite3";
import { newId, nowIso } from "../../utils/ids.js";

/**
 * Additive, repeatable SQLite schema for generic artifact and external-delivery deduplication.
 * Enforces unique business keys, content-hash conflict detection, and blocks re-send while an
 * external delivery is pending, sending, executed, or uncertain.
 */
export const sharedDedupSql = `
CREATE TABLE IF NOT EXISTS automation_artifacts (
  id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  business_key TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  run_id TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  archived_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS automation_artifacts_business_idx
  ON automation_artifacts (namespace, business_key);
CREATE UNIQUE INDEX IF NOT EXISTS automation_artifacts_hash_idx
  ON automation_artifacts (namespace, content_hash);
CREATE INDEX IF NOT EXISTS automation_artifacts_run_idx
  ON automation_artifacts (run_id);

CREATE TABLE IF NOT EXISTS automation_deliveries (
  id TEXT PRIMARY KEY,
  namespace TEXT NOT NULL,
  business_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  run_id TEXT NOT NULL,
  automation_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  action_id TEXT UNIQUE,
  action_version TEXT,
  state TEXT NOT NULL CHECK(state IN (
    'proposed', 'sending', 'executed', 'rejected', 'expired', 'failed', 'uncertain', 'withdrawn'
  )),
  created_at TEXT NOT NULL,
  settled_at TEXT,
  CHECK((state IN ('proposed', 'sending')) = (settled_at IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS automation_deliveries_active_key_idx
  ON automation_deliveries (namespace, business_key)
  WHERE state IN ('proposed', 'sending', 'executed', 'uncertain');
CREATE INDEX IF NOT EXISTS automation_deliveries_run_idx
  ON automation_deliveries (run_id);
CREATE INDEX IF NOT EXISTS automation_deliveries_action_idx
  ON automation_deliveries (action_id)
  WHERE action_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS automation_delivery_reconciliations (
  delivery_id TEXT PRIMARY KEY REFERENCES automation_deliveries(id),
  run_id TEXT NOT NULL REFERENCES automation_runs(id),
  observed_state TEXT NOT NULL CHECK(observed_state = 'uncertain'),
  decision TEXT NOT NULL CHECK(decision IN ('sent', 'not_sent')),
  decided_at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS automation_delivery_reconciliations_no_update
  BEFORE UPDATE ON automation_delivery_reconciliations BEGIN
  SELECT RAISE(ABORT, 'automation delivery reconciliations are immutable');
END;
CREATE TRIGGER IF NOT EXISTS automation_delivery_reconciliations_no_delete
  BEFORE DELETE ON automation_delivery_reconciliations BEGIN
  SELECT RAISE(ABORT, 'automation delivery reconciliations are immutable');
END;
`;

/** Repeatable migration. Run after core automation store tables exist. */
export function migrateSharedDedup(sqlite: Database.Database): void {
  sqlite.exec(sharedDedupSql);
}

export interface ArtifactRow {
  id: string;
  namespace: string;
  businessKey: string;
  contentHash: string;
  runId: string;
  metadataJson: string;
  createdAt: string;
  archivedAt: string | null;
}

export type ArtifactClaimResult =
  | { kind: "claimed"; id: string; row: ArtifactRow }
  | { kind: "duplicate"; id: string; row: ArtifactRow }
  | { kind: "conflict"; reason: "content_hash_mismatch" | "business_key_mismatch" | "key_hash_mismatch"; existingIds: string[] };

export type DeliveryState =
  | "proposed"
  | "sending"
  | "executed"
  | "rejected"
  | "expired"
  | "failed"
  | "uncertain"
  | "withdrawn";

export interface DeliveryRow {
  id: string;
  namespace: string;
  businessKey: string;
  payloadHash: string;
  runId: string;
  automationId: string;
  revision: number;
  actionId: string | null;
  actionVersion: string | null;
  state: DeliveryState;
  createdAt: string;
  settledAt: string | null;
}

export type DeliveryCheckResult =
  | { kind: "clear" }
  | { kind: "duplicate"; delivery: DeliveryRow }
  | { kind: "blocked_uncertain"; delivery: DeliveryRow }
  | { kind: "blocked_in_flight"; delivery: DeliveryRow }
  | { kind: "conflict"; reason: "payload_hash_mismatch"; delivery: DeliveryRow }
  | { kind: "previously_rejected"; delivery: DeliveryRow };

const ARTIFACT_SELECT = `
  SELECT id, namespace, business_key AS businessKey, content_hash AS contentHash,
    run_id AS runId, metadata_json AS metadataJson, created_at AS createdAt, archived_at AS archivedAt
  FROM automation_artifacts
`;

const DELIVERY_SELECT = `
  SELECT id, namespace, business_key AS businessKey, payload_hash AS payloadHash,
    run_id AS runId, automation_id AS automationId, revision, action_id AS actionId,
    action_version AS actionVersion, state, created_at AS createdAt, settled_at AS settledAt
  FROM automation_deliveries
`;

/**
 * Claims an artifact identity atomically.
 * - New `(namespace, businessKey, contentHash)` => inserts and returns `{ kind: "claimed" }`.
 * - Same `businessKey` + same `contentHash` => returns `{ kind: "duplicate" }`.
 * - Same `businessKey` + different `contentHash` (or vice versa) => returns `{ kind: "conflict" }`.
 */
export function claimArtifact(
  sqlite: Database.Database,
  input: {
    namespace: string;
    businessKey: string;
    contentHash: string;
    runId: string;
    metadata?: Record<string, unknown>;
  },
): ArtifactClaimResult {
  return sqlite
    .transaction(() => {
      const matches = sqlite
        .prepare(`${ARTIFACT_SELECT} WHERE namespace = ? AND (business_key = ? OR content_hash = ?)`)
        .all(input.namespace, input.businessKey, input.contentHash) as ArtifactRow[];

      if (matches.length === 0) {
        const id = newId("art");
        const ts = nowIso();
        const metadataJson = JSON.stringify(input.metadata ?? {});
        sqlite
          .prepare(
            `INSERT INTO automation_artifacts
              (id, namespace, business_key, content_hash, run_id, metadata_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, input.namespace, input.businessKey, input.contentHash, input.runId, metadataJson, ts);
        const row = sqlite.prepare(`${ARTIFACT_SELECT} WHERE id = ?`).get(id) as ArtifactRow;
        return { kind: "claimed", id, row } satisfies ArtifactClaimResult;
      }

      if (matches.length > 1) {
        return {
          kind: "conflict",
          reason: "key_hash_mismatch",
          existingIds: matches.map((m) => m.id),
        } satisfies ArtifactClaimResult;
      }

      const existing = matches[0];
      if (existing.businessKey === input.businessKey && existing.contentHash === input.contentHash) {
        return { kind: "duplicate", id: existing.id, row: existing } satisfies ArtifactClaimResult;
      }
      if (existing.businessKey === input.businessKey) {
        return {
          kind: "conflict",
          reason: "content_hash_mismatch",
          existingIds: [existing.id],
        } satisfies ArtifactClaimResult;
      }
      return {
        kind: "conflict",
        reason: "business_key_mismatch",
        existingIds: [existing.id],
      } satisfies ArtifactClaimResult;
    })
    .immediate();
}

export function markArtifactArchived(sqlite: Database.Database, artifactId: string): boolean {
  const res = sqlite
    .prepare("UPDATE automation_artifacts SET archived_at = ? WHERE id = ? AND archived_at IS NULL")
    .run(nowIso(), artifactId);
  return res.changes === 1;
}

export function getArtifact(sqlite: Database.Database, artifactId: string): ArtifactRow | null {
  return (sqlite.prepare(`${ARTIFACT_SELECT} WHERE id = ?`).get(artifactId) as ArtifactRow | undefined) ?? null;
}

export function getArtifactsForRun(sqlite: Database.Database, runId: string): ArtifactRow[] {
  return sqlite.prepare(`${ARTIFACT_SELECT} WHERE run_id = ? ORDER BY created_at ASC`).all(runId) as ArtifactRow[];
}

/**
 * Inspects the most recent delivery record for `(namespace, businessKey)` and determines whether
 * a delivery with `payloadHash` is clear to proceed, duplicate, conflicting, or blocked by an
 * in-flight or uncertain delivery.
 */
export function checkDeliveryDeduplication(
  sqlite: Database.Database,
  namespace: string,
  businessKey: string,
  payloadHash: string,
): DeliveryCheckResult {
  const latest = sqlite
    .prepare(`${DELIVERY_SELECT} WHERE namespace = ? AND business_key = ? ORDER BY rowid DESC LIMIT 1`)
    .get(namespace, businessKey) as DeliveryRow | undefined;

  if (!latest) return { kind: "clear" };
  const samePayload = latest.payloadHash === payloadHash;

  switch (latest.state) {
    case "uncertain":
      return { kind: "blocked_uncertain", delivery: latest };
    case "proposed":
    case "sending":
      return samePayload
        ? { kind: "blocked_in_flight", delivery: latest }
        : { kind: "conflict", reason: "payload_hash_mismatch", delivery: latest };
    case "executed":
      return samePayload
        ? { kind: "duplicate", delivery: latest }
        : { kind: "conflict", reason: "payload_hash_mismatch", delivery: latest };
    case "rejected":
      return samePayload ? { kind: "previously_rejected", delivery: latest } : { kind: "clear" };
    case "expired":
    case "failed":
    case "withdrawn":
      return { kind: "clear" };
  }
}

export function getDeliveryByActionId(sqlite: Database.Database, actionId: string): DeliveryRow | null {
  return (sqlite.prepare(`${DELIVERY_SELECT} WHERE action_id = ?`).get(actionId) as DeliveryRow | undefined) ?? null;
}

export function getLatestDelivery(
  sqlite: Database.Database,
  namespace: string,
  businessKey: string,
): DeliveryRow | null {
  return (
    (sqlite
      .prepare(`${DELIVERY_SELECT} WHERE namespace = ? AND business_key = ? ORDER BY rowid DESC LIMIT 1`)
      .get(namespace, businessKey) as DeliveryRow | undefined) ?? null
  );
}

export function listOpenDeliveries(sqlite: Database.Database): DeliveryRow[] {
  return sqlite
    .prepare(`${DELIVERY_SELECT} WHERE state IN ('proposed', 'sending') ORDER BY rowid ASC`)
    .all() as DeliveryRow[];
}

export function insertDelivery(
  sqlite: Database.Database,
  input: {
    namespace: string;
    businessKey: string;
    payloadHash: string;
    runId: string;
    automationId: string;
    revision: number;
    actionId: string | null;
    actionVersion: string | null;
    state?: "proposed" | "sending";
  },
): DeliveryRow {
  const id = newId("dlv");
  const ts = nowIso();
  sqlite
    .prepare(
      `INSERT INTO automation_deliveries
        (id, namespace, business_key, payload_hash, run_id, automation_id, revision, action_id, action_version, state, created_at, settled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .run(
      id,
      input.namespace,
      input.businessKey,
      input.payloadHash,
      input.runId,
      input.automationId,
      input.revision,
      input.actionId,
      input.actionVersion,
      input.state ?? "proposed",
      ts,
    );
  return sqlite.prepare(`${DELIVERY_SELECT} WHERE id = ?`).get(id) as DeliveryRow;
}

export function transitionDeliveryState(
  sqlite: Database.Database,
  id: string,
  nextState: DeliveryState,
  settledAt: string | null = nextState === "proposed" || nextState === "sending" ? null : nowIso(),
): boolean {
  const res = sqlite
    .prepare("UPDATE automation_deliveries SET state = ?, settled_at = ? WHERE id = ?")
    .run(nextState, settledAt, id);
  return res.changes === 1;
}
