// The snapshot store: what it sees, what it never touches, and how long it lives.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  type FileChange,
  openSnapshots,
  type Snapshot,
} from "../src/rewind/snapshots.js";
import {
  changesBetween,
  commitAll,
  diff,
  git,
  gitRepo,
  opened,
  put,
  scratchDir,
} from "./rewind.js";

/** Every file under `dir` with its size and mtime. */
const listing = (dir: string) =>
  (readdirSync(dir, { recursive: true }) as string[]).sort().map((name) => {
    const { size, mtimeMs } = statSync(join(dir, name));
    return `${name} ${size} ${mtimeMs}`;
  });

const DAY = 24 * 60 * 60 * 1000;

test("the repo's own .git is not written to, down to the times of its files", async () => {
  const repo = gitRepo("rewind-repo-");
  // An index that no longer matches the files is what makes git want to refresh it
  put(repo, { "seed.txt": "changed\n", "new.txt": "new\n" });
  const before = listing(join(repo, ".git"));
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  put(repo, { "new.txt": "newer\n" });
  await diff(store, a, await store.take());
  expect(listing(join(repo, ".git"))).toEqual(before);
});

test("a snapshot sees new, changed and deleted files in the whole repo, from any folder in it", async () => {
  const repo = gitRepo("rewind-repo-");
  put(repo, { "sub/here.txt": "1", "gone.txt": "1", "same.txt": "1" });
  const store = await opened(scratchDir("rewind-agent-"), join(repo, "sub"));
  const a = await store.take();
  put(repo, { "sub/here.txt": "2", "top ü.txt": "1" });
  rmSync(join(repo, "gone.txt"));
  const b = await store.take();
  expect(await diff(store, a, b)).toEqual([
    "+top ü.txt",
    "-gone.txt",
    "~sub/here.txt",
  ]);
});

test("each pair gets its own changes, also when some pairs have none", async () => {
  const repo = gitRepo("rewind-repo-");
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  put(repo, { "x.txt": "1" });
  const b = await store.take();
  const found = await store.changes([
    [a, a],
    [a, b],
    [b, b],
    [b, a],
  ]);
  expect(found.map((changes) => changes.map((c) => c.path))).toEqual([
    [],
    ["x.txt"],
    [],
    ["x.txt"],
  ]);
});

test("ignored files stay out, by .gitignore and by the repo's and the user's exclude files", async () => {
  const repo = gitRepo("rewind-repo-");
  const userRules = join(scratchDir("rewind-home-"), "ignore");
  writeFileSync(userRules, "*.mine\n");
  git(repo, "config", "core.excludesFile", userRules);
  put(repo, { ".gitignore": "dist/\n", ".git/info/exclude": "/notes\n" });
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  put(repo, { "dist/x": "1", notes: "1", "a.mine": "1", "b.txt": "1" });
  expect(await diff(store, a, await store.take())).toEqual(["+b.txt"]);
});

test("a file the repo tracks is seen even where .gitignore names it", async () => {
  const repo = gitRepo("rewind-repo-");
  put(repo, { ".gitignore": "*.gen\n", "kept.gen": "1" });
  git(repo, "add", "-f", "kept.gen");
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  put(repo, { "kept.gen": "2" });
  expect(await diff(store, a, await store.take())).toEqual(["~kept.gen"]);
});

test("content is saved byte for byte, whatever conversion the repo asks for", async () => {
  const repo = gitRepo("rewind-repo-");
  put(repo, { ".gitattributes": "* text=auto eol=lf\n*.big filter=lfs\n" });
  git(repo, "config", "filter.lfs.clean", "false");
  git(repo, "config", "filter.lfs.required", "true");
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  const mixed = "one\r\ntwo\nthree\r\n";
  put(repo, { "mixed.txt": mixed, "x.big": mixed });
  const changes = await changesBetween(store, a, await store.take());
  expect(changes.map((c) => c.path).sort()).toEqual(["mixed.txt", "x.big"]);
  for (const { after } of changes) {
    if (!after || after === "unseen") throw new Error("not saved");
    expect(String(await store.blob(after.oid))).toBe(mixed);
  }
});

test("a linked worktree is saved like any other", async () => {
  const repo = gitRepo("rewind-repo-");
  const linked = join(scratchDir("rewind-linked-"), "tree");
  git(repo, "worktree", "add", "-q", linked);
  const store = await opened(scratchDir("rewind-agent-"), linked);
  const a = await store.take();
  put(linked, { "x.txt": "1" });
  put(repo, { "elsewhere.txt": "1" });
  expect(await diff(store, a, await store.take())).toEqual(["+x.txt"]);
});

test("outside a git repo there is no store, and nothing is made", async () => {
  const agentDir = scratchDir("rewind-agent-");
  expect(
    await openSnapshots(agentDir, scratchDir("rewind-plain-")),
  ).toBeUndefined();
  expect(readdirSync(agentDir)).toEqual([]);
});

test("a git that can't be run is an error, not a folder without a repo", async () => {
  const repo = gitRepo("rewind-repo-");
  vi.stubEnv("PATH", scratchDir("rewind-nothing-"));
  onTestFinished(() => void vi.unstubAllEnvs());
  await expect(
    openSnapshots(scratchDir("rewind-agent-"), repo),
  ).rejects.toThrow("ENOENT");
});

test("a store inside the repo it saves does not save itself", async () => {
  const repo = gitRepo("rewind-repo-");
  const store = await opened(join(repo, "agent"), repo);
  const a = await store.take();
  put(repo, { "x.txt": "1" });
  expect(await diff(store, a, await store.take())).toEqual(["+x.txt"]);
});

/** The paths `changes` can't vouch for on the older side, sorted. */
const unseenBefore = (changes: FileChange[]) =>
  changes
    .filter(({ before }) => before === "unseen")
    .map(({ path }) => path)
    .sort();

test("a file that was ignored at the time is unseen, not absent, also below a .gitignore that hides itself", async () => {
  const repo = gitRepo("rewind-repo-");
  put(repo, {
    ".gitignore": ".env\ndist/\n",
    ".env": "KEY=1",
    "dist/a/b.js": "1",
    "notes/.gitignore": "*\n",
    "notes/mine.md": "mine",
  });
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  put(repo, { ".gitignore": "", "notes/.gitignore": "", "new.txt": "1" });
  const b = await store.take();
  const there = await changesBetween(store, a, b);
  expect(there.find(({ path }) => path === "new.txt")?.before).toBeNull();
  expect(unseenBefore(there)).toEqual([
    ".env",
    "dist/a/b.js",
    "notes/.gitignore",
    "notes/mine.md",
  ]);
  const back = await changesBetween(store, b, a);
  expect(back.find(({ path }) => path === ".env")?.after).toBe("unseen");
});

test("the files of a nested repo never show up as new, not even once it stops being one", async () => {
  const repo = gitRepo("rewind-repo-");
  commitAll(join(repo, "nested"), { "work.txt": "1" });
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  expect(a.partial).toBeUndefined();
  execFileSync("mv", [join(repo, "nested/.git"), scratchDir("rewind-git-")]);
  expect(await diff(store, a, await store.take())).toEqual([]);
});

test("looking at a submodule does not write to it", async () => {
  const repo = gitRepo("rewind-repo-");
  commitAll(join(repo, "nested"), { "work.txt": "1" });
  put(repo, { "nested/work.txt": "2" });
  const later = new Date(Date.now() + 5000);
  utimesSync(join(repo, "nested/work.txt"), later, later);
  const before = listing(join(repo, "nested/.git"));
  const store = await opened(scratchDir("rewind-agent-"), repo);
  await store.take();
  await store.take();
  expect(listing(join(repo, "nested/.git"))).toEqual(before);
});

test.each([
  [
    "a file nobody may read",
    (repo: string) => {
      put(repo, { "secret.txt": "1" });
      chmodSync(join(repo, "secret.txt"), 0);
    },
  ],
  [
    "a folder nobody may read",
    (repo: string) => {
      put(repo, { "locked/x.txt": "1" });
      chmodSync(join(repo, "locked"), 0);
      onTestFinished(() => chmodSync(join(repo, "locked"), 0o700));
    },
  ],
])(
  "%s leaves the rest saved, and anything missing is unseen",
  async (_name, spoil) => {
    const repo = gitRepo("rewind-repo-");
    spoil(repo);
    const store = await opened(scratchDir("rewind-agent-"), repo);
    const a = await store.take();
    expect(a.partial).toBe(true);
    put(repo, { "x.txt": "1", "seed.txt": "2" });
    const later = await changesBetween(store, a, await store.take());
    expect(later.map(({ path }) => path).sort()).toEqual(["seed.txt", "x.txt"]);
    expect(unseenBefore(later)).toEqual(["x.txt"]);
  },
);

test("a commit and a stash show in the snapshot's head, an edit does not", async () => {
  const repo = gitRepo("rewind-repo-");
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const heads = [(await store.take()).head];
  put(repo, { "seed.txt": "2" });
  heads.push((await store.take()).head);
  git(repo, "stash", "push", "-q");
  heads.push((await store.take()).head);
  git(repo, "commit", "-q", "--allow-empty", "-m", "x");
  heads.push((await store.take()).head);
  expect(heads[1]).toBe(heads[0]);
  expect(new Set(heads).size).toBe(3);
});

test("a later session joins the store and still sees an edit made in the same second as the last snapshot", async () => {
  const repo = gitRepo("rewind-repo-");
  const agentDir = scratchDir("rewind-agent-");
  const first = await opened(agentDir, repo);
  const writtenAt = () =>
    Math.floor(statSync(join(repo, "x.txt")).ctimeMs / 1000);
  let a: Snapshot;
  let written: number;
  do {
    put(repo, { "x.txt": "aaaa" });
    written = writtenAt();
    a = await first.take();
    put(repo, { "x.txt": "bbbb" });
  } while (writtenAt() !== written);
  // The risk is a copy of the index that is a second newer than the edit, by the disk's own clock
  await setTimeout(1020 - (Date.now() % 1000));
  const second = await opened(agentDir, repo);
  expect(second.id).toBe(first.id);
  expect(await diff(second, a, await second.take())).toEqual(["~x.txt"]);
});

test("a store recorded for another repo is not used", async () => {
  const agentDir = scratchDir("rewind-agent-");
  const other = await opened(agentDir, gitRepo("rewind-repo-"));
  const mine = await opened(agentDir, gitRepo("rewind-repo-"), other.id);
  expect(mine.id).not.toBe(other.id);
});

test("a store is joined for 14 days, found by its id after that, and deleted 14 days after its last use", async () => {
  const repo = gitRepo("rewind-repo-");
  const agentDir = scratchDir("rewind-agent-");
  const base = join(agentDir, "skyr", "rewind");
  const { id: young } = await opened(agentDir, repo);
  const [key = ""] = young.split("-");
  const old = `${key}-${Date.now() - 15 * DAY}`;
  execFileSync("mv", [join(base, young), join(base, old)]);
  expect((await opened(agentDir, repo, old)).id).toBe(old);
  expect((await opened(agentDir, repo)).id).not.toBe(old);

  const unused = new Date(Date.now() - 15 * DAY);
  utimesSync(join(base, old), unused, unused);
  expect((await opened(agentDir, repo, old)).id).not.toBe(old);
  expect(existsSync(join(base, old))).toBe(false);
});

test("the saved files are for the user only", async () => {
  const agentDir = scratchDir("rewind-agent-");
  await opened(agentDir, gitRepo("rewind-repo-"));
  expect(statSync(join(agentDir, "skyr", "rewind")).mode & 0o777).toBe(0o700);
});

test("snapshots asked for at once are taken one after another", async () => {
  const repo = gitRepo("rewind-repo-");
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const all = await Promise.all([store.take(), store.take(), store.take()]);
  expect(new Set(all.map(({ tree }) => tree)).size).toBe(1);
});
