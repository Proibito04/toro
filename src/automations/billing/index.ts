import { isOwnerPause } from "../dispatcher.js";
import { NavigationStop } from "../navigation/budget.js";
import { BrowserError } from "../browser/errors.js";
import { MailRefused } from "../../services/email.service.js";
import { z } from "zod";
import type { ToroDatabase } from "../../db/client.js";
import type { ApprovalBridge, BillParameters, Execution, Handler, Outcome, Portal } from "../contracts.js";
import { InvoiceArchive } from "./archive.js";
import { fixturePdf } from "./fixture.js";
import { InvoiceReview, invoiceParser, SUPPORTED_PROVIDERS } from "./parser.js";

export { fixturePdf };

export interface BillDependencies {
  database: ToroDatabase;
  /** Dedicated folder for the archived PDFs, outside the repository */
  archiveRoot: string;
  /** The PDF of the email that started the run, or null when there is none */
  attachment: (ctx: Execution) => Promise<Buffer | null>;
  /** A provider-authorized read-only API, if the installed adapter has one. */
  api?: (ctx: Execution) => Promise<Buffer | null>;
  /** A download already captured for this run, even after a crash. */
  staged?: (ctx: Execution) => Promise<Buffer | null>;
  /** Owns its browser session, including closing it after a download, a failure or a timeout */
  portal?: Portal;
  approvals: ApprovalBridge;
}

const billSchema: z.ZodType<BillParameters> = z.object({
  provider: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  account: z.string().regex(/^[^\s\p{C}](?:[^\p{C}]{0,62}[^\s\p{C}])?$/u),
  // One person: groups, channels and broadcast lists are not valid recipients
  recipient: z.string().regex(/^[1-9]\d{5,19}@(?:s\.whatsapp\.net|lid)$/),
  /** Hundredths of a percent: 5000 is half */
  shareBps: z.number().int().min(1).max(10_000),
}).strict();

export const billDefinition: Omit<Handler, "execute"> = {
  name: "bill", version: 1, schema: billSchema, triggers: ["email", "manual"],
};

const review = (result: string): Outcome => ({ status: "review", result });

/** Throws when the run was cancelled, timed out or lost its lease. Needed after every await. */
function assertActive(ctx: Execution): void {
  ctx.signal.throwIfAborted();
  ctx.guard();
}

export function createBillHandler(deps: BillDependencies): Handler {
  const archive = new InvoiceArchive(deps.database, deps.archiveRoot);

  /** The email's own PDF wins; the portal opens only when there is none. */
  async function retrieve(ctx: Execution): Promise<Buffer | Outcome> {
    let source = "attachment";
    try {
      const attached = await deps.attachment(ctx);
      assertActive(ctx);
      if (attached) return attached;
      if (deps.api) {
        source = "api";
        const document = await deps.api(ctx);
        assertActive(ctx);
        if (document) return document;
      }
      if (deps.staged) {
        source = "staged";
        const saved = await deps.staged(ctx);
        assertActive(ctx);
        if (saved) return saved;
      }
      if (!deps.portal) return review("no_document");
      source = "portal";
      const downloaded = await deps.portal.open(ctx);
      assertActive(ctx);
      return downloaded === "waiting_for_login" ? { status: "waiting_for_login", result: "login_required" } : downloaded;
    } catch (error) {
      assertActive(ctx);
      if (isOwnerPause(error)) return error.outcome;
      if (error instanceof NavigationStop) return error.reason === "unverified"
        ? {status:"uncertain",result:"navigation_unverified"} : review("navigation_" + error.reason);
      if (error instanceof MailRefused) return review(error.code);
      if (error instanceof BrowserError && !["portal_unavailable", "browser_busy", "browser_closed", "browser_unavailable"].includes(error.code)) {
        return review(error.code);
      }
      return { status: "transient", result: `${source}_unavailable` };
    }
  }

  async function execute(ctx: Execution): Promise<Outcome> {
    const parameters = billSchema.safeParse(ctx.config.parameters);
    if (!parameters.success) return { status: "failed", result: "invalid_parameters" };
    const { provider, account, shareBps } = parameters.data;
    if (!SUPPORTED_PROVIDERS.includes(provider)) return review("unsupported_provider");
    assertActive(ctx);

    // A preview reads only the synthetic bill: no mailbox, portal, archive or approval
    const preview = ctx.run.preview || ctx.config.mode === "preview";
    let bytes: Buffer;
    if (preview) {
      bytes = fixturePdf();
    } else {
      ctx.checkpoint("retrieve");
      const document = archive.forRun(ctx.run.id) ?? await retrieve(ctx);
      if (!Buffer.isBuffer(document)) return document;
      bytes = document;
    }

    ctx.checkpoint("validate");
    const invoice = await invoiceParser.parse(bytes, ctx.signal);
    assertActive(ctx);
    if (invoice.provider !== provider || invoice.account !== account) return review("identity_mismatch");
    // The recipient's part rounds down, so the owner covers the odd cent
    const shareCents = Math.floor((invoice.totalCents * shareBps) / 10_000);
    if (shareCents === 0) return review("share_too_small");
    if (preview) return { status: "succeeded", result: "preview_ok" };

    // No awaits from here on: see InvoiceArchive
    const claim = archive.claim(ctx.run.id, invoice, bytes);
    if (claim === "conflict") return review("invoice_conflict");
    if (claim === "duplicate") return { status: "succeeded", result: "duplicate_invoice" };
    ctx.checkpoint("archive");
    ctx.guard();
    try {
      deps.database.sqlite.transaction(() => {
        ctx.guard();
        archive.store(claim.id, bytes);
      }).immediate();
    } catch {
      assertActive(ctx);
      return { status: "transient", result: "archive_failed" };
    }
    ctx.checkpoint("propose");
    return archive.propose(deps.approvals, ctx, claim.id, invoice, shareCents);
  }

  return {
    ...billDefinition,
    async execute(ctx) {
      try {
        return await execute(ctx);
      } catch (error) {
        if (error instanceof InvoiceReview) return review(error.code);
        throw error;
      }
    },
  };
}
