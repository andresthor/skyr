import { appendFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Appends `cause` to `<root>/error.log`, where failures nobody is awaiting end up. Never throws:
 * it runs on timers and stream events.
 */
export function logError(root: string, id: string, cause: unknown): void {
  const text = cause instanceof Error ? (cause.stack ?? cause.message) : cause;
  try {
    appendFileSync(
      join(root, "error.log"),
      `${new Date().toISOString()} ${id} ${String(text)}\n`,
    );
  } catch {
    // The root is the unwritable thing; there is no other place to say so.
  }
}
