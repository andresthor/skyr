// `numbered` over what git itself writes, checked against the diff format Pi's own tools make.
import { execFileSync } from "node:child_process";
import { chmodSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateDiffString } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { numbered } from "../src/changes/patch.js";
import { scratchDir } from "./session.js";

type Content = string | Buffer | null;

/** Git's patch of one file from `before` to `after`; null is no file. */
function patchOf(
  before: Content,
  after: Content,
  change?: (path: string) => void,
): string {
  const cwd = scratchDir("patch");
  const path = join(cwd, "f");
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
      cwd,
      encoding: "utf8",
    });
  git("init", "-q");
  if (before !== null) {
    writeFileSync(path, before);
    git("add", "f");
  }
  if (after === null) rmSync(path);
  else writeFileSync(path, after);
  if (before === null) git("add", "-N", "f");
  change?.(path);
  return git("diff", "--no-ext-diff", "--no-textconv", "-U3", "--", "f");
}

const lines = (n: number, of = (i: number) => `line ${i}`) =>
  Array.from({ length: n }, (_, i) => `${of(i + 1)}\n`).join("");

/** Pi's diff of the same two texts, without the marks for what it skips before and after. */
function pis(before: string, after: string): string[] {
  const all = generateDiffString(before, after, 3).diff.split("\n");
  const skips = (line = "") => /^ +\.\.\.$/.test(line);
  if (skips(all[0])) all.shift();
  if (skips(all.at(-1))) all.pop();
  return all;
}

const thirty = lines(30);

test.each([
  ["a changed line", thirty, thirty.replace("line 15\n", "changed\n")],
  [
    "two hunks",
    thirty,
    thirty.replace("line 3\n", "three\n").replace("line 25\n", ""),
  ],
  ["lines added at the end", lines(9), `${lines(9)}ten\neleven\n`],
  ["a new file", "", lines(3)],
  ["an emptied file", lines(12), ""],
  [
    "lines that read like a patch's own",
    "a\n--- a/x\n+++ b/x\n@@ -1 +1 @@\ndiff --git a/x b/x\n-- y\n\\ z\n",
    "a\n+++ b/x\n@@ -9 +9 @@\ndiff --git a/y b/y\n++ y\n\\ z\nb\n",
  ],
  ["blank lines", "a\n\nb\n\nc\n", "a\n\n\nb\nc\n\n"],
])("%s is numbered as Pi numbers it", (_name, before, after) => {
  expect(numbered(patchOf(before, after))).toEqual(pis(before, after));
});

test("a file that was added or deleted is numbered from its own side", () => {
  expect(numbered(patchOf(null, "a\nb\n"))).toEqual(["+1 a", "+2 b"]);
  expect(numbered(patchOf("a\nb\n", null))).toEqual(["-1 a", "-2 b"]);
});

test("the carriage return of a CRLF file is not part of a line", () => {
  expect(numbered(patchOf("a\r\nb\r\nc\r\n", "a\r\nB\r\nc\r\n"))).toEqual([
    " 1 a",
    "-2 b",
    "+2 B",
    " 3 c",
  ]);
});

test("the note about a missing final newline is dropped", () => {
  expect(numbered(patchOf("a\nb", "a\nc"))).toEqual([" 1 a", "-2 b", "+2 c"]);
});

test("a file that became a link shows both what went and what it points at", () => {
  const patch = patchOf("was a file\n", "", (path) => {
    rmSync(path);
    symlinkSync("some/target", path);
  });
  expect(numbered(patch)).toEqual([
    "-1 was a file",
    "   ...",
    "+1 some/target",
  ]);
});

test.each([
  [
    "a binary file",
    () => patchOf(Buffer.from([0, 1, 2]), Buffer.from([0, 3])),
    "a binary file: no lines to show",
  ],
  [
    "a new binary file",
    () => patchOf(null, Buffer.from([0, 1])),
    "a binary file: no lines to show",
  ],
  [
    "a change of mode alone",
    () => patchOf("a\n", "a\n", (path) => chmodSync(path, 0o755)),
    "only its permissions changed",
  ],
  ["a new empty file", () => patchOf(null, ""), "an empty file"],
  ["a deleted empty file", () => patchOf("", null), "an empty file"],
  ["no difference", () => "", "no difference"],
])("%s has one line saying so", (_name, patch, said) => {
  expect(numbered(patch())).toEqual([said]);
});
