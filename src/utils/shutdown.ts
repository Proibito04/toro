import type { Logger } from "./logger.js";

/** Close in dependency order, even if an earlier component failed to stop. */
export async function shutdownServices(
  steps: Record<string, () => void | Promise<void>>,
  logger: Pick<Logger, "error">,
): Promise<boolean> {
  let clean = true;
  for (const [service, close] of Object.entries(steps)) {
    try {
      await close();
    } catch (err) {
      clean = false;
      logger.error({ service, err }, "Shutdown failed");
    }
  }
  return clean;
}
