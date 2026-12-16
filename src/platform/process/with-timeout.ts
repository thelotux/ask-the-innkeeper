/**
 * Esegue un'operazione con un limite di tempo. Serve perché alcune dipendenze, invece di
 * fallire, restano in attesa (es. ioredis con Redis irraggiungibile).
 * Nota: allo scadere l'operazione non viene annullata, si smette solo di aspettarla.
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
