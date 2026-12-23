import pino, { type Logger } from "pino";

export type { Logger };

/**
 * Structured (JSON) logger shared by the API and the worker.
 * In development, pipe the output to pino-pretty to make it readable.
 */
export function createLogger(options: { name: string; level: string }): Logger {
  return pino({
    name: options.name,
    level: options.level,
    base: { service: options.name },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: ["*.password", "*.authorization", "req.headers.authorization", "req.headers.cookie"],
      censor: "[redacted]",
    },
  });
}
