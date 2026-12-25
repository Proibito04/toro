import pino from "pino";
import { errorDetails } from "./errors.js";

/** grammY errors hold the request that failed (E5). Telegram's explanation stays, but it can quote a piece of the text. */
function serializeError(err: Error & { description?: string }) {
  if (err?.name !== "GrammyError" && err?.name !== "HttpError") return pino.stdSerializers.err(err);
  return { ...errorDetails(err), description: err.description?.replace(/".*"/s, '"[redacted]"') };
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
