import { randomBytes } from "node:crypto";
import { sanitizeBlock } from "../ui/text.js";

/**
 * `text` between two markers named `<prefix>-<nonce>`, as lines, with the nonce removed from the
 * text, so nothing inside can pass for the end. A header names `marker` to say where the words are.
 */
export function fence(
  prefix: string,
  text: string,
): { marker: string; lines: string[] } {
  const nonce = randomBytes(6).toString("hex");
  const marker = `${prefix}-${nonce}`;
  return {
    marker,
    lines: [
      `<<${marker}`,
      sanitizeBlock(text).replaceAll(nonce, ""),
      `${marker}>>`,
    ],
  };
}
