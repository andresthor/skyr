/**
 * What an opened subagent row shows, read from the child's session file: its prompt, then its
 * steps, a tool call as a ledger record and a text as a line. The file is the child's, so every
 * string in it is untrusted.
 */
import { closeSync, openSync, readSync } from "node:fs";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { BarRow, Look } from "../chrome/bar.js";
import { isRecord } from "../guards.js";
import { textOfContent } from "../prompt-history.js";
import { type Tail, tailReader } from "../tail.js";
import { bashView } from "../tools/builtin/bash.js";
import { readView, writeView } from "../tools/builtin/files.js";
import { findView, grepView, lsView } from "../tools/builtin/search.js";
import { strOf } from "../tools/builtin/shapes.js";
import { glyphsOf, type Mark } from "../ui/caps.js";
import { fitToWidth } from "../ui/fit.js";
import { type Paint, styled, type Token } from "../ui/palette.js";
import { drawRecord, type RecordSpec } from "../ui/record.js";
import type { Row, ToolView } from "../ui/row.js";
import { clip, oneLine, sanitize } from "../ui/text.js";
import { LEAD } from "./child/protocol.js";
import type { RunSnapshot } from "./store.js";

const PROMPT_LINES = 3;
const PROMPT_CHARS = 1000;
/** More than a line of any pane shows. */
const TEXT_CHARS = 500;
const VERB_CHARS = 20;
const HEAD_BYTES = 64 * 1024;
/** Holds many steps: one that read a large file is 50 KB or more. */
const SESSION_BYTES = 2 * 1024 * 1024;

type Called = Pick<RecordSpec, "verb" | "subject" | "subjectKind">;

type Step =
  | { readonly prompt: string }
  | { readonly text: string }
  | { readonly call: string; readonly called: Called };

interface Transcript {
  steps: Step[];
  /** By tool call id, whether the result was an error; a call without one has not returned. */
  results: Map<string, boolean>;
  /** The calls that can still return: the latest reply's, unless it broke off or a prompt followed. */
  open: Set<string>;
}

/** Pi's own tools by their rows, which also name a call that has not returned; `edit` has `write`'s. */
const ROWS: Readonly<
  Record<string, (view: ToolView<object>) => Row | undefined>
> = {
  bash: bashView,
  read: readView,
  write: writeView,
  edit: writeView,
  ls: lsView,
  grep: grepView,
  find: findView,
};

/** What a tool call acts on, named as its transcript row names it. */
function calledOf(name: string, args: Record<string, unknown>): Called {
  const as = (
    verb: string,
    subject: string,
    subjectKind: Called["subjectKind"] = "text",
  ): Called => ({ verb, subject: [clip(subject, TEXT_CHARS)], subjectKind });
  const row = Object.hasOwn(ROWS, name)
    ? ROWS[name]?.({ args, state: {}, memo: {}, expanded: false })
    : undefined;
  if (row)
    return {
      verb: name,
      subject: row.head.subject.map((text) => clip(text, TEXT_CHARS)),
      subjectKind: row.head.subjectKind,
    };
  if (name === "web_search")
    return as("search", `"${strOf(args.query) ?? ""}"`);
  if (name === "web_fetch")
    return as(
      "fetch",
      (strOf(args.url) ?? "").replace(/^https:\/\//, ""),
      "path",
    );
  return as(
    clip(name, VERB_CHARS),
    Object.values(args).find((v) => typeof v === "string") ?? "",
  );
}

/** The message of a session line; undefined for any other entry and for a line still being written. */
function messageOf(line: string): Record<string, unknown> | undefined {
  try {
    const entry: unknown = JSON.parse(line);
    return isRecord(entry) && isRecord(entry.message)
      ? entry.message
      : undefined;
  } catch {
    return undefined;
  }
}

const promptOf = (message: Record<string, unknown>) => {
  const text = textOfContent(message.content) ?? "";
  // The lead is for the child; the reader wants the message
  return oneLine(
    text.startsWith(LEAD) ? text.replaceAll(`${LEAD}\n`, "") : text,
    PROMPT_CHARS,
  );
};

function parse(text: string): Transcript {
  const out: Transcript = { steps: [], results: new Map(), open: new Set() };
  for (const line of text.split("\n")) {
    const message = messageOf(line);
    if (!message) continue;
    const { role, content } = message;
    if (role === "user") {
      out.open.clear();
      out.steps.push({ prompt: promptOf(message) });
    } else if (role === "toolResult") {
      if (typeof message.toolCallId === "string")
        out.results.set(message.toolCallId, message.isError === true);
    } else if (role === "assistant" && Array.isArray(content)) {
      out.open.clear();
      const broken =
        message.stopReason === "error" || message.stopReason === "aborted";
      for (const part of content as unknown[]) {
        if (!isRecord(part)) continue;
        if (part.type === "text" && typeof part.text === "string") {
          const said = oneLine(part.text, TEXT_CHARS);
          if (said) out.steps.push({ text: said });
        } else if (part.type === "toolCall") {
          if (!broken) out.open.add(String(part.id));
          out.steps.push({
            call: String(part.id),
            called: calledOf(
              String(part.name),
              isRecord(part.arguments) ? part.arguments : {},
            ),
          });
        }
      }
    }
  }
  return out;
}

/** The first prompt of a file too long for its tail to hold it; "" when its line cannot be read whole. */
function firstPrompt(path: string): string {
  try {
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(HEAD_BYTES);
      const read = readSync(fd, buffer, 0, buffer.length, 0);
      for (const line of buffer.toString("utf8", 0, read).split("\n")) {
        const message = messageOf(line);
        if (message?.role === "user") return promptOf(message);
      }
      return "";
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

/** The child's session as it is now, read again only when the file changed. */
function follow(path: string) {
  const read = tailReader(path, SESSION_BYTES);
  let from: Tail | undefined;
  let parsed: (Transcript & { earlier?: string }) | undefined;
  let head: string | undefined;
  return () => {
    const tail = read();
    if (tail && tail !== from) {
      from = tail;
      parsed = parse(tail.text);
      if (tail.cut) {
        head ||= firstPrompt(path);
        const [first] = parsed.steps;
        // A file barely past the tail's size still has its prompt in it
        if (!(first && "prompt" in first && first.prompt === head))
          parsed.earlier = head;
      }
    }
    return parsed;
  };
}

/** What the parent knows of the child, read at every draw. */
interface Child {
  /** Undefined once the child has ended. */
  live(): RunSnapshot | undefined;
  /** How its latest run ended; the session file cannot say, a killed child writes nothing more. */
  ended(): RunSnapshot | undefined;
  /** Undefined when the parent saves no session; no file until Pi writes it, with the first reply. */
  session(): { file: string | undefined } | undefined;
}

export function runLook(row: BarRow, child: Child): Look {
  const { live: run, session } = child;
  let read: ReturnType<typeof follow> | undefined;
  const transcript = () => {
    if (!read) {
      const file = session()?.file;
      if (file !== undefined) read = follow(file);
    }
    return read?.();
  };

  const state = (): string => {
    const live = run();
    if (live)
      return live.status === "queued"
        ? "queued"
        : live.activity === "unknown"
          ? "stalled"
          : "running";
    const over = child.ended();
    if (!over) return "ended";
    if (over.status === "aborted") return "stopped";
    return over.error === undefined && over.status === "done"
      ? "done"
      : `failed: ${sanitize(over.error ?? "no reason")}`;
  };

  // A long session costs too much to draw again each second when nothing in it has changed
  let drawn: { of: readonly unknown[]; lines: string[] } | undefined;

  const lines = (width: number, paint: Paint): string[] => {
    const glyphs = glyphsOf(paint.mode);
    const ink = (text: string, token: Token) =>
      styled(paint, text, { fg: paint.theme.colors[token] });
    const room = Math.max(1, width - 1);
    const line = (text: string, token: Token) =>
      ` ${ink(fitToWidth(text, room, glyphs.ellipsis), token)}`;
    const note = (text: string) =>
      wrapTextWithAnsi(text, room).map((part) => ` ${ink(part, "muted")}`);
    const prompt = (text: string): string[] => {
      const mark = `${glyphs.now} `;
      const wrapped = wrapTextWithAnsi(text, Math.max(1, room - 2));
      const shown = wrapped.slice(0, PROMPT_LINES);
      if (wrapped.length > PROMPT_LINES)
        shown[PROMPT_LINES - 1] = `${fitToWidth(
          shown[PROMPT_LINES - 1] ?? "",
          room - 2 - glyphs.ellipsis.length,
          "",
        )}${glyphs.ellipsis}`;
      return shown.map(
        (part, i) =>
          ` ${ink(i === 0 ? mark : "  ", "accent")}${ink(part, "text")}`,
      );
    };

    const found = transcript();
    if (!found) {
      if (!session())
        return note(
          "nothing saved to show: this session is not saved (--no-session)",
        );
      const live = run();
      if (!live) return note("no steps were saved");
      if (live.status !== "queued") return note("starting");
      return note(
        live.behind ? `queued behind ${sanitize(live.behind)}` : "queued",
      );
    }
    const running = run() !== undefined;
    const of = [found, running, width, paint.mode, paint.theme.colors];
    if (drawn && of.every((part, i) => part === drawn?.of[i]))
      return drawn.lines;
    const out: string[] = [];
    if (found.earlier !== undefined)
      out.push(
        ...(found.earlier ? prompt(found.earlier) : []),
        line(`${glyphs.ellipsis} earlier steps not shown`, "dim"),
      );
    for (const step of found.steps) {
      if ("prompt" in step) {
        if (out.length > 0 && out.at(-1) !== "") out.push("");
        out.push(...prompt(step.prompt), "");
      } else if ("text" in step) out.push(line(step.text, "muted"));
      else {
        const error = found.results.get(step.call);
        const mark: Mark =
          error === undefined
            ? running && found.open.has(step.call)
              ? "running"
              : "stopped"
            : error
              ? "failed"
              : "done";
        out.push(
          drawRecord(paint, { ...step.called, mark, facts: [] }, width, 1),
        );
      }
    }
    drawn = { of, lines: out };
    return out;
  };

  return {
    name: row.label,
    state,
    running: () => run() !== undefined,
    lines,
  };
}
