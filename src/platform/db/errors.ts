/** Il codice Postgres (SQLSTATE) di un errore, anche se Drizzle lo avvolge in un altro errore. */
export function pgErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    if ("code" in current && typeof current.code === "string") return current.code;
    current = current.cause;
  }
  return undefined;
}

/** Violazione di un vincolo unico (23505). */
export const isUniqueViolation = (error: unknown) => pgErrorCode(error) === "23505";
