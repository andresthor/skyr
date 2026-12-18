/**
 * Text that reaches a terminal or a model. The invisible characters stripped from anything a
 * model, a web page or a server produced are defined once, in `plain-text.ts`.
 */
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { clip, stripInvisible } from "./plain-text.js";

export { clip, quoted, stripInvisible } from "./plain-text.js";

/**
 * Body text drawn in a transcript: whole terminal sequences dropped and invisible characters
 * stripped, with newlines and tabs kept so the text can still be markdown.
 */
export function sanitizeBlock(raw: string): string {
  return stripInvisible(stripTerminalSequences(raw));
}

/**
 * One-line row text: drops whole terminal sequences, collapses whitespace, then strips
 * invisible characters. Newlines become spaces, so this is not for body text a model reads.
 */
export function sanitize(raw: string): string {
  // Whole sequences first: dropping the escape byte alone leaves the payload as visible text.
  return stripInvisible(stripTerminalSequences(raw).replace(/\s+/g, " "));
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: matching the escape byte is the point
const SGR = /\u001b\[[0-9;:]{0,40}m/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching the escape byte is the point
const SGR_RESET = /^\u001b\[0*m$/;
// Closes a colour another extension opened, which no theme style can
const RESET = `${String.fromCharCode(0x1b)}[0m`;

/**
 * `sanitize` for text whose colour is part of the message, such as another extension's status:
 * colour and attribute sequences stay, every other sequence and invisible character goes, and
 * a colour left open is closed.
 */
export function sanitizeStyled(raw: string): string {
  let out = "";
  let from = 0;
  let open = false;
  for (const found of raw.matchAll(SGR)) {
    out += sanitize(raw.slice(from, found.index)) + found[0];
    open = !SGR_RESET.test(found[0]);
    from = found.index + found[0].length;
  }
  out += sanitize(raw.slice(from));
  // Sanitizing the pieces apart leaves the spaces that met at a colour change side by side
  return `${out.replace(/ {2,}/g, " ").trim()}${open ? RESET : ""}`;
}

/** Server- or vendor-written text bound for a one-line message: sanitized, trimmed, clipped. */
export function oneLine(text: string, max: number): string {
  return clip(sanitize(text).trim(), max);
}

/** What a caught value says: an error's message, else its string form, which throws for an object without a prototype. */
export function describeCause(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  try {
    return String(cause);
  } catch {
    return "unknown error";
  }
}
