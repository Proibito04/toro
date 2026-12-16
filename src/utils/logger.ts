import pino from "pino";

export function createLogger(level: string = "info", destination?: pino.DestinationStream) {
  const isPretty =
    !destination && process.stdout.isTTY && process.env.NODE_ENV !== "test" && level !== "silent";

  if (isPretty) {
    return pino({
      level,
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

  return destination ? pino({ level }, destination) : pino({ level });
}

export type Logger = ReturnType<typeof createLogger>;
