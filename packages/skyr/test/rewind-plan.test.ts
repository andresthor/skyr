// What a rewind may take back. Each test plays a sequence on real files, then rewinds it.
import {
  copyFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { changedSince } from "../src/rewind/plan.js";
import { commitAll, git, put, scratchDir } from "./rewind.js";
import { session } from "./rewind-play.js";

test("the agent's files go back; the one you edited after it and the one only you edited stay and are named", async () => {
  const s = await session({ a: "1", b: "1", c: "1", mine: "1", idle: "1" });
  await s.edits({ a: "2", b: "2" });
  await s.runs(() => put(s.repo, { c: "3", made: "3" }));
  put(s.repo, { b: "2 and mine", mine: "2" });
  expect(await s.rewind()).toEqual({
    back: ["a", "c", "made"],
    kept: ["b", "mine"],
  });
  expect(["a", "b", "c", "made", "mine"].map(s.read)).toEqual([
    "1",
    "2 and mine",
    "1",
    undefined,
    "2",
  ]);
});

test("a file you edited before the agent did goes back to your version", async () => {
  const s = await session({ a: "1" });
  put(s.repo, { a: "mine" });
  await s.edits({ a: "agent" });
  expect(await s.rewind()).toEqual({ back: ["a"], kept: [] });
  expect(s.read("a")).toBe("mine");
});

test("your edit between two of the agent's keeps the file", async () => {
  const s = await session({ a: "1" });
  await s.edits({ a: "2" });
  put(s.repo, { a: "2 mine" });
  await s.edits({ a: "3 mine" });
  expect(await s.rewind()).toEqual({ back: [], kept: ["a"] });
  expect(s.read("a")).toBe("3 mine");
});

test("what you save while the agent's edit runs is yours unless it is the same file", async () => {
  const s = await session({ a: "1", mine: "1" });
  await s.edits({ a: "2" }, { meanwhile: { mine: "2" } });
  expect(await s.rewind()).toEqual({ back: ["a"], kept: ["mine"] });
});

test("a stretch with no record counts as yours", async () => {
  const s = await session({ a: "1" });
  await s.edits({ a: "2" });
  await s.edits({ a: "3" });
  s.stretches.pop();
  expect(await s.rewind()).toEqual({ back: [], kept: ["a"] });
});

test("a file already as it was is not mentioned", async () => {
  const s = await session({ a: "1", b: "1" });
  await s.edits({ a: "2", b: "2" });
  put(s.repo, { a: "1" });
  await s.edits({ b: "1" });
  expect(await s.rewind()).toEqual({ back: [], kept: [] });
});

test("a rewind can be followed by another, and by new work", async () => {
  const s = await session({ a: "1" });
  await s.edits({ a: "2" });
  await s.rewind();
  expect(await s.rewind()).toEqual({ back: [], kept: [] });
  await s.edits({ a: "3" });
  expect(await s.rewind()).toEqual({ back: ["a"], kept: [] });
  expect(s.read("a")).toBe("1");
});

test("your ignored files survive the agent un-ignoring them, also where the .gitignore hid itself", async () => {
  const s = await session({
    ".gitignore": ".env\n",
    ".env": "KEY",
    "notes/.gitignore": "*\n",
    "notes/mine.md": "mine",
  });
  await s.runs(() => writeFileSync(s.at(".gitignore"), ""));
  await s.runs(() => rmSync(s.at("notes/.gitignore")));
  const { back, kept } = await s.rewind();
  expect(back).toEqual([".gitignore"]);
  expect(kept).toEqual([".env", "notes/mine.md"]);
  expect(s.read(".env")).toBe("KEY");
  expect(s.read("notes/mine.md")).toBe("mine");
});

test("a file you wrote while its name was ignored is not replaced by the agent's old one", async () => {
  const s = await session({ ".gitignore": "", ".env": "sample" });
  await s.runs(() => {
    renameSync(s.at(".env"), s.at(".env.example"));
    put(s.repo, { ".gitignore": ".env\n" });
  });
  put(s.repo, { ".env": "real keys" });
  await s.runs(() => put(s.repo, { ".gitignore": "# none\n" }));
  // What `.env` held before is only in the example now
  expect(await s.rewind()).toEqual({
    back: [".gitignore"],
    kept: [".env", ".env.example"],
  });
  expect(s.read(".env")).toBe("real keys");
});

test("a file moved in from where no snapshot looks is not deleted", async () => {
  const s = await session({ ".gitignore": ".env\n", ".env": "KEY" });
  await s.runs(() => renameSync(s.at(".env"), s.at("env.bak")));
  expect(await s.rewind()).toEqual({ back: [], kept: ["env.bak"] });
  expect(s.read("env.bak")).toBe("KEY");
});

test("a file copied in from an ignored one that is then deleted stays, as it may be the only copy", async () => {
  const s = await session({ ".gitignore": ".env\n", ".env": "KEY" });
  await s.runs(() => {
    put(s.repo, { "env.bak": "KEY" });
    rmSync(s.at(".env"));
  });
  expect(await s.rewind()).toEqual({ back: [], kept: ["env.bak"] });
  expect(s.read("env.bak")).toBe("KEY");
});

test("a file an edit was cut short on stays, since nobody knows what it wrote", async () => {
  const s = await session({ a: "1" });
  await s.edits({ a: "2" }, { how: "failed" });
  await s.edits({ a: "3" });
  expect(await s.rewind()).toEqual({ back: [], kept: ["a"] });
});

test("a new project the agent starts with `git init` leaves the rest of the rewind working", async () => {
  const s = await session({ "sub/a": "1" });
  await s.runs(() => {
    git(s.repo, "init", "-q", "sub");
    put(s.repo, { made: "agent" });
  });
  put(s.repo, { "sub/a": "mine" });
  await s.runs(() => rmSync(s.at("sub/.git"), { recursive: true }));
  await s.edits({ "later.txt": "agent" });
  expect(await s.rewind()).toEqual({
    back: ["later.txt", "made"],
    kept: ["sub/a"],
  });
  expect(s.read("sub/a")).toBe("mine");
});

test("a rename goes back whole", async () => {
  const s = await session({ old: "text" });
  await s.runs(() => renameSync(s.at("old"), s.at("new")));
  expect(await s.rewind()).toEqual({ back: ["new", "old"], kept: [] });
  expect(s.read("old")).toBe("text");
});

test("files a git command brought in are not the agent's to take back", async () => {
  const s = await session({ a: "1", wip: "1" });
  git(s.repo, "add", ".");
  git(s.repo, "commit", "-qm", "base");
  put(s.repo, { wip: "my unfinished work" });
  git(s.repo, "stash", "push", "-q");
  await s.edits({ a: "2" });
  await s.runs(() => git(s.repo, "stash", "pop", "-q"));
  const { back, kept } = await s.rewind();
  expect(back).toEqual(["a"]);
  expect(kept).toEqual(["wip"]);
  expect(s.read("wip")).toBe("my unfinished work");
});

test("a hard reset by the agent gives your uncommitted work back", async () => {
  const s = await session();
  put(s.repo, { "seed.txt": "my unfinished work" });
  await s.runs(() => git(s.repo, "reset", "-q", "--hard"));
  expect(await s.rewind()).toEqual({ back: ["seed.txt"], kept: [] });
  expect(s.read("seed.txt")).toBe("my unfinished work");
});

test("files under a folder the agent made a repo of its own are kept", async () => {
  const s = await session({ "sub/a": "1" });
  await s.runs(() => commitAll(s.at("sub"), {}));
  put(s.repo, { "sub/a": "mine" });
  const { back } = await s.rewind();
  expect(back).toEqual([]);
  expect(s.read("sub/a")).toBe("mine");
});

/** `path` was last written well before anything the agent does. */
const old = (path: string) => {
  const then = new Date(Date.now() - 60_000);
  utimesSync(path, then, then);
};

test("a file you edited and the agent then renamed stays under its new name, however often it moves", async () => {
  const s = await session({ a: "1", other: "1" });
  await s.edits({ a: "2", other: "2" });
  put(s.repo, { a: "2 and mine" });
  await s.runs(() => renameSync(s.at("a"), s.at("b")));
  expect(await s.plan()).toMatchObject({
    back: [{ path: "other" }],
    kept: [{ path: "a" }, { path: "b", why: "it may hold what was in a" }],
  });
  await s.runs(() => renameSync(s.at("b"), s.at("c")));
  expect(await s.rewind()).toEqual({ back: ["other"], kept: ["a", "c"] });
  expect(s.read("c")).toBe("2 and mine");
});

test("a file you edited stays also when the rename replaced one, or you made the old name again", async () => {
  const s = await session({ a: "1", b: "1" });
  await s.edits({ a: "2" });
  put(s.repo, { a: "2 and mine" });
  await s.runs(() => renameSync(s.at("a"), s.at("b")));
  put(s.repo, { a: "new and mine" });
  expect(await s.rewind()).toEqual({ back: [], kept: ["a", "b"] });
  expect([s.read("a"), s.read("b")]).toEqual(["new and mine", "2 and mine"]);
});

test("a file only you edited that the agent renamed comes back as you left it", async () => {
  const s = await session({ a: "1" });
  put(s.repo, { a: "mine" });
  await s.runs(() => renameSync(s.at("a"), s.at("b")));
  expect(await s.rewind()).toEqual({ back: ["a", "b"], kept: [] });
  expect(s.read("a")).toBe("mine");
});

test.each(["an ignored file", "a file from outside the repo"])(
  "%s moved over a saved one stays, as it may be the only copy",
  async (from) => {
    const s = await session({ ".gitignore": "*.local\n", conf: "sample" });
    const source = from.startsWith("an ignored")
      ? s.at("conf.local")
      : join(scratchDir("rewind-outside-"), "conf");
    writeFileSync(source, "real keys");
    old(source);
    await s.runs(() => renameSync(source, s.at("conf")));
    expect(await s.plan()).toMatchObject({
      back: [],
      kept: [{ path: "conf", why: expect.stringContaining("from outside") }],
    });
  },
);

test("a file from outside stays when the agent then edits it", async () => {
  const s = await session();
  const source = join(scratchDir("rewind-outside-"), "notes");
  writeFileSync(source, "mine");
  old(source);
  await s.runs(() => renameSync(source, s.at("notes")));
  await s.edits({ notes: "mine and more" });
  expect(await s.rewind()).toEqual({ back: [], kept: ["notes"] });
});

test("a repo file the agent replaced by way of its own temp file goes back", async () => {
  const s = await session({ a: "1", ".gitignore": "*.tmp\n" });
  await s.runs(() => {
    put(s.repo, { "a.tmp": "2" });
    renameSync(s.at("a.tmp"), s.at("a"));
    copyFileSync(s.at("a"), s.at("copy"));
  });
  expect(await s.rewind()).toEqual({ back: ["a", "copy"], kept: [] });
  expect(s.read("a")).toBe("1");
});

test("work brought back from an older stash is not the agent's to take back", async () => {
  const s = await session({ a: "1" });
  git(s.repo, "add", ".");
  git(s.repo, "commit", "-qm", "base");
  for (const text of ["older work", "newer work"]) {
    put(s.repo, { a: text });
    git(s.repo, "stash", "push", "-q");
  }
  await s.edits({ made: "agent" });
  await s.runs(() => git(s.repo, "stash", "pop", "-q", "stash@{1}"));
  expect(await s.rewind()).toEqual({ back: ["made"], kept: ["a"] });
  expect(s.read("a")).toBe("older work");
});

test("a file written and committed by one command stays, with git named as the reason", async () => {
  const s = await session();
  await s.runs(() => {
    put(s.repo, { made: "1" });
    git(s.repo, "add", ".");
    git(s.repo, "commit", "-qm", "made");
  });
  expect((await s.plan()).kept).toEqual([
    { path: "made", why: "a command that also ran git changed it" },
  ]);
});

test("an ignored file the agent edited is named, since it can't go back", async () => {
  const s = await session({ ".gitignore": ".env\n", ".env": "KEY=1" });
  await s.edits({ ".env": "KEY=2" });
  await s.edits({ ".env": "KEY=3", "seed.txt": "2" });
  expect(await s.plan()).toMatchObject({
    back: [{ path: "seed.txt" }],
    kept: [{ path: ".env", why: expect.stringContaining("never saved") }],
  });
});

test("a rewind can be undone and done again, also what it deleted, but not over what changed since", async () => {
  const s = await session({ a: "1", gone: "1", later: "1" });
  await s.runs(() => {
    put(s.repo, { a: "2a", made: "2m", later: "2l" });
    rmSync(s.at("gone"));
  });
  const all = ["a", "gone", "later", "made"];
  const texts = () => all.map(s.read);
  expect(await s.rewind()).toEqual({ back: all, kept: [] });
  expect(await s.undo()).toEqual({ back: all, kept: [] });
  expect(texts()).toEqual(["2a", undefined, "2l", "2m"]);
  expect(await s.undo()).toEqual({ back: all, kept: [] });
  expect(texts()).toEqual(["1", "1", "1", undefined]);
  put(s.repo, { later: "mine" });
  expect(await s.undo()).toEqual({
    back: ["a", "gone", "later.rewound", "made"],
    kept: [],
  });
  expect(texts()).toEqual(["2a", undefined, "mine", "2m"]);
  expect(s.read("later.rewound")).toBe("2l");
  // The undo was no work of yours, so the same prompt can still be gone back to
  expect((await s.rewind()).back).toEqual([
    "a",
    "gone",
    "later.rewound",
    "made",
  ]);
});

test("the agent's copy of a file you edited stays when the original was then changed or removed", async () => {
  const s = await session({ conf: "1", other: "1" });
  await s.edits({ conf: "2" });
  put(s.repo, { conf: "2 and mine" });
  await s.runs(() => {
    copyFileSync(s.at("conf"), s.at("conf.bak"));
    put(s.repo, { conf: "broken" });
  });
  await s.runs(() => copyFileSync(s.at("conf.bak"), s.at("again")));
  await s.runs(() => rmSync(s.at("conf")));
  await s.edits({ other: "2", again: "3" });
  // What `conf` held last is in no file, so `again` might be where it went
  expect(await s.rewind()).toEqual({
    back: ["other"],
    kept: ["again", "conf", "conf.bak"],
  });
  expect(s.read("conf.bak")).toBe("2 and mine");
});

test("a copy of what is still in the file you edited goes", async () => {
  const s = await session({ conf: "1" });
  await s.edits({ conf: "2" });
  put(s.repo, { conf: "2 and mine" });
  await s.runs(() => copyFileSync(s.at("conf"), s.at("conf.bak")));
  expect(await s.rewind()).toEqual({ back: ["conf.bak"], kept: ["conf"] });
});

test("an undo leaves what you put in a file's place, and brings the taken one back beside it", async () => {
  const s = await session({ a: "1" });
  await s.runs(() => renameSync(s.at("a"), s.at("b")));
  await s.rewind();
  put(s.repo, { b: "mine" });
  expect(await s.undo()).toEqual({ back: ["a", "b.rewound"], kept: [] });
  expect(["a", "b", "b.rewound"].map(s.read)).toEqual([undefined, "mine", "1"]);
});

test("the files of a nested repo survive also where `.gitignore` lets every folder back in", async () => {
  const s = await session(
    { ".gitignore": "/*\n!*/\n!/.gitignore\n!/libs\n" },
    (repo) => commitAll(join(repo, "libs/foo"), { "x.txt": "mine" }),
  );
  await s.runs(() => put(s.repo, { "libs/y.txt": "1" }));
  await s.runs(() => {
    rmSync(s.at("libs/foo/.git"), { recursive: true });
    put(s.repo, { "libs/foo/x.txt": "mine, changed" });
  });
  expect(await s.rewind()).toEqual({
    back: ["libs/y.txt"],
    kept: ["libs/foo/x.txt"],
  });
});

/** You make `dir` a repo of its own, and stash a new file of yours in it. */
const stashIn = (dir: string) => {
  commitAll(dir, {});
  put(dir, { "mine.txt": "mine" });
  git(dir, "stash", "-qu");
};

test.each(["sub", "sub/deep"])(
  "what the agent takes out of the stash of %s, a repo since its files were saved, stays",
  async (dir) => {
    const s = await session({ [`${dir}/a.txt`]: "1", b: "1", c: "1", d: "1" });
    await s.edits({ b: "2" });
    stashIn(s.at(dir));
    await s.runs(() => {
      git(s.at(dir), "stash", "pop", "-q");
      renameSync(s.at(`${dir}/mine.txt`), s.at("moved"));
      put(s.repo, { [`${dir}/a.txt`]: "2", c: "2" });
      rmSync(s.at("d"));
    });
    // A new file may be from there, as may any in the folder
    expect(await s.rewind()).toEqual({
      back: ["b", "c", "d"],
      kept: ["moved", `${dir}/a.txt`],
    });
    expect(s.read("moved")).toBe("mine");
  },
);

test("work popped from the stash of a repo inside this one stays where the same command removed a copy of it", async () => {
  const s = await session({ "sub/a.txt": "1" });
  commitAll(s.at("sub"), {});
  put(s.repo, { "sub/mine.txt": "mine" });
  await s.runs(() => copyFileSync(s.at("sub/mine.txt"), s.at("backup")));
  git(s.at("sub"), "stash", "-qu");
  await s.runs(() => {
    git(s.at("sub"), "stash", "pop", "-q");
    rmSync(s.at("backup"));
  });
  expect(await s.rewind()).toEqual({ back: [], kept: ["sub/mine.txt"] });
});

test("a repo inside this one is watched also while its stash holds every file saved there", async () => {
  const s = await session({ "sub/a.txt": "1", "lib/a.txt": "1" });
  for (const dir of ["sub", "lib"]) {
    git(s.repo, "init", "-q", dir);
    git(s.at(dir), "commit", "-q", "--allow-empty", "-m", "x");
  }
  await s.runs(() => {
    rmSync(s.at("lib/a.txt"));
    put(s.repo, { made: "agent" });
  });
  put(s.repo, { "sub/mine.txt": "mine" });
  git(s.at("sub"), "stash", "-qu");
  await s.runs(() => {
    git(s.at("sub"), "stash", "pop", "-q");
    renameSync(s.at("sub/mine.txt"), s.at("moved"));
  });
  const { back, kept } = await s.rewind();
  expect(back).toEqual(["lib/a.txt", "made"]);
  expect(kept).toContain("moved");
});

test("what the agent applies from the stash of a repo inside this one stays, once that is dropped too", async () => {
  const s = await session({ "sub/a.txt": "1" });
  stashIn(s.at("sub"));
  await s.runs(() => {
    git(s.at("sub"), "stash", "apply", "-q");
    put(s.repo, { made: "agent" });
  });
  await s.runs(() => git(s.at("sub"), "stash", "drop", "-q"));
  expect(await s.rewind()).toEqual({ back: ["made"], kept: ["sub/mine.txt"] });
});

test("the agent's other work in a folder that became a repo goes back, and yours stays within reach", async () => {
  const s = await session({ "sub/a.txt": "1", "sub/b.txt": "1" });
  stashIn(s.at("sub"));
  put(s.repo, { "sub/notes.txt": "my notes" });
  await s.edits({ "sub/a.txt": "2" });
  await s.runs(() => {
    copyFileSync(s.at("sub/notes.txt"), s.at("copy"));
    rmSync(s.at("sub/notes.txt"));
    rmSync(s.at("sub/b.txt"));
  });
  expect(await s.rewind()).toEqual({
    back: ["copy", "sub/a.txt", "sub/b.txt", "sub/notes.txt"],
    kept: [],
  });
  expect(s.read("sub/notes.txt")).toBe("my notes");
});

test("files the agent wrote and then made a repo of go back", async () => {
  const s = await session();
  await s.edits({ "app/a.txt": "1" });
  await s.runs(() => commitAll(s.at("app"), { "app.txt": "1" }));
  expect(await s.rewind()).toEqual({
    back: ["app/a.txt", "app/app.txt"],
    kept: [],
  });
});

test("the agent's copy of a file stays when you were the one to change or delete the original", async () => {
  const s = await session({ conf: "my settings", other: "1" });
  put(s.repo, { "notes.md": "my notes" });
  await s.runs(() => {
    copyFileSync(s.at("conf"), s.at("conf.bak"));
    copyFileSync(s.at("notes.md"), s.at("docs.md"));
  });
  await s.edits({ other: "2" });
  put(s.repo, { conf: "new settings" });
  rmSync(s.at("notes.md"));
  expect(await s.rewind()).toEqual({
    back: ["other"],
    kept: ["conf", "conf.bak", "docs.md"],
  });
});

test("a copy the agent wrote with its write tool, or that an undo brought back, stays like any other", async () => {
  const s = await session({ a: "1", b: "my work" });
  await s.edits({ a: "2" });
  put(s.repo, { a: "2 and mine" });
  await s.edits({ "a.new": "2 and mine" });
  await s.runs(() => rmSync(s.at("a")));
  await s.runs(() => renameSync(s.at("b"), s.at("b.new")));
  await s.rewind();
  expect([s.read("a.new"), s.read("b")]).toEqual(["2 and mine", "my work"]);
  await s.undo();
  put(s.repo, { b: "something else" });
  const { kept } = await s.rewind();
  expect(kept).toEqual(["a", "a.new", "b", "b.new"]);
});

const MINE = "function mine() {\n  return helpful(work);\n}\n";

test.each(["edit", "command"] as const)(
  "what you added to a file stays where the agent moved it, by %s; its other new files go",
  async (how) => {
    const s = await session({ utils: "const kept = one;\n" });
    await s.edits({ utils: "const kept = two;\n" });
    put(s.repo, { utils: `const kept = two;\n${MINE}` });
    const split = {
      helpers: `// Helpers\n${MINE}`,
      utils: "const kept = two;\nconst three = 3;\n",
    };
    if (how === "edit") await s.edits(split);
    else await s.runs(() => put(s.repo, split));
    await s.edits({ unrelated: "const nothing = shared;\n}\n" });
    expect(await s.rewind()).toEqual({
      back: ["unrelated"],
      kept: ["helpers", "utils"],
    });
  },
);

test("the agent's new files go when what you added is still in place", async () => {
  const s = await session({ utils: "const kept = one;\n" });
  await s.edits({ utils: "const kept = two;\n" });
  put(s.repo, { utils: `const kept = two;\n${MINE}` });
  await s.edits({ utils: `const kept = three;\n${MINE}`, helpers: MINE });
  expect(await s.rewind()).toEqual({ back: ["helpers"], kept: ["utils"] });
});

test("when your file was rewritten beyond recognition and removed, every new file stays", async () => {
  const s = await session({ "c.json": '{"name": "one"}', other: "1" });
  await s.edits({ "c.json": '{"name": "two"}' });
  put(s.repo, { "c.json": '{"name": "two", "mine": true}' });
  await s.runs(() => put(s.repo, { "c.yaml": "name: two\nmine: true\n" }));
  await s.edits({ other: "2" });
  await s.runs(() => rmSync(s.at("c.json")));
  expect(await s.rewind()).toEqual({
    back: ["other"],
    kept: ["c.json", "c.yaml"],
  });
});

test("stashed work the agent applied stays, even once the stash is dropped", async () => {
  const s = await session({ wip: "1" });
  git(s.repo, "add", ".");
  git(s.repo, "commit", "-qm", "base");
  put(s.repo, { wip: "unfinished", fresh: "also unfinished" });
  git(s.repo, "stash", "push", "-qu");
  await s.runs(() => {
    git(s.repo, "stash", "apply", "-q");
    put(s.repo, { made: "agent" });
  });
  await s.runs(() => git(s.repo, "stash", "drop", "-q"));
  expect(await s.rewind()).toEqual({ back: ["made"], kept: ["fresh", "wip"] });
});

test("removing a file someone else wrote to keeps only the new files that can hold it", async () => {
  const s = await session();
  await s.edits({ feature: "the feature", "dev.log": "started" });
  put(s.repo, { "dev.log": "started\nserved a page" });
  await s.edits({ later: "the rest" });
  await s.runs(() => rmSync(s.at("dev.log")));
  expect(await s.rewind()).toEqual({
    back: ["feature"],
    kept: ["later"],
  });
});

test("a file the agent edited and then moved, split or removed goes back whole when you touched nothing", async () => {
  const s = await session({
    utils: "const one = 1;\nconst two = 2;\n",
    test: "import { expect } from here;\n",
  });
  await s.edits({ utils: "const one = 1;\nconst three = 3;\n" });
  await s.runs(() => renameSync(s.at("utils"), s.at("moved")));
  await s.edits({ test: "import { expect, vi } from here;\n" });
  await s.edits({ other: "import { expect, vi } from here;\nnew();\n" });
  await s.runs(() => rmSync(s.at("test")));
  expect(await s.rewind()).toEqual({
    back: ["moved", "other", "test", "utils"],
    kept: [],
  });
});

test("a line of a file you deleted keeps one of the agent's new files, not all that have it", async () => {
  const s = await session({ "old.test": "import { test } from here;\n" });
  const text = (n: number) => `import { test } from here;\nnumber(${n});\n`;
  await s.edits({ n1: text(1), n2: text(2), n3: text(3) });
  rmSync(s.at("old.test"));
  const { back, kept } = await s.rewind();
  expect(back).toHaveLength(2);
  expect(kept).toHaveLength(2);
});

/** Who `changedSince` says changed each file, from the start of the session on. */
async function changed(s: Awaited<ReturnType<typeof session>>, from = 0) {
  const start = s.stretches[from]?.from ?? (await s.store.take());
  const found = await changedSince(
    s.store,
    start,
    s.stretches.slice(from),
    await s.store.take(),
  );
  return found.map(({ path, by }) => `${path} ${by}`);
}

test("every file that differs is listed by path, with who changed it", async () => {
  const s = await session({ a: "1", both: "1", mine: "1", same: "1" });
  const start = await s.point();
  put(s.repo, { mine: "2" });
  await s.edits({ a: "2", both: "2", same: "2" }, { meanwhile: { new: "1" } });
  put(s.repo, { both: "3" });
  await s.runs(() => put(s.repo, { same: "1", made: "1" }));
  const found = await changedSince(
    s.store,
    start.snapshot,
    s.stretches,
    await s.store.take(),
  );
  expect(found.map(({ path, by }) => `${path} ${by}`)).toEqual([
    "a agent",
    "both both",
    "made agent",
    "mine others",
    "new others",
  ]);
  const [a, , made] = found;
  expect([a?.before, a?.after]).toEqual([
    expect.objectContaining({ mode: "100644" }),
    expect.objectContaining({ mode: "100644" }),
  ]);
  expect(made?.before).toBeNull();
});

test("a command that moved HEAD counts as git, as the agent's where the agent changed the file too, and as both where you did", async () => {
  const s = await session({ edited: "1", saved: "1", git: "1" });
  const start = await s.point();
  await s.edits({ edited: "2" });
  put(s.repo, { saved: "2" });
  await s.runs(() => {
    put(s.repo, { git: "2", edited: "3", saved: "3" });
    git(s.repo, "add", ".");
    git(s.repo, "commit", "-qm", "moved");
  });
  const found = await changedSince(
    s.store,
    start.snapshot,
    s.stretches,
    await s.store.take(),
  );
  expect(found.map(({ path, by }) => `${path} ${by}`)).toEqual([
    "edited agent",
    "git git",
    "saved both",
  ]);
});

test("what an edit that failed may have written counts as the agent's", async () => {
  const s = await session({ a: "1" });
  await s.edits({ a: "2" }, { how: "failed" });
  expect(await changed(s)).toEqual(["a agent"]);
});

test("a file that became ignored is still listed, as not saved", async () => {
  const s = await session({ a: "1" });
  const start = await s.point();
  await s.runs(() => put(s.repo, { ".gitignore": "a\n" }));
  const found = await changedSince(
    s.store,
    start.snapshot,
    s.stretches,
    await s.store.take(),
  );
  expect(found.find(({ path }) => path === "a")?.after).toBe("unseen");
});

test("a file back in an earlier state is listed under who had changed it by then", async () => {
  const s = await session({ a: "1", b: "1" });
  const start = await s.point();
  put(s.repo, { a: "mine", b: "mine" });
  await s.edits({ a: "2", b: "2" });
  await s.edits({ a: "mine" });
  put(s.repo, { b: "1" });
  await s.edits({ b: "3" });
  const found = await changedSince(
    s.store,
    start.snapshot,
    s.stretches,
    await s.store.take(),
  );
  expect(found.map(({ path, by }) => `${path} ${by}`)).toEqual([
    "a others",
    "b agent",
  ]);
});

test("a file that was ignored only in between is listed as it was at the start and is now", async () => {
  const s = await session({ gone: "1" });
  const start = await s.point();
  await s.runs(() => put(s.repo, { ".gitignore": "made\nbrief\n" }));
  await s.runs(() => put(s.repo, { made: "1", brief: "1" }));
  await s.runs(() => rmSync(join(s.repo, ".gitignore")));
  await s.runs(() => rmSync(join(s.repo, "brief")));
  await s.runs(() => rmSync(join(s.repo, "gone")));
  await s.runs(() => put(s.repo, { ".gitignore": "gone\n" }));
  await s.runs(() => put(s.repo, { gone: "2" }));
  const found = await changedSince(
    s.store,
    start.snapshot,
    s.stretches,
    await s.store.take(),
  );
  expect(found).toEqual([
    expect.objectContaining({ path: ".gitignore", before: null, by: "agent" }),
    expect.objectContaining({ path: "gone", after: "unseen" }),
    expect.objectContaining({ path: "made", before: null, by: "agent" }),
  ]);
});

test("a pull is git's also when its command removed an ignored folder, and your commit during an edit is yours", async () => {
  const s = await session({ ".gitignore": "junk/\n", "junk/x": "1" });
  const start = await s.point();
  await s.runs(() => {
    put(s.repo, { pulled: "1" });
    git(s.repo, "add", ".");
    git(s.repo, "commit", "-qm", "pulled");
    rmSync(join(s.repo, "junk"), { recursive: true });
  });
  await s.edits({ a: "1" }, { meanwhile: { mine: "1" } });
  const edited = s.stretches.at(-1);
  if (edited) edited.to.head = "moved";
  const found = await changedSince(
    s.store,
    start.snapshot,
    s.stretches,
    await s.store.take(),
  );
  expect(found.map(({ path, by }) => `${path} ${by}`)).toEqual([
    "a agent",
    "mine others",
    "pulled git",
  ]);
});
