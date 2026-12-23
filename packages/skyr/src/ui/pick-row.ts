import { visibleWidth } from "@earendil-works/pi-tui";
import { glyphsOf } from "./caps.js";
import { fitToWidth } from "./fit.js";
import { type Paint, selected, styled } from "./palette.js";

/**
 * One selectable row of a box's list: `text`, cut to leave room for `end` at the right edge.
 * Both arrive sanitized.
 */
export function pickRow(
  paint: Paint,
  text: string,
  end: string,
  isSelected: boolean,
  width: number,
): string {
  const { ellipsis, now } = glyphsOf(paint.mode);
  const tail = end ? `  ${end} ` : " ";
  const room = Math.max(0, width - 3 - visibleWidth(tail));
  const label = fitToWidth(text, room, ellipsis);
  const gap = " ".repeat(Math.max(0, room - visibleWidth(label)));
  const row = (lead: string) =>
    fitToWidth(` ${lead} ${label}${gap}${tail}`, width, ellipsis);
  if (!isSelected)
    return styled(paint, row(" "), { fg: paint.theme.colors.muted });
  const line = row(now);
  return selected(paint, line, line);
}
