import type { BrowserFactory } from "../contracts.js";
import { openSession } from "./session.js";

export { VIEW } from "./display.js";
export { BrowserError, type BrowserErrorCode } from "./errors.js";
export { exampleHistory, FIXTURE_LOGIN, startFixture, type FixtureBill, type FixtureHistory } from "./fixture.js";

/**
 * Opens the portal in a private display on this machine. The signal covers opening only: afterwards the session
 * lives until close(), so a login can outlast the job that asked for it. Rejections are always a BrowserError.
 */
export function createBrowserFactory(profileRoot: string, fixtureOrigin: string): BrowserFactory {
  return (parameters, signal) => openSession(profileRoot, fixtureOrigin, parameters, signal);
}
