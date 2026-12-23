import { timingSafeEqual } from "node:crypto";

/** Constant-time comparison: the response time doesn't reveal how many characters are right. */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
