// What a rewind may take back. Each test plays a sequence on real files, then rewinds it.
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { planRewind, type Stretch } from "../src/rewind/plan.js";
import { restoreFiles } from "../src/rewind/restore.js";
import { commitAll, git, gitRepo, opened, put, scratchDir } from "./rewind.js";

/** A repo holding `files`, with the chosen point right after they were written. */
async function session(files: Record<string, string> = {}) {
  const repo = gitRepo("rewind-repo-");
  put(repo, files);
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const start = await store.take();
  const stretches: Stretch[] = [];
  const during = async (by: Stretch["by"], work: () => void) => {
    const from = await store.take();
    work();
    stretches.push({ from, to: await store.take(), by });
  };
  const at = (path: string) => join(repo, path);
  return {
    repo,
    at,
    store,
    stretches,
    /** The agent's edit tool writes these files. */
    edits: (changed: Record<string, string>) =>
      during(Object.keys(changed), () => put(repo, changed)),
    /** The agent's shell runs `work`. */
    runs: (work: () => void) => during("command", work),
    read: (path: string) =>
      existsSync(at(path)) ? readFileSync(at(path), "utf8") : undefined,
    async rewind() {
      const now = await store.take();
      const plan = await planRewind(store, start, stretches, now);
      const done = await restoreFiles(store, plan.back, repo);
      const kept = [...plan.kept, ...done.kept].map(({ path }) => path).sort();
      const { restored } = done;
      stretches.push({ from: now, to: await store.take(), by: restored });
      return { back: [...restored].sort(), kept };
    },
  };
}

test("the agent's files go back; the one you edited after it and the one only you edited stay and are named", async () => {
  const s = await session({ a: "1", b: "1", c: "1", mine: "1", idle: "1" });
  await s.edits({ a: "2", b: "2" });
  await s.runs(() => put(s.repo, { c: "2", made: "2" }));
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
  await s.edits({ a: "2" });
  const last = s.stretches.at(-1);
  put(s.repo, { mine: "2" });
  if (last) last.to = await s.store.take();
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
  await s.runs(() => {
    writeFileSync(s.at(".gitignore"), "");
    rmSync(s.at("notes/.gitignore"));
  });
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
  const { kept } = await s.rewind();
  expect(kept).toEqual([".env"]);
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
  await s.edits({ a: "2" });
  const cut = s.stretches.pop();
  if (cut) s.stretches.push({ ...cut, by: [], unclear: ["a"] });
  await s.edits({ a: "3" });
  expect(await s.rewind()).toEqual({ back: [], kept: ["a"] });
});

test("a new project the agent starts with `git init` leaves the rest of the rewind working", async () => {
  const s = await session({ "sub/a": "1" });
  await s.runs(() => {
    git(s.repo, "init", "-q", "sub");
    put(s.repo, { made: "1" });
  });
  put(s.repo, { "sub/a": "mine" });
  await s.runs(() => rmSync(s.at("sub/.git"), { recursive: true }));
  await s.edits({ "later.txt": "1" });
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
