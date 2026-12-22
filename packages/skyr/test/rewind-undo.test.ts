// Undo is what a rewind can always fall back on. Each case is a way content of the user's could be
// lost: it must stay on disk, and an undo must bring every file back exactly, also after a rewind
// that took back everything it could.
import { copyFileSync, renameSync, rmSync } from "node:fs";
import { expect, test } from "vitest";
import { git, put } from "./rewind.js";
import { session } from "./rewind-play.js";

type Played = Awaited<ReturnType<typeof session>>;

const MINE = "function mine() {\n  return helpful(work);\n}\n";

interface Case {
  files: Record<string, string>;
  play(s: Played): Promise<void>;
  /** Text of the user's that a rewind leaves on disk; absent where the docs name the loss. */
  mine?: string;
}

/** A stash of `wip` with a line of the user's, under a newer commit of the same file. */
const stashUnderNewer = (repo: string) => {
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  put(repo, { wip: "top\na\nb\nc\nd\nmy line\n" });
  git(repo, "stash", "push", "-q");
  put(repo, { wip: "new top\na\nb\nc\nd\n" });
  git(repo, "commit", "-qam", "newer");
};

const CASES: Record<string, Case> = {
  "a copy whose original you deleted": {
    files: { "notes.md": "my notes" },
    async play(s) {
      await s.runs(() => copyFileSync(s.at("notes.md"), s.at("docs.md")));
      rmSync(s.at("notes.md"));
    },
    mine: "my notes",
  },
  "a copy whose original you changed": {
    files: { conf: "my settings" },
    async play(s) {
      await s.runs(() => copyFileSync(s.at("conf"), s.at("conf.bak")));
      put(s.repo, { conf: "new settings" });
    },
    mine: "my settings",
  },
  "a copy whose original you deleted and the agent wrote anew": {
    files: { "notes.md": "my notes" },
    async play(s) {
      await s.runs(() => copyFileSync(s.at("notes.md"), s.at("docs.md")));
      rmSync(s.at("notes.md"));
      await s.edits({ "notes.md": "the agent's" });
    },
    mine: "my notes",
  },
  "a copy whose original you, then the agent changed": {
    files: { conf: "my settings" },
    async play(s) {
      await s.runs(() => copyFileSync(s.at("conf"), s.at("conf.bak")));
      put(s.repo, { conf: "new settings" });
      await s.edits({ conf: "the agent's" });
    },
    mine: "my settings",
  },
  "a copy by the write tool of a file then removed": {
    files: { a: "one" },
    async play(s) {
      await s.edits({ a: "two" });
      put(s.repo, { a: "two and mine" });
      await s.edits({ b: "two and mine" });
      await s.runs(() => rmSync(s.at("a")));
    },
    mine: "two and mine",
  },
  "a rename an undo brought back": {
    files: { a: "my work" },
    async play(s) {
      await s.runs(() => renameSync(s.at("a"), s.at("b")));
      await s.rewind();
      await s.undo();
      put(s.repo, { a: "something else" });
    },
    mine: "my work",
  },
  "a function split off by the edit tools": {
    files: { utils: "const kept = one;\n" },
    async play(s) {
      await s.edits({ utils: "const kept = two;\n" });
      put(s.repo, { utils: `const kept = two;\n${MINE}` });
      await s.edits({ helpers: `// Helpers\n${MINE}` });
      await s.edits({ utils: "const kept = two;\n" });
    },
    mine: MINE,
  },
  "a function split off by a command": {
    files: { utils: "const kept = one;\n" },
    async play(s) {
      await s.edits({ utils: "const kept = two;\n" });
      put(s.repo, { utils: `const kept = two;\n${MINE}` });
      await s.runs(() =>
        put(s.repo, { helpers: MINE, utils: "const kept = two;\n" }),
      );
    },
    mine: MINE,
  },
  "a function you cut from your file after the agent copied it": {
    files: { utils: `const kept = one;\n${MINE}` },
    async play(s) {
      await s.edits({ helpers: `// Helpers\n${MINE}` });
      put(s.repo, { utils: "const kept = one;\n" });
    },
    mine: MINE,
  },
  "a file rewritten and removed, with one line elsewhere": {
    files: { "c.json": '{\n"private": true,\n"name": "one"\n}' },
    async play(s) {
      await s.edits({ "c.json": '{\n"private": true,\n"name": "two"\n}' });
      put(s.repo, {
        "c.json": '{\n"private": true,\n"name": "two",\n"own": "work"\n}',
      });
      await s.edits({ "package.json": '{\n"private": true,\n}' });
      await s.runs(() =>
        put(s.repo, { "c.yaml": "private: true\nname: two\nown: work\n" }),
      );
      await s.runs(() => rmSync(s.at("c.json")));
    },
    mine: "own: work",
  },
  "a stash applied, then dropped": {
    files: { wip: "one" },
    async play(s) {
      git(s.repo, "add", ".");
      git(s.repo, "commit", "-qm", "base");
      put(s.repo, { wip: "unfinished", fresh: "also unfinished" });
      git(s.repo, "stash", "push", "-qu");
      await s.runs(() => git(s.repo, "stash", "apply", "-q"));
      await s.runs(() => git(s.repo, "stash", "drop", "-q"));
    },
    mine: "also unfinished",
  },
  "a stash merged into a newer version, then dropped": {
    files: { wip: "top\na\nb\nc\nd\n" },
    async play(s) {
      stashUnderNewer(s.repo);
      await s.runs(() => git(s.repo, "stash", "apply", "-q"));
      await s.runs(() => git(s.repo, "stash", "drop", "-q"));
    },
    mine: "my line",
  },
  "a stash applied and formatted by one command, then dropped": {
    files: { wip: "one" },
    async play(s) {
      git(s.repo, "add", ".");
      git(s.repo, "commit", "-qm", "base");
      put(s.repo, { wip: "my line\nunformatted  line\n" });
      git(s.repo, "stash", "push", "-q");
      await s.runs(() => {
        git(s.repo, "stash", "apply", "-q");
        put(s.repo, { wip: "my line\nunformatted line\n" });
      });
      await s.runs(() => git(s.repo, "stash", "drop", "-q"));
    },
    mine: "my line",
  },
  "a line moved out of a file over 256 KiB": {
    files: { big: "a long line\n".repeat(25_000) },
    async play(s) {
      put(s.repo, { big: `${"a long line\n".repeat(25_000)}my row\n` });
      await s.edits({ big: "a long line\n".repeat(24_000) });
      put(s.repo, { big: `${"a long line\n".repeat(24_000)}my other row\n` });
      await s.edits({ part: "my other row\n", big: "a long line\n" });
    },
    mine: "my other row",
  },
  "a file too big to compare that the agent copied": {
    files: { big: "x\n".repeat(2_200_000) },
    async play(s) {
      put(s.repo, { big: `${"x\n".repeat(2_200_000)}my row\n` });
      await s.edits({ part: "// Part\nmy row\n" });
      put(s.repo, { big: "small\n" });
      await s.edits({ part: "// Part\nmy row, still\n" });
    },
    mine: "my row",
  },
  "a branch merged with --squash, then deleted (named in the docs)": {
    files: {},
    async play(s) {
      const branch = git(s.repo, "branch", "--show-current").trim();
      git(s.repo, "switch", "-qc", "feature");
      put(s.repo, { feature: "my feature" });
      git(s.repo, "add", ".");
      git(s.repo, "commit", "-qm", "feature");
      git(s.repo, "switch", "-q", branch);
      await s.runs(() => git(s.repo, "merge", "-q", "--squash", "feature"));
      await s.runs(() => git(s.repo, "branch", "-qD", "feature"));
    },
  },
  "lines both moved and changed (named in the docs)": {
    files: { utils: "const kept = one;\n" },
    async play(s) {
      await s.edits({ utils: "const kept = two;\n" });
      put(s.repo, { utils: "const kept = two;\nconst own = work(1);\n" });
      await s.edits({
        helpers: "export const own = () => work(1);\n",
        utils: "const kept = two;\n",
      });
    },
  },
  "a file copied in from an ignored folder that stays (named in the docs)": {
    files: { ".gitignore": "tmp/\n", "tmp/other": "1", "tmp/notes": "mine" },
    async play(s) {
      await s.runs(() => {
        copyFileSync(s.at("tmp/notes"), s.at("notes"));
        rmSync(s.at("tmp/notes"));
      });
    },
  },
};

test.each(Object.entries(CASES))("%s", async (_name, { files, play, mine }) => {
  const s = await session(files);
  await play(s);
  const before = s.disk();
  await s.rewind();
  if (mine !== undefined) expect(s.disk().join("\n")).toContain(mine);
  // Where everything stayed there is nothing to undo
  if (s.disk().join() !== before.join()) await s.undo();
  expect(s.disk()).toEqual(before);

  const { back } = await s.rewindAll();
  expect(back.length).toBeGreaterThan(0);
  expect(s.disk()).not.toEqual(before);
  await s.undo();
  expect(s.disk()).toEqual(before);
});
