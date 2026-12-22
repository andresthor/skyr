/**
 * Subagents as lines. Running ones, and failed ones, for the bar; running ones for the `/subagents`
 * listing, sanitized; ended ones as ledger records, for a call's row and a delivered answer.
 */
import type { BarRow } from "../chrome/bar.js";
import { glyphsOf, type Mark, tierOf } from "../ui/caps.js";
import { fitToWidth } from "../ui/fit.js";
import {
  formatDuration,
  formatElapsed,
  formatTokens,
  plural,
} from "../ui/format.js";
import type { Fact, RecordSpec } from "../ui/record.js";
import { failedRow, plainRow, type Row, type ToolView } from "../ui/row.js";
import { sanitize, sanitizeBlock } from "../ui/text.js";
import type { Told } from "./result.js";
import {
  endedWithoutAnswer,
  labelOf,
  progressOf,
  type RunSnapshot,
} from "./store.js";

const LISTING_WIDTH = 100;

/** One line per running child, `<mark> <state> <label> · <progress> · <elapsed> · <id>` with the tier's mark and separator; undefined when none. */
export function listingLines(
  runs: readonly RunSnapshot[],
  now: number,
): string[] | undefined {
  if (runs.length === 0) return undefined;
  const { mark, sep, ellipsis } = glyphsOf(tierOf(process.env));
  return runs.map((run) => {
    // The background flag leads, since the width may cut the label
    const state =
      run.status === "queued"
        ? `${mark.queued} queued`
        : `${mark.running} running${run.background ? " &" : ""}`;
    const progress = progressOf(run);
    const line = [
      `${state} ${labelOf(run)}`,
      ...(progress ? [progress] : []),
      formatElapsed(now - run.startedAt),
      run.id.slice(0, 8),
    ].join(sep);
    return fitToWidth(sanitize(line), LISTING_WIDTH, ellipsis);
  });
}

/** A live run as a bar row; a run that ended without an answer, as a failed one. */
export function barRow(run: RunSnapshot): BarRow {
  const failed = endedWithoutAnswer(run);
  const now =
    run.status === "queued"
      ? run.behind && `behind ${run.behind}`
      : run.activity === "unknown"
        ? "stalled"
        : run.tool;
  return {
    id: run.id,
    mark: failed ? "failed" : run.status === "queued" ? "queued" : "running",
    label: sanitize(labelOf(run)),
    background: run.background === true,
    ...(now && { now: sanitize(now) }),
    ...(failed && { why: sanitize(run.error ?? "failed") }),
    turns: run.turns,
    tools: run.toolCalls,
    startedAt: run.startedAt,
    ...(run.endedAt !== undefined && { endedAt: run.endedAt }),
  };
}

/** An ended run's mark, by the status the model reads, in the order a call's header counts them. */
const OUTCOME_MARK = {
  done: "done",
  empty: "failed",
  failed: "failed",
  stopped: "stopped",
} as const satisfies Record<string, Mark>;

/** Stopped, answered, ended without an answer, or failed. */
function outcomeOf(run: RunSnapshot): keyof typeof OUTCOME_MARK {
  if (run.status === "aborted") return "stopped";
  if (run.status !== "done") return "failed";
  return run.error === undefined ? "done" : "empty";
}

/** The 8 characters of a run's id that a record, a frame and a lookup share. */
export const idOf = (run: RunSnapshot) => sanitize(run.id.slice(0, 8));

/** A recovered run has no counters or start time. */
const recoveredRun = (run: RunSnapshot) => run.recovered || run.startedAt === 0;

/**
 * One ended run as a ledger record: its label, why it gave no answer if it gave none, its
 * counters, tokens and time, and its id. A recovered run says so in place of counters and time.
 */
export function laneRecord(
  run: RunSnapshot,
  branch?: RecordSpec["branch"],
): RecordSpec {
  const recovered = recoveredRun(run);
  const facts: Fact[] = [
    ...(run.error ? [fact(run.error, "explain")] : []),
    ...(recovered
      ? [fact("recovered after a restart", "measure")]
      : [
          fact(plural(run.turns, "turn"), "measure"),
          fact(plural(run.toolCalls, "tool"), "measure"),
        ]),
    fact(formatTokens(run.tokens), "measure"),
    ...(!recovered && run.endedAt !== undefined
      ? [fact(formatDuration(run.endedAt - run.startedAt), "measure")]
      : []),
  ];
  return {
    mark: OUTCOME_MARK[outcomeOf(run)],
    ...(branch && { branch }),
    subject: [sanitize(labelOf(run))],
    subjectKind: "text",
    facts,
    handle: idOf(run),
  };
}

/** A call's ended runs as the head of its lane tree: the shared mark or `mixed`, and the totals. */
export function headRecord(runs: readonly RunSnapshot[]): RecordSpec {
  const outcomes = runs.map(outcomeOf);
  const counts = Object.keys(OUTCOME_MARK).flatMap((outcome) => {
    const n = outcomes.filter((o) => o === outcome).length;
    return n > 0 ? [`${n} ${outcome}`] : [];
  });
  const marks = new Set(outcomes.map((o) => OUTCOME_MARK[o]));
  const [only] = marks;
  const agents = [...new Set(runs.flatMap((run) => run.agent ?? []))];
  const tokens = runs.reduce((sum, run) => sum + run.tokens, 0);
  const wall = runs.some(recoveredRun)
    ? undefined
    : Math.max(...runs.map((run) => run.endedAt ?? run.startedAt)) -
      Math.min(...runs.map((run) => run.startedAt));
  return {
    mark: marks.size === 1 && only ? only : "mixed",
    subject: [plural(runs.length, "lane")],
    subjectKind: "text",
    count: runs.length,
    facts: [
      ...(agents.length > 0
        ? [fact(sanitize(agents.join(", ")), "extra")]
        : []),
      ...counts.map((count) => fact(count, "explain")),
      fact(formatTokens(tokens), "measure"),
      ...(wall === undefined ? [] : [fact(formatDuration(wall), "measure")]),
    ],
  };
}

/** A background run as the call that started it shows it: queued or running, with its id. */
export function startedRecord(
  run: RunSnapshot,
  branch?: RecordSpec["branch"],
): RecordSpec {
  return {
    mark: run.status === "queued" ? "queued" : "running",
    ...(branch && { branch }),
    subject: [sanitize(labelOf(run))],
    subjectKind: "text",
    facts: [],
    handle: idOf(run),
  };
}

const fact = (text: string, kind: Fact["kind"]): Fact => ({
  text: sanitize(text),
  kind,
});

/**
 * A run that ended while no session was open: its answer as `deliveredRecord` shows it, else the
 * record of the run alone, since nothing was delivered.
 */
export const endedRecord = (run: RunSnapshot, body: string | undefined): Row =>
  outcomeOf(run) === "done"
    ? deliveredRecord(run, body)
    : { head: { ...laneRecord(run), verb: "agent", background: true } };

/**
 * A delivered answer as the record of the run that gave it: its lane, `← delivered`, and under it
 * the answer, which is shown only for a run that gave one. Delivery explains the mark of a run
 * that answered and is decoration on one that did not, where its reason comes first.
 */
export function deliveredRecord(
  run: RunSnapshot,
  body: string | undefined,
): Row {
  const { from } = glyphsOf(tierOf(process.env));
  const lane = laneRecord(run);
  const answered = outcomeOf(run) === "done";
  return {
    head: {
      ...lane,
      verb: "agent",
      background: true,
      facts: [
        {
          text: `${from} delivered`,
          kind: answered ? "explain" : "extra",
          accent: true,
        },
        ...lane.facts,
      ],
    },
    ...(answered && body
      ? {
          rail: {
            lines: sanitizeBlock(body).split("\n"),
            collapsed: 2,
            ink: "markdown" as const,
          },
        }
      : {}),
  };
}

/** What a row says of a message for one child that did not simply land. */
const TOLD_FACT = {
  landed: undefined,
  waiting: "waiting for its turn to write",
  unconfirmed: "not confirmed",
  finished: "had finished",
} as const satisfies Record<Told["outcome"], string | undefined>;

const TOLD_MARK = {
  landed: "done",
  waiting: "queued",
  unconfirmed: "mixed",
  finished: "failed",
} as const satisfies Record<Told["outcome"], Mark>;

/** `details` can be `{}` from a call that threw, or any shape a saved session holds. */
function toldOf(details: unknown): Told[] | undefined {
  const isTold = (entry: unknown): entry is Told =>
    typeof entry === "object" &&
    entry !== null &&
    "id" in entry &&
    typeof entry.id === "string" &&
    "label" in entry &&
    typeof entry.label === "string" &&
    "outcome" in entry &&
    typeof entry.outcome === "string" &&
    Object.hasOwn(TOLD_MARK, entry.outcome);
  return Array.isArray(details) && details.length > 0 && details.every(isTold)
    ? details
    : undefined;
}

/** The record of a `tell_subagents` call: who was told, what did not land, and the message. */
export function tellRow({
  args,
  settled,
}: ToolView<{ to: string[]; message: string }>): Row {
  const head = { verb: "tell", subjectKind: "text" } as const;
  const rail =
    typeof args.message === "string" && args.message !== ""
      ? {
          rail: {
            lines: sanitizeBlock(args.message).split("\n"),
            collapsed: 1,
            ink: "muted" as const,
          },
        }
      : {};
  const named = Array.isArray(args.to)
    ? args.to.map((id) => sanitize(String(id))).join(" ")
    : "";
  if (!settled)
    return {
      head: { ...head, mark: "running", subject: [named], facts: [] },
      ...rail,
    };
  const told = toldOf(settled.details);
  if (!told)
    return {
      ...(settled.isError ? failedRow : plainRow)(
        { ...head, subject: [named] },
        settled,
        "tell_subagents",
      ),
      ...rail,
    };
  const record = ({ id, label, outcome }: Told): RecordSpec => ({
    mark: TOLD_MARK[outcome],
    subject: [sanitize(label)],
    subjectKind: "text",
    facts: TOLD_FACT[outcome] ? [fact(TOLD_FACT[outcome], "explain")] : [],
    handle: sanitize(id.slice(0, 8)),
  });
  const [only] = told;
  // The call is over, even where a writer still waits
  const marks = new Set(
    told.map(({ outcome }) =>
      outcome === "waiting" ? "done" : TOLD_MARK[outcome],
    ),
  );
  const [first] = marks;
  const mark = marks.size === 1 && first ? first : "mixed";
  if (told.length === 1 && only)
    return { head: { ...record(only), verb: "tell", mark }, ...rail };
  return {
    head: {
      ...head,
      mark,
      subject: [plural(told.length, "lane")],
      count: told.length,
      facts: [],
    },
    children: told.map((entry, i) => ({
      ...record(entry),
      branch: i === told.length - 1 ? "last" : "mid",
    })),
    ...rail,
  };
}
