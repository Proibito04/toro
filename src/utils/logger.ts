import pino from "pino";
import { errorDetails } from "./errors.js";

/** An error of grammY, or one that carries it, because pino also writes the messages of the causes. */
function fromTelegram(err: unknown, depth = 0): boolean {
  if (!(err instanceof Error)) return false;
  const { name, cause, error } = err as Error & { error?: unknown };
  return name === "GrammyError" || name === "HttpError" || depth > 9 || [cause, error].some((e) => fromTelegram(e, depth + 1));
}

/**
 * A grammY error holds the request that failed, or the address with the bot token. Telegram's explanation can quote
 * the text or a link with a token, in any quotes or none, so nothing of it is kept (E5).
 */
function serializeError(err: Error) {
  return fromTelegram(err) ? errorDetails(err) : pino.stdSerializers.err(err);
}

export function createLogger(level: string = "info", destination?: pino.DestinationStream) {
  const serializers = { err: serializeError };
  const isPretty =
    !destination && process.stdout.isTTY && process.env.NODE_ENV !== "test" && level !== "silent";

  if (isPretty) {
    return pino({
      level,
      serializers,
      transport: {
        target: "pino-pretty",
        options: {
          colorize: true,
          translateTime: "SYS:HH:MM:ss",
          ignore: "pid,hostname",
        },
      },
    });
  }

  return destination ? pino({ level, serializers }, destination) : pino({ level, serializers });
}

export type Logger = ReturnType<typeof createLogger>;
