/**
 * Runs an operation with a time limit. Needed because some dependencies hang instead of failing
 * (e.g. ioredis with Redis unreachable).
 * Note: when time runs out the operation is not cancelled, we just stop waiting for it.
 */
export async function withTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label}: nessuna risposta entro ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([operation(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
