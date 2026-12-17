import { timingSafeEqual } from "node:crypto";

/** Confronto a tempo costante: il tempo di risposta non rivela quanti caratteri sono giusti. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
