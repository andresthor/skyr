import { tierOf } from "./caps.js";

/**
 * Pi's colouring of the lines of a diff in its display format; undefined where the terminal
 * gets no colour or Pi cannot colour, and `lines` are to be drawn plain. They are file content:
 * the caller sanitizes them first.
 */
export function colourDiff(
  lines: readonly string[],
  renderDiff: (diff: string) => string,
): string[] | undefined {
  if (tierOf(process.env) !== "color") return undefined;
  try {
    return renderDiff(lines.join("\n")).split("\n");
  } catch {
    // Pi's diff colours come from its global theme; without it the text is still the diff
    return undefined;
  }
}
