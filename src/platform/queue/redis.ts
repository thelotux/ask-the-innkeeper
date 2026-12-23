import IORedis from "ioredis";
import type { Logger } from "../observability/logger";

/**
 * - `client`: connections with short commands (API, queue producers, health checks).
 * - `blocking`: BullMQ Worker connections, which use long blocking commands.
 */
export type RedisRole = "client" | "blocking";

/**
 * After this long without a response, a socket with commands in flight is considered dead: ioredis
 * destroys it and reconnects. It covers "half-open" connections (a proxy or load balancer that
 * keeps the socket open after Redis is gone), where the client never gets an error. Not used on
 * blocking connections, where a long wait is normal.
 */
const CLIENT_SOCKET_TIMEOUT_MS = 5_000;

/**
 * Redis connection for BullMQ.
 * Since BullMQ 6, ioredis must be installed separately and passed as an instance.
 * `maxRetriesPerRequest: null` is required by Workers: with Redis unreachable, commands wait for
 * the reconnection instead of failing, so anyone using them for a check must apply their own
 * timeout (see withTimeout).
 */
export function createRedis(url: string, logger: Logger, role: RedisRole = "client"): IORedis {
  const redis = new IORedis(url, {
    maxRetriesPerRequest: null,
    ...(role === "client" ? { socketTimeout: CLIENT_SOCKET_TIMEOUT_MS } : {}),
  });
  // Without a listener, ioredis prints "Unhandled error event" at every reconnection attempt.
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
