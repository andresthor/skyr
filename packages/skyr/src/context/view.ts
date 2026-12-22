/**
 * The measured context as lines: Pi's total, then a table of the parts. Token counts are whole,
 * so the parts and `other` add up to the total on screen. A narrow pane cuts names before numbers.
 */

import type { ContextUsage } from "@earendil-works/pi-coding-agent";
import {
  sliceByColumn,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { glyphsOf } from "../ui/caps.js";
import { fitToWidth } from "../ui/fit.js";
import { type Paint, styled, type Token } from "../ui/palette.js";
import type { Measured, Part } from "./measure.js";

const CELLS = 8;
/** The narrowest a name is cut to before a column of numbers is given up for it. */
const NAME_COLS = 12;

interface Row {
  name: string;
  tokens: number;
  path?: boolean;
  child?: boolean;
}

const count = (n: number) => n.toLocaleString("en-US");

export function contextLines(
  { parts, sent }: Measured,
  { tokens, contextWindow }: ContextUsage,
  paint: Paint,
  width: number,
): string[] {
  const glyphs = glyphsOf(paint.mode);
  const ink = (text: string, token: Token, bold = false) =>
    styled(paint, text, { fg: paint.theme.colors[token], bold });
  const wrap = (text: string, token: Token, bold = false) =>
    wrapTextWithAnsi(text, Math.max(1, width - 1)).map(
      (line) => ` ${ink(line, token, bold)}`,
    );
  const total = sent ? tokens : null;
  const estimated = parts.reduce((all, part) => all + part.tokens, 0);
  // Shares are of what is in use: of a large window every part would round to nothing
  const whole = Math.max(1, estimated, total ?? 0);
  const percent = (n: number, of: number) => `${((n / of) * 100).toFixed(1)}%`;
  const lines =
    total === null
      ? wrap(
          `Total unknown until the next reply${glyphs.sep}window ${count(contextWindow)} tokens`,
          "text",
          true,
        )
      : wrap(
          [
            `${count(total)} of ${count(contextWindow)} tokens`,
            percent(total, contextWindow),
            `${count(Math.max(0, contextWindow - total))} free`,
          ].join(glyphs.sep),
          "text",
          true,
        );
  lines.push(
    ...wrap("~ marks an estimate; shares are of the tokens in use", "muted"),
    "",
  );

  const rows: Row[] = parts.flatMap((part: Part) => [
    part,
    ...(part.items ?? []).map((item) => ({ ...item, child: true })),
  ]);
  if (total !== null && estimated <= total)
    rows.push({ name: "other", tokens: total - estimated });

  const cells = rows.map((row) => ({
    ...row,
    label: `${row.child ? "  " : ""}${row.name}`,
    amount: `~${count(row.tokens)}`,
    part: percent(row.tokens, whole),
  }));
  const widest = (of: (cell: (typeof cells)[number]) => string) =>
    Math.max(...cells.map((cell) => visibleWidth(of(cell))));
  const labelCols = widest((c) => c.label);
  const amountCols = widest((c) => c.amount);
  const partCols = widest((c) => c.part);
  const wanted = Math.min(labelCols, NAME_COLS);
  // 1 of padding, then 2 before each column
  const withShare = width - 1 - amountCols - 2 - partCols - 2 >= wanted;
  const withBar =
    withShare && width - 1 - amountCols - partCols - CELLS - 6 >= wanted;
  const taken =
    1 +
    amountCols +
    2 +
    (withShare ? partCols + 2 : 0) +
    (withBar ? CELLS + 2 : 0);
  const room = Math.max(1, Math.min(labelCols, width - taken));

  const fitName = (label: string, path: boolean) => {
    const over = visibleWidth(label) - room;
    if (over <= 0) return label;
    const keep = room - visibleWidth(glyphs.ellipsis);
    if (!path || keep <= 0) return fitToWidth(label, room, glyphs.ellipsis);
    const indent = "  ";
    const tail = Math.max(0, keep - indent.length);
    return `${indent}${glyphs.ellipsis}${sliceByColumn(label, visibleWidth(label) - tail, tail, true)}`;
  };
  const bar = (n: number) => {
    // Anything at all shows as a cell, so a small part is not drawn as nothing
    const on = Math.min(
      CELLS,
      n > 0 ? Math.max(1, Math.round((n / whole) * CELLS)) : 0,
    );
    return (
      ink(glyphs.meter.on.repeat(on), "text") +
      ink(glyphs.meter.off.repeat(CELLS - on), "dim")
    );
  };
  for (const cell of cells) {
    const name = fitName(cell.label, cell.path === true);
    const pad = " ".repeat(Math.max(0, room - visibleWidth(name)));
    lines.push(
      [
        ` ${ink(name, cell.child ? "muted" : "text")}${pad}`,
        ink(cell.amount.padStart(amountCols), "text"),
        ...(withShare ? [ink(cell.part.padStart(partCols), "muted")] : []),
        ...(withBar ? [bar(cell.tokens)] : []),
      ].join("  "),
    );
  }
  if (total !== null && estimated > total)
    lines.push(
      "",
      ...wrap(
        `The estimates come to ${count(estimated)}, ${count(estimated - total)} more than the total, so there is no "other".`,
        "warning",
      ),
    );
  if (total === null)
    lines.push(
      "",
      ...wrap(`The parts come to ~${count(estimated)} tokens.`, "muted"),
    );
  lines.push("");
  return lines;
}
