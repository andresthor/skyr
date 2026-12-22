/** The ledger row of Pi's `bash`, and of the job skyr's `bash` moves to the background. */
import { visibleWidth } from "@earendil-works/pi-tui";
import { MOVED_WHY, type MovedBy } from "../../front.js";
import { isShellSnapshot, titleOf } from "../../shells/store.js";
import { shellRow } from "../../shells/view.js";
import { glyphsOf, tierOf } from "../../ui/caps.js";
import { plural } from "../../ui/format.js";
import type { Fact } from "../../ui/record.js";
import {
  durationFact,
  failedRow,
  type Head,
  type Row,
  type ToolView,
} from "../../ui/row.js";
import { sanitize } from "../../ui/text.js";
import {
  detailsOf,
  limited,
  numOf,
  outputLines,
  strOf,
  textOf,
  withoutNotice,
} from "./shapes.js";

interface BashArgs {
  command: string;
  timeout: number;
}

const TAIL_LINES = 3;

/** An output this short says what it is on the record itself. */
const INLINE_WIDTH = 40;

/** A line that names what went wrong, which a failure's rail starts at rather than at npm's last words. */
const REASON =
  /\b(?:error|errors|fail|failed|failure|fatal|exception|panic|denied|not found|missing|cannot|can't|unable)\b|✖|✗/i;

/** The notice Pi ends truncated output with. */
const CUT = /\n\n\[Showing [^\n]*\]$/;

/** The sentence Pi ends a failed call's text with, as a paragraph of its own. */
const STATUS =
  /(?:^|\n\n)Command (?:exited with code (-?\d+)|(aborted)|timed out after (\d+(?:\.\d+)?) seconds|(terminated without an exit code))$/;

/** Why a failed call failed, from Pi's status sentence; the structured exit code never reaches a renderer. */
function statusOf(
  text: string,
): { why: string; stopped: boolean; output: string } | undefined {
  const found = STATUS.exec(text);
  if (!found) return undefined;
  const [, code, aborted, seconds] = found;
  const output = text.slice(0, found.index);
  if (code !== undefined)
    return { why: `exit ${code}`, stopped: false, output };
  if (aborted) return { why: "aborted", stopped: true, output };
  if (seconds !== undefined)
    return { why: `timed out after ${seconds}s`, stopped: false, output };
  return { why: "no exit status", stopped: false, output };
}

/** Where Pi kept the full output of a cut call, as the line a rail ends with. */
const logLines = (path: string | undefined): string[] =>
  path === undefined ? [] : [`log ${sanitize(path)}`];

const BASH_DETAILS = {
  truncation: "truncation",
  fullOutputPath: "string",
} as const;

const isMovedBy = (value: unknown): value is MovedBy =>
  typeof value === "string" && Object.hasOwn(MOVED_WHY, value);

export function bashView({
  args,
  settled,
  partial,
  expanded,
}: ToolView<BashArgs>): Row | undefined {
  const head: Head = {
    verb: "bash",
    subject: [titleOf(strOf(args.command) ?? "")],
    subjectKind: "text",
  };
  if (!settled) {
    const timeout = numOf(args.timeout);
    // Collapsed, a running row is its record alone, as it settles: output that showed only while a
    // quick call ran would flash and vanish. Expanded, it follows the output
    const tail = expanded
      ? outputLines(textOf(partial ?? [])).slice(-TAIL_LINES)
      : [];
    return {
      head: {
        ...head,
        mark: "running",
        facts:
          timeout === undefined
            ? []
            : [{ text: `timeout ${timeout}s`, kind: "extra" }],
      },
      ...(tail.length > 0
        ? {
            rail: { lines: tail, collapsed: TAIL_LINES, ink: "muted" as const },
          }
        : {}),
    };
  }
  const details = detailsOf(settled.details, BASH_DETAILS);
  if (!details) return undefined;
  if (isShellSnapshot(details.job))
    return shellRow(details.job, {
      verb: "bash",
      expanded,
      moved: isMovedBy(details.movedBy) ? details.movedBy : "limit",
    });
  const text = textOf(settled.content);
  const cut = limited(details);
  const fullOutput = strOf(details.fullOutputPath);
  if (settled.isError) {
    const status = statusOf(text);
    if (!status) return failedRow(head, settled, "bash");
    // A thrown failure carries no details, but its text keeps the notice for cut output
    const cutHere = cut || CUT.test(status.output);
    const output = cutHere ? withoutNotice(status.output) : status.output;
    return {
      head: {
        ...head,
        mark: status.stopped ? "stopped" : "failed",
        facts: [
          { text: status.why, kind: "explain" },
          ...(cutHere ? [{ text: "truncated", kind: "extra" } as const] : []),
          ...durationFact(settled),
        ],
      },
      rail: failureRail(outputLines(output), fullOutput, expanded),
    };
  }
  const output = cut ? withoutNotice(text) : text;
  const facts: Fact[] = [
    ...(cut ? [{ text: "truncated", kind: "extra" } as const] : []),
    ...durationFact(settled),
  ];
  const lines = output.trim() === "(no output)" ? [] : outputLines(output);
  const only = lines.length === 1 ? sanitize(lines[0] ?? "").trim() : "";
  // A settled success is one line; what it printed is under ctrl+o, or on the line when it is short
  const summary: Fact[] =
    only !== "" && visibleWidth(only) <= INLINE_WIDTH
      ? [
          {
            text: `${glyphsOf(tierOf(process.env)).to} ${only}`,
            kind: "measure",
          },
        ]
      : lines.length > 0
        ? [{ text: plural(lines.length, "line"), kind: "measure" }]
        : [];
  return {
    head: {
      ...head,
      mark: "done",
      facts: expanded ? facts : [...summary, ...facts],
    },
    ...(expanded && lines.length > 0
      ? {
          rail: {
            lines,
            foot: logLines(fullOutput),
            collapsed: lines.length,
            ink: "muted" as const,
          },
        }
      : {}),
  };
}

/**
 * A failed call's rail: collapsed, from the first line that names what went wrong, so the reason
 * shows before the boilerplate after it, under a count of the lines above it; or its last lines
 * when no line names it; expanded, all of it. The log path stays in reach either way.
 */
function failureRail(
  lines: readonly string[],
  fullOutput: string | undefined,
  expanded: boolean,
): NonNullable<Row["rail"]> {
  const at = expanded ? -1 : lines.findIndex((line) => REASON.test(line));
  const shared = {
    foot: logLines(fullOutput),
    collapsed: TAIL_LINES,
    ink: "muted",
  } as const;
  if (at < 0) return { ...shared, lines, tail: true };
  if (at === 0) return { ...shared, lines };
  const { ellipsis } = glyphsOf(tierOf(process.env));
  return {
    ...shared,
    // One more, so the count above takes no line from the reason
    collapsed: TAIL_LINES + 1,
    lines: [`${ellipsis} ${plural(at, "earlier line")}`, ...lines.slice(at)],
  };
}
