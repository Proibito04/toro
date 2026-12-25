import type { AnyZodObject, z } from "zod";
import { execute, type Operation } from "../operations/define.js";
import type { Logger } from "../utils/logger.js";

/** How a button or a typed answer runs an operation (B1). */
export function runOperation<S extends AnyZodObject, R>(operation: Operation<S, R>, input: z.input<S>): Promise<R> {
  return execute(operation, input, { source: "telegram", createdPendingActions: [] });
}

/**
 * What the owner reads when an action fails (B3). Expected failures carry a statusCode and a message written
 * for people. Anything else can hold technical or private text, so it only goes to the log.
 */
export function ownerErrorMessage(err: unknown, logger: Logger): string {
  if (err instanceof Error && typeof (err as { statusCode?: unknown }).statusCode === "number") return err.message;
  logger.error({ err }, "Telegram action failed");
  return "Something went wrong. Please try again.";
}
