import { randomUUID } from "node:crypto";
import type { ToroDatabase } from "../../db/client.js";
import type { RunStore } from "../contracts.js";

interface TaskCard {
  runId: string;
  summary: string;
  revision: number;
  status: string;
  pending?: { kind: string; question: string; options?: Array<{ id: string; label: string }> } | null;
}
interface TaskIntake {
  canHandle(text: string): boolean;
  intake(text: string, requestId: string): TaskCard;
  inspect(runId: string): TaskCard;
  respond(runId: string, revision: number, action: string, input: unknown): TaskCard;
}

export type ChatCard = { runId: string; revision: number; status: string; reply: string; activity: string };
const replyPattern = /^(rispondi|scegli|stato)\s+(run_[a-z0-9_-]{1,124})(?:\s+(\d+)\s+([\s\S]+))?$/i;

/** Chat is a source of facts. It has no route from a typed “yes” to a consequential action. */
export class BrowserChat {
  constructor(
    private database: ToroDatabase,
    private tasks: TaskIntake,
    private store: RunStore,
    private origin: string,
  ) {}

  accepts(text: string) {
    return replyPattern.test(text) || this.tasks.canHandle(text);
  }

  private format(card: TaskCard): ChatCard {
    const { runId, revision, status, pending } = card;
    const prompt =
      pending?.kind === "details"
        ? "Rispondi " + runId + " " + revision + " …"
        : pending?.kind === "choice"
          ? "Scegli " + runId + " " + revision + " …"
          : "";
    const activity = this.origin + "/attivita#" + encodeURIComponent(runId);
    const parts = [
      card.summary,
      pending?.question,
      ...(pending?.options ?? []).map((o) => o.id + " · " + o.label),
      prompt,
      this.origin + "/richieste#" + encodeURIComponent(runId),
      activity,
    ];
    return { runId, revision, status, activity, reply: parts.filter(Boolean).join("\n") };
  }

  /** Deduplicate corrections too. The request id, run and answer advance in one SQLite commit. */
  receive(text: string, requestId: string): ChatCard {
    const db = this.database.sqlite;
    return db
      .transaction(() => {
        const known = db.prepare("SELECT run_id FROM browser_chat WHERE request_id=?").pluck().get(requestId);
        if (typeof known === "string") return this.format(this.tasks.inspect(known));
        const match = replyPattern.exec(text);
        let card: TaskCard;
        if (match) {
          const [, action, id, revision, value] = match;
          if (action.toLowerCase() === "stato") card = this.tasks.inspect(id);
          else {
            if (!revision || !value) throw new Error("Indica la revisione e la risposta.");
            const choose = action.toLowerCase() === "scegli";
            card = this.tasks.respond(
              id,
              Number(revision),
              choose ? "choose" : "answer",
              choose ? { option: value } : { text: value },
            );
          }
        } else {
          card = this.tasks.intake(text, requestId);
        }
        db.prepare("INSERT INTO browser_chat(request_id,run_id) VALUES(?,?)").run(requestId, card.runId);
        return this.format(card);
      })
      .immediate();
  }

  /** General-purpose tools can leave a proposal for the owner. Never execute it from the tool call. */
  propose(text: string) {
    if (
      replyPattern.test(text.trim()) ||
      !this.tasks.canHandle(text) ||
      text.length > 1024 ||
      /password|\botp\b|https?:|[0-9]{12,}/i.test(text)
    )
      throw new Error("Richiesta non supportata");
    const id = randomUUID();
    this.database.sqlite.prepare("INSERT INTO browser_proposals VALUES(?,?,?,NULL)").run(id, text, Date.now());
    return { id, status: "proposed" };
  }

  proposals() {
    return this.database.sqlite
      .prepare("SELECT id,goal FROM browser_proposals WHERE run_id IS NULL ORDER BY created_at DESC LIMIT 50")
      .all();
  }

  reject(id: string) {
    return {
      rejected:
        this.database.sqlite.prepare("DELETE FROM browser_proposals WHERE id=? AND run_id IS NULL").run(id).changes ===
        1,
    };
  }

  accept(id: string) {
    const db = this.database.sqlite;
    return db
      .transaction(() => {
        const goal = db.prepare("SELECT goal FROM browser_proposals WHERE id=? AND run_id IS NULL").pluck().get(id);
        if (typeof goal !== "string") throw new Error("Proposta scaduta");
        if (replyPattern.test(goal.trim())) throw new Error("Proposta non valida");
        const card = this.format(this.tasks.intake(goal, "proposal:" + id));
        db.prepare("UPDATE browser_proposals SET run_id=?,goal='' WHERE id=?").run(card.runId, id);
        return card;
      })
      .immediate();
  }

  redacted(id: string) {
    const run = this.store.run(id);
    if (this.store.get(run.automationId).handler !== "browser_task") throw new Error("Attività non disponibile");
    return { runId: id, status: run.status, step: run.step, result: run.result };
  }
}
