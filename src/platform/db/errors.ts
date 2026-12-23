/** An error's Postgres code (SQLSTATE), even if Drizzle wraps it in another error. */
export function pgErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    if ("code" in current && typeof current.code === "string") return current.code;
    current = current.cause;
  }
  return undefined;
}

/** Unique constraint violation (23505). */
export const isUniqueViolation = (error: unknown) => pgErrorCode(error) === "23505";
