/**
 * What a failed `edit` or `read` gets added to its error, so the model need not read the file
 * again: the lines closest to the text an edit missed, that an edit is already in place, or the
 * names beside a path that is not there. It says nothing when it is not sure.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { errnoOf } from "../errno.js";
import { isRecord } from "../guards.js";
import { sanitize, sanitizeBlock } from "../ui/text.js";
import { isPiTool, targetOf } from "./target.js";

const MAX_FILE_BYTES = 512 * 1024;
/** Longer misses cost too much to place, and too much context to show. */
const MAX_OLD_LINES = 40;
const MAX_COLUMNS = 200;
/** Mean likeness of a window's lines below which it is not the text that was meant. */
const NEAR = 0.6;
/** Shorter replacement text turns up in a file by chance. */
const TELLING = 16;
const MAX_NAMES = 3;
/** Misses hinted in one call; more would fill the context the hint is there to save. */
const MAX_HINTS = 3;

/** Text as Pi's fuzzy match compares it; Pi does not export its own. */
const comparable = (text: string): string =>
  text
    .normalize("NFKC")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .replace(/[\u2018\u2019\u201a\u201b]/g, "'")
    .replace(/[\u201c\u201d\u201e\u201f]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u00a0\u2002-\u200a\u202f\u205f\u3000]/g, " ");

const toLF = (text: string): string => text.replace(/\r\n?/g, "\n");

type Pairs = ReadonlyMap<string, number>;

function pairsOf(text: string): Pairs {
  const pairs = new Map<string, number>();
  for (let i = 0; i + 1 < text.length; i++) {
    const pair = text.slice(i, i + 2);
    pairs.set(pair, (pairs.get(pair) ?? 0) + 1);
  }
  return pairs;
}

/** 0 to 1: how many adjacent character pairs two strings share. */
function likeness(a: string, b: string, inA: Pairs, inB: Pairs): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  let shared = 0;
  for (const [pair, count] of inA)
    shared += Math.min(count, inB.get(pair) ?? 0);
  return (2 * shared) / (a.length + b.length - 2);
}

interface Line {
  /** Untrimmed, to tell a difference in indentation from any other. */
  whole: string;
  text: string;
  pairs: Pairs;
}

const lineOf = (raw: string): Line => {
  const whole = comparable(raw);
  const text = whole.trim();
  return { whole, text, pairs: pairsOf(text) };
};

interface Stretch {
  /** Zero-based line of the file, and how many lines. */
  start: number;
  length: number;
  text: string;
}

interface Source {
  lines: string[];
  have: Line[];
}

function sourceOf(file: string): Source {
  const lines = file.replace(/\n$/, "").split("\n");
  return { lines, have: lines.map(lineOf) };
}

/** The stretch of `file` most like `old`, as numbered lines, or nothing when none is close. */
function closest({ lines, have }: Source, old: string): Stretch | undefined {
  const wanted = old.replace(/\n$/, "").split("\n").map(lineOf);
  const telling = wanted.filter((line) => line.text !== "").length;
  if (telling === 0) return undefined;
  let best = { start: 0, score: 0 };
  for (let start = 0; start < Math.max(1, have.length); start++) {
    let score = 0;
    for (const [i, line] of wanted.entries()) {
      const other = have[start + i];
      // A blank line matches anywhere, so it says nothing
      if (line.text !== "" && other)
        score += likeness(line.text, other.text, line.pairs, other.pairs);
    }
    if (score > best.score) best = { start, score };
  }
  if (best.score / telling < NEAR) return undefined;
  const shown = lines.slice(best.start, best.start + wanted.length);
  const same = wanted.filter(
    (line, i) => line.text === have[best.start + i]?.text,
  ).length;
  const reindented = wanted.some(
    (line, i) => line.whole !== have[best.start + i]?.whole,
  );
  const width = String(best.start + shown.length).length;
  const numbered = shown.map((line, i) => {
    const number = String(best.start + i + 1).padStart(width);
    const cut =
      line.length > MAX_COLUMNS ? `${line.slice(0, MAX_COLUMNS)}…` : line;
    return `${number}│${sanitizeBlock(cut)}`;
  });
  const head =
    wanted.length === 1
      ? "Closest line:"
      : same < wanted.length
        ? `Closest lines, ${same} of ${wanted.length} match:`
        : reindented
          ? "Closest lines, which differ only in indentation:"
          : "Closest lines:";
  return {
    start: best.start,
    length: shown.length,
    text: [head, ...numbered].join("\n"),
  };
}

/** Whether a match starting or ending at `at` cuts a word in two. */
const splitsWord = (text: string, at: number): boolean =>
  /\w\w/.test(text.slice(Math.max(0, at - 1), at + 1));

/** Where the replacement already is, when it is in the file once. */
function appliedAt(
  file: string,
  old: string,
  next: string,
): { start: number; length: number } | undefined {
  // A deletion's newText is part of its oldText, so finding it says nothing
  if (next.replace(/\s/g, "").length < TELLING || old.includes(next))
    return undefined;
  const at = file.indexOf(next);
  if (at === -1 || file.indexOf(next, at + 1) !== -1) return undefined;
  if (splitsWord(file, at) || splitsWord(file, at + next.length))
    return undefined;
  return {
    start: file.slice(0, at).split("\n").length - 1,
    length: next.replace(/\n$/, "").split("\n").length,
  };
}

/**
 * "Already applied" only when nothing else looks more like the missed text: a newText that is
 * also some other place's correct line would otherwise hide the line still to be changed.
 */
function hintOne(
  whole: string,
  source: Source,
  oldText: string,
  newText: string,
): string | undefined {
  // Too long to place, so nothing says the missed text is not still there
  if (oldText.replace(/\n$/, "").split("\n").length > MAX_OLD_LINES)
    return undefined;
  const near = closest(source, oldText);
  const done = appliedAt(whole, comparable(oldText), comparable(newText));
  if (
    done &&
    (!near ||
      (near.start < done.start + done.length &&
        done.start < near.start + near.length))
  )
    return `This edit looks already applied: its newText is in the file at line ${done.start + 1}.`;
  return near?.text;
}

/** One hint for each edit whose text is not in `content`. */
function missed(content: string, edits: unknown[]): string | undefined {
  const file = toLF(content.replace(/^\ufeff/, ""));
  const whole = comparable(file);
  const missing = edits.flatMap((edit, i) => {
    if (!isRecord(edit)) return [];
    const { oldText, newText } = edit;
    if (typeof oldText !== "string" || typeof newText !== "string") return [];
    const old = comparable(toLF(oldText));
    if (old === "" || whole.includes(old)) return [];
    return [{ i, oldText: toLF(oldText), newText: toLF(newText) }];
  });
  if (missing.length === 0) return undefined;
  const source = sourceOf(file);
  const hints = missing
    .slice(0, MAX_HINTS)
    .flatMap(({ i, oldText, newText }) => {
      const hint = hintOne(whole, source, oldText, newText);
      if (hint === undefined) return [];
      return [edits.length > 1 ? `edits[${i}]: ${hint}` : hint];
    });
  const rest = missing.length - MAX_HINTS;
  if (hints.length > 0 && rest > 0)
    hints.push(`${rest} more of the edits are not in the file either.`);
  return hints.length > 0 ? hints.join("\n\n") : undefined;
}

async function editHint(
  path: string,
  edits: unknown,
): Promise<string | undefined> {
  if (!Array.isArray(edits)) return undefined;
  const info = await stat(path);
  if (!info.isFile() || info.size > MAX_FILE_BYTES) return undefined;
  const content = await readFile(path, "utf8");
  return content.includes("\0") ? undefined : missed(content, edits);
}

/** File names like the one asked for, in the folder it was asked for in. */
async function similarNames(path: string): Promise<string | undefined> {
  const wanted = basename(path).toLowerCase();
  const stem = (name: string) => name.replace(/(?<=.)\.[^.]*$/, "");
  const wantedPairs = pairsOf(wanted);
  const near = (await readdir(dirname(path)))
    .map((name) => {
      const lower = name.toLowerCase();
      const score =
        stem(lower) === stem(wanted)
          ? 1
          : likeness(wanted, lower, wantedPairs, pairsOf(lower));
      return { name, score };
    })
    .filter(({ score }) => score >= NEAR)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_NAMES);
  if (near.length === 0) return undefined;
  const names = near.map(({ name }) => sanitize(name)).join(", ");
  return `Similar names in that folder: ${names}`;
}

/** The names beside `path` when nothing is there, else what `edit` missed. */
async function hintFor(
  tool: "edit" | "read",
  path: string,
  input: Record<string, unknown>,
): Promise<string | undefined> {
  try {
    await stat(path);
  } catch (error: unknown) {
    return errnoOf(error) === "ENOENT" ? await similarNames(path) : undefined;
  }
  return tool === "edit" ? await editHint(path, input.edits) : undefined;
}

export function registerEditHint(pi: ExtensionAPI): void {
  // Pi sends no `tool_result` for a blocked call, so a guard's refusal is never answered with
  // the file's lines.
  pi.on("tool_result", async (event, ctx) => {
    const { toolName, input } = event;
    if (!event.isError || (toolName !== "edit" && toolName !== "read")) return;
    const path = targetOf(input.path, ctx.cwd);
    if (path === undefined || !isPiTool(pi, toolName)) return;
    // The hint is extra: a file or folder that cannot be read leaves Pi's error as it is
    const hint = await hintFor(toolName, path, input).catch(() => undefined);
    if (hint === undefined) return;
    return {
      content: [...event.content, { type: "text" as const, text: `\n${hint}` }],
    };
  });
}
