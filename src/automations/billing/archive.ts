import { checkDirectory, readDocument } from "../private-files.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { and, eq, isNull, or } from "drizzle-orm";
import { automationInvoices as invoices } from "../../db/automation-billing.js";
import type { ToroDatabase } from "../../db/client.js";
import { newId, nowIso } from "../../utils/ids.js";
import type { ApprovalBridge, Execution, Invoice } from "../contracts.js";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/**
 * Remembers every bill once and keeps its PDF. Everything here is synchronous, so inside Toro's
 * process no other run, or timed-out attempt, can slip in between a check and its effect.
 */
export class InvoiceArchive {
  constructor(private readonly database: ToroDatabase, private readonly root: string) {}

  /** The bill an earlier attempt of this run archived: resuming needs no second download or login. */
  forRun(runId: string): Buffer | null {
    const row = this.database.db.select().from(invoices).where(eq(invoices.runId, runId)).get();
    return row ? this.read(row.id, row.contentHash) : null;
  }

  /** Reserves the bill for this run before any file is written, or says why the run must not go on. */
  claim(runId: string, invoice: Invoice, bytes: Buffer): { id: string } | "duplicate" | "conflict" {
    const contentHash = sha256(bytes);
    const year = Number(invoice.period.slice(0, 4));
    const { db, sqlite } = this.database;
    return sqlite.transaction(() => {
      const [row, ...others] = db.select().from(invoices).where(or(
        and(
          eq(invoices.provider, invoice.provider), eq(invoices.account, invoice.account),
          eq(invoices.number, invoice.number), eq(invoices.year, year)
        ),
        eq(invoices.contentHash, contentHash),
        eq(invoices.runId, runId)
      )).all();
      if (!row) {
        const id = newId("inv");
        db.insert(invoices).values({ ...invoice, id, year, contentHash, runId, createdAt: nowIso() }).run();
        return { id };
      }
      const same = row.contentHash === contentHash
        && (Object.keys(invoice) as Array<keyof Invoice>).every((key) => row[key] === invoice[key]);
      if (others.length > 0 || (row.archivedAt && !same)) return "conflict";
      if (row.proposedAt && row.runId !== runId) {
        // The approval ledger decides if the reviewed recipient or allocation has changed,
        // or a previous attempt is uncertain. Without a ledger, fail closed as a duplicate.
        const linked = sqlite.prepare("SELECT 1 FROM automation_bill_approvals WHERE invoice_id = ?").get(row.id);
        return linked ? { id: row.id } : "duplicate";
      }
      // Not archived yet: a portal may print the same bill with other bytes on every download.
      // Not proposed yet: the other run stopped early, and finds a duplicate if it ever resumes.
      db.update(invoices).set({ ...invoice, year, contentHash, runId }).where(eq(invoices.id, row.id)).run();
      return { id: row.id };
    }).immediate();
  }

  /** Idempotent. Also finishes or replaces what an interrupted attempt left on disk. */
  store(id: string, bytes: Buffer): void {
    if (!this.read(id, sha256(bytes))) {
      fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
      checkDirectory(this.root);
      const target = this.file(id);
      const partial = `${target}.part`;
      fs.rmSync(partial, { force: true });
      const fd = fs.openSync(partial, "wx", 0o600);
      try {
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(partial, target);
      // The rename itself survives a power cut only once the folder is synced
      const dir = fs.openSync(this.root, "r");
      try {
        fs.fsyncSync(dir);
      } finally {
        fs.closeSync(dir);
      }
    }
    this.database.db.update(invoices).set({ archivedAt: nowIso() })
      .where(and(eq(invoices.id, id), isNull(invoices.archivedAt))).run();
  }

  /**
   * Asks for approval and records that it was asked in one transaction: a crash leaves both or
   * neither. The bridge writes to the same database, so its rows roll back too.
   */
  propose(bridge: ApprovalBridge, ctx: Execution, id: string, invoice: Invoice, shareCents: number) {
    return this.database.sqlite.transaction(() => {
      ctx.guard();
      const outcome = bridge.propose(ctx, id, invoice, shareCents);
      if (outcome.status === "waiting_for_approval") {
        this.database.db.update(invoices).set({ proposedAt: nowIso(), runId: ctx.run.id })
          .where(eq(invoices.id, id)).run();
      }
      return outcome;
    }).immediate();
  }

  /** Only generated IDs reach the file name, never text from a document or an email. */
  private file(id: string): string {
    if (!/^inv_[a-f0-9]{12}$/.test(id)) throw new Error("Invalid invoice reference");
    return path.join(this.root, `${id}.pdf`);
  }

  private read(id: string, contentHash: string): Buffer | null {
    try {
      checkDirectory(this.root);
      const bytes = readDocument(this.file(id), 10 * 1024 * 1024);
      return sha256(bytes) === contentHash ? bytes : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
}
