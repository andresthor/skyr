// Undo is what a rewind can always fall back on. Each case is a way content of the user's could be
// lost: it must stay on disk, and an undo must bring every file back exactly, also after a rewind
// that took back everything it could.
import { copyFileSync, renameSync, rmSync } from "node:fs";
import { expect, test } from "vitest";
import { rewindsIn } from "../src/rewind/taken.js";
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

test("a file comes back into a folder that is ignored again", async () => {
  const s = await session({ ".gitignore": "lib/\n" });
  await s.edits({ ".gitignore": "# none\n" });
  await s.edits({ "lib/a.ts": "agent a", "lib/b.ts": "agent b" });
  put(s.repo, { "lib/b.ts": "agent b and mine" });
  const before = s.disk();
  expect((await s.rewind()).kept).toEqual(["lib/b.ts"]);
  await s.undo();
  expect(s.disk()).toEqual(before);
});

test("nor over one of yours that is ignored", async () => {
  const s = await session({ ".gitignore": "lib/\n" });
  await s.edits({ ".gitignore": "# none\n" });
  await s.edits({ "lib/a.ts": "agent a" });
  await s.rewind();
  put(s.repo, { "lib/a.ts": "my own" });
  await s.undo();
  expect(["lib/a.ts", "lib/a.rewound.ts"].map(s.read)).toEqual([
    "my own",
    "agent a",
  ]);
});

test("what an earlier rewind took is still on offer after later rewinds, undos and edits, until it is back", async () => {
  const s = await session({ a: "one", b: "one b" });
  await s.edits({ a: "two", b: "two b" });
  await s.rewind();
  await s.edits({ made: "later work" });
  await s.rewind();
  put(s.repo, { b: "mine" });
  const [last, earlier, ...none] = await s.offers();
  expect(last).toMatchObject({
    whole: true,
    plan: { back: [{ path: "made" }] },
  });
  expect(earlier).toMatchObject({
    whole: false,
    plan: { back: [{ path: "a" }, { path: "b.rewound", beside: "b" }] },
  });
  expect(none).toEqual([]);
  if (earlier) await s.restore(earlier.plan);
  expect(["a", "b", "b.rewound", "made"].map(s.read)).toEqual([
    "two",
    "mine",
    "two b",
    undefined,
  ]);
  // Now the newest is the one just done, and only the other rewind's file is still away
  expect((await s.offers()).slice(1)).toMatchObject([
    { plan: { back: [{ path: "made" }] } },
  ]);
});

test("a taken file whose folder is now a file of yours comes back beside that", async () => {
  const s = await session();
  await s.edits({ "docs/guide.md": "the guide" });
  await s.rewind();
  put(s.repo, { docs: "mine" });
  expect(await s.undo()).toEqual({ back: ["guide.rewound.md"], kept: [] });
  expect([s.read("docs"), s.read("guide.rewound.md")]).toEqual([
    "mine",
    "the guide",
  ]);
});

test("a taken file whose saved copy has expired is named, and the rest come back", async () => {
  const s = await session({}, () => {}, { fake: true });
  await s.edits({ a: "agent a", b: "agent b" });
  await s.rewind();
  const [record] = rewindsIn(s.records);
  const lost = record?.files[0]?.after?.oid ?? "";
  s.store.missing = async (oids) => oids.filter((oid) => oid === lost);
  expect((await s.offers())[0]?.plan).toMatchObject({
    back: [{ path: record?.files[1]?.path }],
    kept: [{ path: record?.files[0]?.path, why: "its saved copy is gone" }],
  });
});

test("a rewind that found every file changed under it has nothing to undo, and hides no other", async () => {
  const s = await session({ a: "one" });
  await s.edits({ made: "agent" });
  await s.rewind();
  await s.runs(() => renameSync(s.at("a"), s.at("b")));
  const plan = await s.plan();
  // You undo the agent's rename yourself while the box is open
  renameSync(s.at("b"), s.at("a"));
  expect((await s.restore(plan)).back).toEqual([]);
  expect(await s.offers()).toMatchObject([
    { whole: true, plan: { back: [{ path: "made" }] } },
  ]);
});

test("what a cut-off undo left half written does not count as back", async () => {
  const s = await session();
  await s.edits({ made: "agent" });
  await s.rewind();
  put(s.repo, { ".skyr-rewind-1": "agent", made: "mine" });
  expect((await s.offers())[0]?.plan.back).toMatchObject([
    { path: "made.rewound" },
  ]);
});
