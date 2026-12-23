import type { Outcome } from "../contracts.js";
import type { CloseReason } from "../login/viewer.js";

/** Why a view of the page closed. The clients read the code. */
export const VIEW_CLOSE = {
  done: [1000, "control_returned"],
  stopping: [1001, "server_stopping"],
  superseded: [4000, "superseded"],
  unavailable: [4001, "not_available"],
  expired: [4002, "expired"],
  browser: [4004, "browser_closed"],
  /** Watching only: the page asks for something private. Sign-ins use 4006 and 4007 for other reasons */
  sensitive: [4008, "sensitive_page"],
} as const satisfies Record<string, CloseReason>;

/** Ends an attempt with a known outcome. Whoever catches it must pass `outcome` on to the dispatcher. */
export class SupervisionStop extends Error {
  readonly outcome: Outcome;
  constructor(readonly code: string) {
    super(code);
    this.name = "SupervisionStop";
    this.outcome = { status: "review", result: code };
  }
}

/** A refused request of the owner. The message is a code. */
export class ControlError extends Error {
  constructor(readonly statusCode: 400 | 404 | 409, code: string) {
    super(code);
    this.name = "ControlError";
  }
}
