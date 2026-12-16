import pino, { type Logger } from "pino";

export type { Logger };

/**
 * Logger strutturato (JSON) condiviso da API e worker.
 * In sviluppo l'output si rende leggibile passandolo a pino-pretty (vedi script dev).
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
