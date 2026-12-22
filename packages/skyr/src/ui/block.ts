/**
 * The head line of a block of tool calls: the anchor at the left edge in the block's state, and
 * a sentence of what the calls did, counted by kind in the order each kind first appears:
 * `● Read 2 files, ran 3 commands · 1 failed`.
 */
import { glyphsOf, type Mark } from "./caps.js";
import { fitToWidth } from "./fit.js";
import { plural } from "./format.js";
import { markToken, type Paint, styled } from "./palette.js";
import type { RecordSpec } from "./record.js";

/** What a verb's calls did, by count: the past tense a reader expects, and the thing counted. */
const DID: Readonly<Record<string, (n: number) => string>> = {
  bash: (n) => `ran ${plural(n, "command")}`,
  read: (n) => `read ${plural(n, "file")}`,
  edit: (n) => `edited ${plural(n, "file")}`,
  write: (n) => `wrote ${plural(n, "file")}`,
  grep: (n) => `searched ${plural(n, "pattern")}`,
  find: (n) => `found files ${n === 1 ? "once" : `${n} times`}`,
  ls: (n) => `listed ${plural(n, "folder")}`,
  search: (n) => `searched the web${n === 1 ? "" : ` ${n} times`}`,
  fetch: (n) => `fetched ${plural(n, "page")}`,
  agent: (n) => `ran ${plural(n, "agent")}`,
  tell: (n) => `told ${plural(n, "agent")}`,
  advise: () => "asked the advisor",
  ask: () => "asked you",
  stop: (n) => `stopped ${plural(n, "run")}`,
};

/** What a verb's calls that moved to the background did. */
const STARTED: Readonly<Record<string, (n: number) => string>> = {
  bash: (n) => `started ${plural(n, "background command")}`,
  agent: (n) => `started ${plural(n, "background agent")}`,
};

/** How a verb nobody listed reads: by name, or as a tool when the host drew the row. */
const unlisted = (verb: string | undefined, n: number) =>
  verb === undefined
    ? `used ${plural(n, "tool")}`
    : `used ${verb} ${n === 1 ? "once" : `${n} times`}`;

/** The block's state: running while any call runs, else from how its calls ended. */
function stateOf(marks: readonly Mark[]): Mark {
  if (marks.some((m) => m === "running" || m === "queued")) return "running";
  const failed = marks.filter((m) => m === "failed").length;
  if (failed === marks.length && failed > 0) return "failed";
  if (failed > 0 || marks.includes("mixed")) return "mixed";
  if (marks.length > 0 && marks.every((m) => m === "stopped")) return "stopped";
  return "done";
}

/** The sentence: each kind's count in the order it first appears, the first word capitalised. */
function blockSentence(heads: readonly (RecordSpec | undefined)[]): string {
  const counts = new Map<
    string,
    { verb: string | undefined; background: boolean; n: number }
  >();
  for (const head of heads) {
    const verb = head?.verb;
    const background = head?.background === true;
    const key = `${background ? "&" : ""}${verb ?? ""}`;
    const n = head?.count ?? 1;
    const seen = counts.get(key);
    if (seen) seen.n += n;
    else counts.set(key, { verb, background, n });
  }
  const parts = [...counts.values()].map(({ verb, background, n }) => {
    const said = verb && (background ? STARTED : DID)[verb];
    return said ? said(n) : unlisted(verb, n);
  });
  const sentence = parts.join(", ");
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

/** The head line, cut to the width with the pad Pi leaves a self-framed row to apply. */
export function drawBlockHead(
  paint: Paint,
  heads: readonly (RecordSpec | undefined)[],
  width: number,
  pad: number,
): string {
  const { anchor, ellipsis, sep } = glyphsOf(paint.mode);
  // A call that moved work to the background is done; the work reports back on its own
  const marks = heads.map((h) =>
    h?.background && h.mark === "running" ? "done" : (h?.mark ?? "done"),
  );
  const state = stateOf(marks);
  const failed = marks.filter((m) => m === "failed").length;
  const running = state === "running";
  const tail = [
    ...(running
      ? [styled(paint, ellipsis, { fg: paint.theme.colors.muted })]
      : []),
    ...(failed > 0
      ? [
          styled(paint, sep, { fg: paint.theme.colors.muted }),
          styled(paint, `${failed} failed`, { fg: paint.theme.colors.error }),
        ]
      : []),
  ].join("");
  const line = `${styled(paint, anchor, { fg: paint.theme.colors[markToken[state]] })} ${styled(paint, blockSentence(heads), { fg: paint.theme.colors.text, bold: true })}${tail}`;
  return `${" ".repeat(pad)}${fitToWidth(line, Math.max(0, width - 2 * pad), ellipsis)}`;
}
