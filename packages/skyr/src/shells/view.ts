/**
 * The jobs as rows: a bar row for each running, lingering or failed job, the `/shells` listing,
 * and what an opened bar row shows. Strings are sanitized; only the last is cut to a width.
 */
import type { BarRow, Look } from "../chrome/bar.js";
import { MOVED_WHY, type MovedBy } from "../front.js";
import { type Tail, tailReader } from "../tail.js";
import { glyphsOf, type Mark, tierOf } from "../ui/caps.js";
import { fitToWidth } from "../ui/fit.js";
import { formatDuration, formatElapsed } from "../ui/format.js";
import { styled, type Token } from "../ui/palette.js";
import type { Fact } from "../ui/record.js";
import type { Row } from "../ui/row.js";
import { sanitize, sanitizeBlock } from "../ui/text.js";
import { active, type ShellSnapshot, titleOf } from "./store.js";

const LOG_BYTES = 64 * 1024;

/**
 * A log as the lines a terminal would be left showing: each line's last carriage-return segment,
 * tabs as two spaces, and nothing that moves the cursor or styles the text.
 */
function logLines(text: string): string[] {
  const lines = text.split("\n").map((line) => {
    const shown = line.replace(/\r+$/, "");
    return sanitizeBlock(shown.slice(shown.lastIndexOf("\r") + 1))
      .replaceAll("\t", "  ")
      .trimEnd();
  });
  while (lines.at(-1) === "") lines.pop();
  return lines;
}

/** The end of a job's log, under its title and how it stands; `job` is the job as it is now. */
export function jobLook(
  first: ShellSnapshot,
  job: () => ShellSnapshot | undefined,
): Look {
  const read = tailReader(first.log, LOG_BYTES);
  let from: Tail | undefined;
  let log: string[] = [];
  const now = () => job() ?? first;
  const running = () => active(now());
  return {
    name: titleOf(first.command),
    state: () => endOf(now(), undefined).why,
    running,
    lines(width, paint) {
      const tail = read();
      if (tail !== from) {
        from = tail;
        log = logLines(tail?.text ?? "");
      }
      const { ellipsis } = glyphsOf(paint.mode);
      const line = (text: string, token: Token) =>
        ` ${styled(paint, fitToWidth(text, width - 1, ellipsis), { fg: paint.theme.colors[token] })}`;
      if (log.length === 0)
        return [line(running() ? "(no output yet)" : "(no output)", "muted")];
      return [
        ...(from?.cut
          ? [line(`${ellipsis} earlier output not shown`, "dim")]
          : []),
        ...log.map((text) => line(text, "text")),
      ];
    },
  };
}

/** A running or lingering job as a bar row; a job that exited non-zero, as a failed one. */
export function barRow(job: ShellSnapshot): BarRow {
  const failed = job.status === "failed";
  return {
    id: sanitize(job.id),
    mark: failed ? "failed" : "running",
    label: titleOf(job.command),
    background: true,
    ...(job.lingering && { now: "lingering" }),
    ...(failed && {
      why: job.exitCode === undefined ? "failed" : `exit ${job.exitCode}`,
    }),
    startedAt: job.startedAt,
    ...(job.endedAt !== undefined && { endedAt: job.endedAt }),
  };
}

function state(job: ShellSnapshot, now: number): string {
  if (job.lingering)
    return `running for ${formatElapsed(now - job.startedAt)}, lingering`;
  const after = formatDuration((job.endedAt ?? now) - job.startedAt);
  switch (job.status) {
    case "running":
      return `running for ${formatElapsed(now - job.startedAt)}`;
    case "done":
    case "failed":
      return `exited ${job.exitCode} after ${after}`;
    case "aborted":
      return `stopped after ${after}`;
    case "unknown":
      return `ended after ${after}, exit status lost`;
  }
}

/** Every job, running and lingering first, each as `<id> "<title>"`, its state and its log, joined by the tier's separator. */
export function listingLines(
  jobs: readonly ShellSnapshot[],
  now: number,
): string[] {
  if (jobs.length === 0) return ["No background jobs in this session."];
  const { sep } = glyphsOf(tierOf(process.env));
  return [...jobs.filter(active), ...jobs.filter((job) => !active(job))].map(
    (job) =>
      [
        `${sanitize(job.id)} "${titleOf(job.command)}"`,
        state(job, now),
        sanitize(job.log),
      ].join(sep),
  );
}

/**
 * How a job's life ended, for a transcript record: its mark and the words that explain it. A
 * running job on the record of the call that moved it says so, since that record is never
 * redrawn when the job ends; elsewhere a running job is still running.
 */
function endOf(
  job: ShellSnapshot,
  moved: MovedBy | "limit" | undefined,
): { mark: Mark; why: string; exit?: string } {
  const exit = job.exitCode === undefined ? undefined : `exit ${job.exitCode}`;
  if (job.lingering) return { mark: "mixed", why: "lingering", exit };
  switch (job.status) {
    case "running":
      return {
        mark: "running",
        why:
          moved === undefined
            ? "still running"
            : moved === "limit"
              ? "moved to the background"
              : MOVED_WHY[moved],
      };
    case "done":
      return { mark: "done", why: exit ?? "exited" };
    case "failed":
      return { mark: "failed", why: exit ?? "failed" };
    case "aborted":
      return {
        mark: "stopped",
        why: {
          user: "stopped by you",
          agent: "stopped by the agent",
          session: "ended with the session",
          pi: "ended with Pi",
        }[job.stopReason ?? "agent"],
      };
    case "unknown":
      return { mark: "mixed", why: "exit status lost" };
  }
}

/**
 * A job as a transcript record. `bash` is the message that told the model how a job ended, or
 * that it still runs; `stop` is the result of `bash_stop`. Only facts the snapshot holds are
 * shown, so a saved session draws the same on every resume. Expanded, the job's log is named.
 */
export function shellRow(
  job: ShellSnapshot,
  {
    verb,
    expanded,
    moved,
    delivered = true,
  }: {
    verb: "bash" | "stop";
    expanded: boolean;
    /** On the record of the call that became this job: what moved it. */
    moved?: MovedBy | "limit";
    /** Whether an ended job's record says that its end was delivered. */
    delivered?: boolean;
  },
): Row {
  const { mark, why, exit } = endOf(job, moved);
  const ended = mark !== "running";
  const { from } = glyphsOf(tierOf(process.env));
  const took =
    job.endedAt === undefined
      ? []
      : [
          {
            text: formatDuration(job.endedAt - job.startedAt),
            kind: "measure",
          } as const,
        ];
  const exited: Fact[] =
    exit !== undefined && why !== exit ? [{ text: exit, kind: "measure" }] : [];
  const facts: Fact[] =
    verb === "bash"
      ? [
          ...(ended && delivered
            ? [
                {
                  text: `${from} delivered`,
                  kind: mark === "done" ? "explain" : "extra",
                  accent: true,
                } as const,
              ]
            : []),
          { text: why, kind: mark === "done" ? "measure" : "explain" },
          ...exited,
          ...took,
        ]
      : [
          ...(mark === "stopped" && job.stopReason === "agent"
            ? [{ text: "stopped", kind: "explain" } as const]
            : [
                { text: "already ended", kind: "explain" } as const,
                { text: why, kind: "explain" } as const,
              ]),
          ...exited,
          ...took,
        ];
  return {
    head: {
      mark,
      verb,
      background: verb === "bash",
      subject: [titleOf(job.command)],
      subjectKind: "text",
      facts,
      handle: sanitize(job.id),
    },
    ...(expanded
      ? {
          rail: {
            lines: [`log ${sanitize(job.log)}`],
            collapsed: 0,
            ink: "muted" as const,
          },
        }
      : {}),
  };
}
