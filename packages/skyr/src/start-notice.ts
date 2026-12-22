/**
 * What ended while no session was there to hear of it, told once: the features hand in what they
 * find during `session_start`, and one message carries all of it to the model before its next
 * turn. Sent apart, the first message could start a turn that the others arrive too late for.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isShellSnapshot, type ShellSnapshot } from "./shells/store.js";
import { shellRow } from "./shells/view.js";
import type { Usage } from "./subagent/child/types.js";
import { answersOf } from "./subagent/result.js";
import { isRun, type RunSnapshot } from "./subagent/store.js";
import { endedRecord, idOf } from "./subagent/view.js";
import { tierOf } from "./ui/caps.js";
import { fitToWidth } from "./ui/fit.js";
import { styled } from "./ui/palette.js";
import { messageComponent, type Row } from "./ui/row.js";

const MESSAGE_TYPE = "skyr.ended";
const PREVIEW_LINES = 12;

// The renderer looks for this in saved messages: reworded, it must still know the old text
const NOTHING_RUNS =
  "Nothing is running in the background now: what this session had running has ended, as listed below. Do not start any of it again unless the user asks.";
const SOME_ENDED =
  "This session was closed and is open again. What had ended in the background by now is listed below.";
const NOTHING_RUNS_LINE = "Nothing is running. Waiting for you.";

type EndedRun = RunSnapshot & { usage?: Usage };

/** What one feature found ended. */
interface Ended {
  /** What the model reads of it. */
  text: string;
  details: readonly ShellSnapshot[] | readonly EndedRun[];
  /** Whether it asks for a turn; the message starts one when any part does. */
  triggerTurn: boolean;
  /** Runs once the message is out, for what must survive a quit before that; must not throw. */
  sent?: () => void;
}

const FEATURES = ["agents", "shells"] as const;

export interface StartNotice {
  /** Takes `ended` into the message, or returns false when no session is starting: send it then. */
  add(ended: Ended): boolean;
  /** `feature` looked and none of this session's work runs; the message says so only once all have. */
  nothingRuns(feature: (typeof FEATURES)[number]): void;
}

/**
 * Call before the features register, and `sendAfter` once they all have: their `session_start`
 * handlers must run between this one's two.
 */
export function createStartNotice(
  pi: Pick<ExtensionAPI, "on" | "sendMessage" | "registerMessageRenderer">,
): StartNotice & { sendAfter(): void } {
  let parts: Ended[] | undefined;
  const quiet = new Set<(typeof FEATURES)[number]>();
  // Without the sending handler in place a part taken would never be sent
  let armed = false;

  pi.registerMessageRenderer(MESSAGE_TYPE, (message, options, theme) => {
    const { content, details } = message;
    const blocks =
      typeof content === "string"
        ? [content]
        : content.map((c) => (c.type === "text" ? c.text : ""));
    // Block by block, since a job's output can hold what looks like a subagent's answer; the
    // subagents' own block comes first, so the first of an id wins
    const answers = new Map(
      blocks.flatMap((text) => [...answersOf(text)]).reverse(),
    );
    const rowsOf = (expanded: boolean): Row[] | undefined => {
      if (!Array.isArray(details) || details.length === 0) return undefined;
      const rows = details.map((ended: unknown) =>
        isShellSnapshot(ended)
          ? shellRow(ended, { verb: "bash", expanded, delivered: false })
          : isRun(ended)
            ? endedRecord(ended, answers.get(idOf(ended)))
            : undefined,
      );
      return rows.every((row) => row !== undefined) ? rows : undefined;
    };
    const rows = messageComponent(
      theme,
      message,
      options,
      PREVIEW_LINES,
      (_text, expanded) => rowsOf(expanded),
    );
    if (!blocks[0]?.startsWith(NOTHING_RUNS)) return rows;
    const pad = " ".repeat(options.outputPad);
    return {
      invalidate: () => rows.invalidate(),
      render: (width) => [
        ...rows.render(width),
        "",
        fitToWidth(
          `${pad}${styled({ theme, mode: tierOf(process.env) }, NOTHING_RUNS_LINE, { fg: theme.colors.muted })}`,
          width,
          "",
        ),
      ],
    };
  });

  pi.on("session_start", () => {
    parts = armed ? [] : undefined;
    quiet.clear();
  });
  pi.on("session_shutdown", () => {
    parts = undefined;
  });

  return {
    add(ended) {
      if (!parts) return false;
      parts.push(ended);
      return true;
    },
    nothingRuns(feature) {
      quiet.add(feature);
    },
    sendAfter() {
      armed = true;
      pi.on("session_start", (event) => {
        const ended = parts ?? [];
        parts = undefined;
        if (ended.length === 0) return;
        // After a reload the user never left, so the parts need no introduction
        const intro =
          event.reason === "reload"
            ? []
            : [FEATURES.every((f) => quiet.has(f)) ? NOTHING_RUNS : SOME_ENDED];
        const texts = [...intro, ...ended.map((part) => part.text)];
        pi.sendMessage(
          {
            customType: MESSAGE_TYPE,
            content: texts.map((text, i) => ({
              type: "text",
              text: i < texts.length - 1 ? `${text}\n\n` : text,
            })),
            display: true,
            details: ended.flatMap((part): unknown[] => [...part.details]),
          },
          { triggerTurn: ended.some((part) => part.triggerTurn) },
        );
        for (const part of ended) part.sent?.();
      });
    },
  };
}
