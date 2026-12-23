import { BrowserError, type BrowserErrorCode } from "../browser/errors.js";

/**
 * A learned workflow that must not go on. It is a BrowserError so that the run ends in review with this reason,
 * like every other browser problem that a retry cannot fix.
 */
export class LearningStop extends BrowserError {
  constructor(reason: string) {
    super(reason as BrowserErrorCode);
    this.name = "LearningStop";
  }
}
