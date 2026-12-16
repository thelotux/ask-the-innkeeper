import type { Logger } from "../observability/logger";

type Cleanup = () => Promise<void>;

/**
 * Chiusura ordinata su SIGINT/SIGTERM: le risorse si chiudono nell'ordine inverso
 * a quello in cui sono state registrate (prima si smette di accettare lavoro,
 * poi si chiudono code e database).
 */
export function registerShutdown(logger: Logger, cleanups: Cleanup[]): void {
  let shuttingDown = false;

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "chiusura in corso");

    for (const cleanup of [...cleanups].reverse()) {
      try {
        await cleanup();
      } catch (error) {
        logger.error({ err: error }, "errore durante la chiusura");
      }
    }

    logger.info("chiuso");
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}
