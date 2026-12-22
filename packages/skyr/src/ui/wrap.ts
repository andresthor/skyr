import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { glyphsOf } from "./caps.js";
import { fitToWidth } from "./fit.js";
import { type Paint, styled, type Token } from "./palette.js";

/**
 * `text`, sanitized before, on rows of a box in one colour, set in by a column. A text that needs
 * more than `most` rows ends in an ellipsis.
 */
export function wrapped(
  paint: Paint,
  text: string,
  token: Token,
  width: number,
  most = Number.POSITIVE_INFINITY,
): string[] {
  const { ellipsis } = glyphsOf(paint.mode);
  const room = Math.max(1, width - 1);
  const lines = wrapTextWithAnsi(text, room);
  if (lines.length > most)
    lines.splice(
      most - 1,
      lines.length,
      fitToWidth(`${lines[most - 1]}${ellipsis}`, room, ellipsis),
    );
  return lines.map((line) =>
    styled(paint, fitToWidth(` ${line}`, width, ellipsis), {
      fg: paint.theme.colors[token],
    }),
  );
}
