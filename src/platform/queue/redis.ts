import IORedis from "ioredis";
import type { Logger } from "../observability/logger";

/**
 * - `client`: connessioni con comandi brevi (API, producer delle code, health check).
 * - `blocking`: connessioni dei Worker BullMQ, che usano comandi bloccanti lunghi.
 */
export type RedisRole = "client" | "blocking";

/**
 * Oltre questo tempo senza risposte, un socket con comandi in corso è considerato morto:
 * ioredis lo distrugge e si riconnette. Copre le connessioni "mezze aperte" (un proxy o un
 * load balancer che tiene aperto il socket dopo che Redis è sparito), in cui il client
 * non riceve mai un errore. Non si usa sulle connessioni bloccanti, dove un'attesa lunga è normale.
 */
const CLIENT_SOCKET_TIMEOUT_MS = 5_000;

/**
 * Connessione Redis per BullMQ.
 * Da BullMQ 6 ioredis va installato a parte e passato come istanza.
 * `maxRetriesPerRequest: null` è richiesto dai Worker: con Redis irraggiungibile i comandi
 * restano in attesa della riconnessione invece di fallire, quindi chi li usa per un controllo
 * deve applicare un proprio timeout (vedi withTimeout).
 */
export function createRedis(url: string, logger: Logger, role: RedisRole = "client"): IORedis {
  const redis = new IORedis(url, {
    maxRetriesPerRequest: null,
    ...(role === "client" ? { socketTimeout: CLIENT_SOCKET_TIMEOUT_MS } : {}),
  });
  // Senza un listener, ioredis stampa "Unhandled error event" a ogni tentativo di riconnessione.
  redis.on("error", (error) => {
    logger.warn({ err: error, role }, "errore di connessione a Redis");
  });
  return redis;
}

export async function pingRedis(redis: IORedis): Promise<void> {
  const reply = await redis.ping();
  if (reply !== "PONG") {
    throw new Error(`Redis ha risposto "${reply}" al ping`);
  }
}
