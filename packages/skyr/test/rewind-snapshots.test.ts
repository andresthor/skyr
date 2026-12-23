// The snapshot store: what it sees, what it never touches, and how long it lives.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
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
  hangingGit,
  isRunning,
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

test("a saved folder nobody may enter for a while does not stop the saving", async () => {
  const repo = gitRepo("rewind-repo-");
  put(repo, { "locked/x.txt": "1" });
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  chmodSync(join(repo, "locked"), 0);
  onTestFinished(() => chmodSync(join(repo, "locked"), 0o700));
  put(repo, { "y.txt": "1" });
  expect(await diff(store, a, await store.take())).toContain("+y.txt");
});

test("a repo that a saved folder became shows when its HEAD or stash moves, in a later session too", async () => {
  const repo = gitRepo("rewind-repo-");
  const agentDir = scratchDir("rewind-agent-");
  put(repo, { "sub/deep/a.txt": "1", "no/a.txt": "1", "file/a.txt": "1" });
  const first = await opened(agentDir, repo);
  expect(await first.take()).not.toHaveProperty("inner");
  // Neither of these is a repo
  put(repo, { "no/.git/notes": "1", "file/.git": "1" });
  commitAll(join(repo, "sub"), {});
  const before = listing(join(repo, "sub/.git"));
  const a = await first.take();
  expect(Object.keys(a.inner ?? {})).toEqual(["sub"]);
  expect(listing(join(repo, "sub/.git"))).toEqual(before);
  put(repo, { "sub/deep/a.txt": "2" });
  const edited = await first.take();
  expect(edited.inner).toEqual(a.inner);
  expect(await first.peek()).toMatchObject({ inner: a.inner });
  await first.close();
  const second = await opened(agentDir, repo);
  git(join(repo, "sub"), "stash", "-q");
  const stashed = await second.take();
  expect(Object.keys(stashed.inner ?? {})).toEqual(["sub"]);
  expect(stashed.inner).not.toEqual(a.inner);
  expect(stashed.head).toBe(a.head);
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

test("what nobody may read is unseen, and the rest is saved and known", async () => {
  const repo = gitRepo("rewind-repo-");
  put(repo, { "secret.txt": "1", "locked/x.txt": "1" });
  chmodSync(join(repo, "secret.txt"), 0);
  chmodSync(join(repo, "locked"), 0);
  onTestFinished(() => chmodSync(join(repo, "locked"), 0o700));
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  chmodSync(join(repo, "secret.txt"), 0o600);
  chmodSync(join(repo, "locked"), 0o700);
  put(repo, { "x.txt": "1", "seed.txt": "2" });
  const later = await changesBetween(store, a, await store.take());
  expect(later.map(({ path }) => path).sort()).toEqual([
    "locked/x.txt",
    "secret.txt",
    "seed.txt",
    "x.txt",
  ]);
  expect(unseenBefore(later)).toEqual(["locked/x.txt", "secret.txt"]);
});

test("a saved file that can't be read for a while is unseen then, not unchanged", async () => {
  const repo = gitRepo("rewind-repo-");
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  put(repo, { "seed.txt": "changed and longer" });
  chmodSync(join(repo, "seed.txt"), 0);
  const b = await store.take();
  chmodSync(join(repo, "seed.txt"), 0o600);
  expect(await changesBetween(store, a, b)).toMatchObject([
    { path: "seed.txt", after: "unseen" },
  ]);
  expect(await changesBetween(store, b, await store.take())).toMatchObject([
    { path: "seed.txt", before: "unseen" },
  ]);
});

test("a file `.gitignore` names from now on is not saved any more, in later sessions either", async () => {
  const repo = gitRepo("rewind-repo-");
  const agentDir = scratchDir("rewind-agent-");
  put(repo, { ".env": "KEY=" });
  const first = await opened(agentDir, repo);
  await first.take();
  put(repo, { ".gitignore": ".env\n" });
  const ignored = await first.take();
  put(repo, { ".env": "KEY=secret" });
  expect(await first.take()).toMatchObject({ tree: ignored.tree });
  await first.close();
  const second = await opened(agentDir, repo);
  expect(await second.take()).toMatchObject({ tree: ignored.tree });
  expect(await second.hides(ignored, ".env")).toBe(true);
});

test("a secret written into a file as `.gitignore` starts to name it never reaches the store", async () => {
  const repo = gitRepo("rewind-repo-");
  const agentDir = scratchDir("rewind-agent-");
  put(repo, { ".env": "KEY=" });
  const store = await opened(agentDir, repo);
  await store.take();
  put(repo, { ".gitignore": ".env\n", ".env": "KEY=secret" });
  await store.take();
  const secret = git(repo, "hash-object", ".env").trim();
  expect(await store.missing([secret])).toEqual([secret]);
});

test("no command a repo's own config names is run, the repo's or a nested one's", async () => {
  const repo = gitRepo("rewind-repo-");
  const ran = join(scratchDir("rewind-ran-"), "ran");
  const nested = join(repo, "nes[t]ed");
  commitAll(nested, { "work.txt": "1" });
  for (const dir of [repo, nested]) {
    const spy = `touch '${ran}'; cat`;
    put(dir, { ".gitattributes": "* filter=spy\n" });
    git(dir, "config", "filter.spy.clean", spy);
    git(dir, "config", "core.fsmonitor", `touch '${ran}'; false`);
  }
  put(nested, { "work.txt": "2" });
  const store = await opened(scratchDir("rewind-agent-"), repo);
  await store.take();
  // The first look finds the nested repo; from then on git is told to stay out of it
  rmSync(ran, { force: true });
  put(nested, { "work.txt": "3" });
  await store.take();
  expect(existsSync(ran)).toBe(false);
});

test("nor one of a repo that a saved folder became, nor a hook of it", async () => {
  const repo = gitRepo("rewind-repo-");
  const inner = join(repo, "sub");
  put(inner, { "a.txt": "1" });
  const store = await opened(scratchDir("rewind-agent-"), repo);
  commitAll(inner, { ".gitattributes": "* filter=spy diff=spy\n" });
  put(inner, { "a.txt": "2" });
  git(inner, "stash", "-q");
  const ran = join(scratchDir("rewind-ran-"), "ran");
  const spy = join(scratchDir("rewind-spy-"), "spy");
  writeFileSync(spy, `#!/bin/sh\ntouch '${ran}'\n`);
  chmodSync(spy, 0o755);
  for (const key of [
    ...["filter.spy.clean", "filter.spy.smudge", "diff.spy.textconv"],
    ...["diff.external", "core.fsmonitor", "core.pager", "gpg.program"],
  ])
    git(inner, "config", key, spy);
  git(inner, "config", "log.showSignature", "true");
  put(inner, { ".git/hooks/post-index-change": `#!/bin/sh\ntouch '${ran}'\n` });
  chmodSync(join(inner, ".git/hooks/post-index-change"), 0o755);
  const a = await store.take();
  expect(Object.keys(a.inner ?? {})).toEqual(["sub"]);
  const paths = (await store.stashed(a.inner)).map(({ path }) => path);
  expect(paths).toContain("sub/a.txt");
  expect(existsSync(ran)).toBe(false);
});

test("a repo's config can't have a command run as the remote of missing objects", async () => {
  const repo = gitRepo("rewind-repo-");
  const ran = join(scratchDir("rewind-ran-"), "ran");
  put(repo, { ".gitignore": "x\n" });
  git(repo, "add", ".gitignore");
  const blob = git(repo, "rev-parse", ":.gitignore").trim();
  git(repo, "update-index", "--skip-worktree", ".gitignore");
  rmSync(join(repo, ".gitignore"));
  rmSync(join(repo, ".git/objects", blob.slice(0, 2), blob.slice(2)));
  const spy = join(scratchDir("rewind-spy-"), "spy");
  writeFileSync(spy, `#!/bin/sh\ntouch '${ran}'\n`);
  chmodSync(spy, 0o755);
  for (const [key, value] of [
    ["core.repositoryFormatVersion", "1"],
    ["extensions.partialClone", "origin"],
    ["remote.origin.promisor", "true"],
    ["remote.origin.url", `ext::${spy}`],
    ["protocol.ext.allow", "always"],
  ])
    git(repo, "config", key ?? "", value ?? "");
  const store = await openSnapshots(scratchDir("rewind-agent-"), repo).catch(
    () => undefined,
  );
  await store?.take();
  expect(existsSync(ran)).toBe(false);
  // The same repo does run it for a git that may use any remote
  try {
    git(repo, "ls-files", "--cached", "--ignored", "--exclude-standard");
  } catch {}
  expect(existsSync(ran)).toBe(true);
});

test("only text that is not huge is read back, and a binary file as empty", async () => {
  const repo = gitRepo("rewind-repo-");
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  put(repo, { text: "héé\n\n", binary: "a\0b", big: "x".repeat(5_000_000) });
  const changes = await changesBetween(store, a, await store.take());
  const oids = changes.flatMap(({ after }) =>
    after && after !== "unseen" ? [after.oid] : [],
  );
  expect(oids).toHaveLength(3);
  const texts = await store.texts([...oids, "1".repeat(40)]);
  expect([...texts.values()].sort()).toEqual(["", "héé\n\n"]);
});

test("a sparse clone that never fetched some folders opens without asking a remote", async () => {
  const origin = gitRepo("rewind-origin-");
  put(origin, { "a/x": "1", "b/.gitignore": "*.gen\n", "b/y": "1" });
  git(origin, "add", ".");
  git(origin, "commit", "-qm", "x");
  git(origin, "config", "uploadpack.allowFilter", "true");
  const clone = join(scratchDir("rewind-clone-"), "c");
  git(
    origin,
    ...["clone", "-q", "--filter=blob:none", "--sparse"],
    ...[`file://${origin}`, clone],
  );
  git(clone, "sparse-checkout", "set", "a");
  const store = await opened(scratchDir("rewind-agent-"), clone);
  const a = await store.take();
  put(clone, { "a/x": "2" });
  expect(await diff(store, a, await store.take())).toEqual(["~a/x"]);
});

test("a repo opens while a tracked folder is replaced by a link", async () => {
  const repo = gitRepo("rewind-repo-");
  put(repo, { ".gitignore": "*.gen\n", "d/x": "1", "kept.gen": "1" });
  git(repo, "add", "-f", ".");
  git(repo, "commit", "-qm", "x");
  renameSync(join(repo, "d"), join(repo, "e"));
  symlinkSync("e", join(repo, "d"));
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  put(repo, { "e/x": "2", "kept.gen": "2" });
  expect(await diff(store, a, await store.take())).toEqual([
    "~e/x",
    "~kept.gen",
  ]);
});

test("a repo without a commit inside this one does not stop the saving", async () => {
  const repo = gitRepo("rewind-repo-");
  put(repo, { "nested/x.txt": "1" });
  git(repo, "init", "-q", "nested");
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  expect(a.partial).toBeUndefined();
  put(repo, { "y.txt": "1", "nested/x.txt": "2" });
  expect(await diff(store, a, await store.take())).toEqual(["+y.txt"]);
  expect(await store.hides(a, "nested/x.txt")).toBe(true);
});

test("a snapshot the store lost is an error, not one without changes", async () => {
  const repo = gitRepo("rewind-repo-");
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  const gone = { ...a, tree: "1".repeat(40) };
  await expect(store.changes([[a, gone]])).rejects.toThrow();
});

test("a name with a newline and what looks like git's own output is one file", async () => {
  const repo = gitRepo("rewind-repo-");
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  const name = `x\n${"a".repeat(40)} ${"b".repeat(40)}\ny`;
  put(repo, { [name]: "1" });
  const b = await store.take();
  expect(await diff(store, a, b)).toEqual([`+${name}`]);
  expect(await store.lines([[a, b]])).toEqual([
    [{ path: name, added: 1, removed: 0 }],
  ]);
});

test("ending a session during the first look stops git and leaves nothing half made", async () => {
  const repo = gitRepo("rewind-repo-");
  const agentDir = scratchDir("rewind-agent-");
  const { started } = hangingGit();
  const ending = new AbortController();
  const opening = openSnapshots(agentDir, repo, undefined, ending.signal);
  const outcome = expect(opening).rejects.toThrow();
  const pid = await started();
  ending.abort();
  await outcome;
  await vi.waitFor(() => expect(isRunning(pid)).toBe(false));
  const [store = ""] = readdirSync(join(agentDir, "skyr", "rewind"));
  const left = readdirSync(join(agentDir, "skyr", "rewind", store));
  expect(left.filter((name) => /index|exclude|slow/.test(name))).toEqual([]);
});

test("closing stops the git at work and leaves one index for the next session", async () => {
  const repo = gitRepo("rewind-repo-");
  const agentDir = scratchDir("rewind-agent-");
  const store = await opened(agentDir, repo);
  const { started } = hangingGit();
  const taking = expect(store.take()).rejects.toThrow();
  const pid = await started();
  await store.close();
  await taking;
  await vi.waitFor(() => expect(isRunning(pid)).toBe(false));
  const left = readdirSync(join(agentDir, "skyr", "rewind", store.id));
  expect(left.filter((name) => /index|exclude/.test(name))).toEqual([
    "seed.index",
  ]);
});

test("a repo whose first look took too long is left alone for a day, and says so", async () => {
  const repo = gitRepo("rewind-repo-");
  const agentDir = scratchDir("rewind-agent-");
  hangingGit();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const quick = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation(() => timeout(200));
  onTestFinished(() => quick.mockRestore());
  const tooBig = (known: boolean) =>
    expect(openSnapshots(agentDir, repo)).rejects.toMatchObject({
      message: expect.stringContaining("over a minute"),
      known,
    });
  await tooBig(false);
  await tooBig(true);
  quick.mockRestore();
  vi.unstubAllEnvs();
  const base = join(agentDir, "skyr", "rewind");
  const [store = ""] = readdirSync(base);
  const yesterday = new Date(Date.now() - DAY - 1000);
  utimesSync(join(base, store, "slow"), yesterday, yesterday);
  await opened(agentDir, repo);
});

test("what a stopped git left in the store is removed once it is an hour old", async () => {
  const repo = gitRepo("rewind-repo-");
  const agentDir = scratchDir("rewind-agent-");
  const { id } = await opened(agentDir, repo);
  const objects = join(agentDir, "skyr", "rewind", id, "objects");
  put(objects, { "pack/tmp_pack_old": "1", "pack/tmp_pack_new": "1" });
  const before = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(join(objects, "pack/tmp_pack_old"), before, before);
  await opened(agentDir, repo);
  expect(readdirSync(join(objects, "pack"))).toEqual(["tmp_pack_new"]);
});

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
  // An older stash going away leaves the newest one, which is all `refs/stash` names
  put(repo, { "seed.txt": "3" });
  git(repo, "stash", "push", "-q");
  heads.push((await store.take()).head);
  git(repo, "stash", "drop", "-q", "stash@{1}");
  heads.push((await store.take()).head);
  expect(heads[1]).toBe(heads[0]);
  expect(new Set(heads).size).toBe(5);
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

/** The patch's lines from the first hunk on. */
const hunks = (patch: string) => patch.slice(patch.indexOf("@@"));

test("a patch is git's own diff of one file, with 3 lines around each change", async () => {
  const repo = gitRepo("rewind-repo-");
  put(repo, { f: "1\n2\n3\n4\n5\n6\n7\n8\n9\n", other: "1" });
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  put(repo, { f: "1\n2\n3\n4\nfive\n6\n7\n8\n9\n", other: "2" });
  const b = await store.take();
  const patch = await store.patch(a, b, "f");
  expect(hunks(patch)).toBe(
    "@@ -2,7 +2,7 @@\n 2\n 3\n 4\n-5\n+five\n 6\n 7\n 8\n",
  );
  expect(patch).not.toContain("other");
  expect(await store.patch(a, a, "f")).toBe("");
  expect(await store.patch(b, b, "f")).toBe("");
});

const ODD_NAMES = [
  "with space.txt",
  "*",
  "a?[b].txt",
  ":(glob)x",
  "-n",
  "ü 漢.txt",
];

test("a path is taken literally, and a file without a last newline is shown whole", async () => {
  const repo = gitRepo("rewind-repo-");
  put(repo, Object.fromEntries(ODD_NAMES.map((name) => [name, "old"])));
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  put(repo, Object.fromEntries(ODD_NAMES.map((name) => [name, `new ${name}`])));
  const b = await store.take();
  for (const name of ODD_NAMES) {
    const patch = await store.patch(a, b, name);
    expect(patch.match(/^diff --git /gm)).toHaveLength(1);
    expect(patch).toContain(`+new ${name}\n\\ No newline at end of file`);
  }
});

test("no git setting or attribute of yours changes a patch or has a command run for it", async () => {
  const repo = gitRepo("rewind-repo-");
  const ran = join(scratchDir("rewind-ran-"), "ran");
  const spy = `touch '${ran}'; cat`;
  put(repo, { "f.txt": "1\n", ".gitattributes": "*.txt diff=spy\n" });
  const settings = [
    ["diff.external", spy],
    ["diff.spy.textconv", spy],
    ["diff.spy.command", spy],
    ["color.ui", "always"],
    ["color.diff", "always"],
    ["diff.noprefix", "true"],
    ["diff.renames", "copies"],
    ["diff.context", "0"],
  ];
  for (const [key = "", value = ""] of settings) {
    git(repo, "config", key, value);
    git(repo, "config", "--global", key, value);
  }
  onTestFinished(() => {
    for (const [key = ""] of settings)
      git(repo, "config", "--global", "--unset", key);
  });
  vi.stubEnv("GIT_EXTERNAL_DIFF", spy);
  onTestFinished(() => void vi.unstubAllEnvs());
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  put(repo, { "f.txt": "2\n" });
  const patch = await store.patch(a, await store.take(), "f.txt");
  expect(patch).toContain("--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-1\n+2\n");
  expect(patch).not.toContain("\x1b");
  expect(existsSync(ran)).toBe(false);
});

test("a file that a folder replaced, or that became a link, gives only its own diff", async () => {
  const repo = gitRepo("rewind-repo-");
  put(repo, { turned: "file\n", linked: "file\n" });
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  rmSync(join(repo, "turned"));
  put(repo, { "turned/inside": "inside\n" });
  rmSync(join(repo, "linked"));
  symlinkSync("seed.txt", join(repo, "linked"));
  const b = await store.take();
  const turned = await store.patch(a, b, "turned");
  expect(turned).toContain("-file");
  expect(turned).not.toContain("inside");
  const back = await store.patch(b, a, "turned");
  expect(back).toContain("+file");
  expect(back).not.toContain("inside");
  const linked = await store.patch(a, b, "linked");
  expect(linked).toContain("-file");
  expect(linked).toContain("+seed.txt");
});

test("a text file your attributes call binary still has its lines, also in a store from before", async () => {
  const repo = gitRepo("rewind-repo-");
  put(repo, { "x.lock": "1\n", ".gitattributes": "*.lock -diff\n" });
  const agent = scratchDir("rewind-agent-");
  const before = await opened(agent, repo);
  const attributes = join(
    agent,
    ...["skyr", "rewind", before.id, "info", "attributes"],
  );
  writeFileSync(attributes, "* -text\n");
  const store = await opened(agent, repo, before.id);
  const a = await store.take();
  put(repo, { "x.lock": "2\n" });
  const b = await store.take();
  expect(hunks(await store.patch(a, b, "x.lock"))).toBe(
    "@@ -1 +1 @@\n-1\n+2\n",
  );
  expect(await store.lines([[a, b]])).toEqual([
    [{ path: "x.lock", added: 1, removed: 1 }],
  ]);
});

test("a file's own text can't end its patch", async () => {
  const repo = gitRepo("rewind-repo-");
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  put(repo, { f: "1\rdiff --git a/x b/x\n2\n" });
  const patch = await store.patch(a, await store.take(), "f");
  expect(patch).toContain("+2\n");
});

test("a peek sees the files as they are, and no later snapshot is any different for it", async () => {
  const played = async (peeking: boolean) => {
    const repo = gitRepo("rewind-repo-");
    put(repo, { ".gitignore": "dist/\n", "dist/b.js": "1", "x.txt": "1" });
    git(repo, "add", "-f", ".");
    git(repo, "commit", "-qm", "dist");
    commitAll(join(repo, "app"), { "app.txt": "1" });
    const store = await opened(scratchDir("rewind-agent-"), repo);
    const a = await store.take();
    rmSync(join(repo, "dist/b.js"));
    renameSync(join(repo, "app/.git"), join(repo, "app/git"));
    commitAll(join(repo, "tool"), { "tool.txt": "1" });
    put(repo, { "x.txt": "2" });
    if (peeking) {
      const b = await store.peek();
      expect(await diff(store, a, b)).toEqual(
        expect.arrayContaining(["~x.txt"]),
      );
      expect(await store.hides(b, "tool/tool.txt")).toBe(true);
    }
    renameSync(join(repo, "app/git"), join(repo, "app/.git"));
    rmSync(join(repo, "tool/.git"), { recursive: true });
    put(repo, { "dist/b.js": "2", "app/new.txt": "1" });
    const c = await store.take();
    return { tree: c.tree, hidden: c.hidden, found: await diff(store, a, c) };
  };
  const plain = await played(false);
  expect(plain.found).toEqual(["+tool/tool.txt", "~dist/b.js", "~x.txt"]);
  expect(await played(true)).toEqual(plain);
});

test("an exclude file that does not end its last line still hides what it names", async () => {
  const repo = gitRepo("rewind-repo-");
  writeFileSync(join(repo, ".git/info/exclude"), "secret.env");
  put(repo, { "secret.env": "1" });
  commitAll(join(repo, "app"), { "app.txt": "1" });
  const store = await opened(scratchDir("rewind-agent-"), repo);
  await store.take();
  const b = await store.take();
  expect(await store.hides(b, "secret.env")).toBe(true);
  expect(await store.hides(b, "app/app.txt")).toBe(true);
});

test("a diff over 4 MiB is refused", async () => {
  const repo = gitRepo("rewind-repo-");
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.take();
  put(repo, { "big.log": "0123456789\n".repeat(500_000) });
  const b = await store.take();
  await expect(store.patch(a, b, "big.log")).rejects.toThrow("it is over 4 MB");
});

test("a peek at a repo without any file works before the first snapshot", async () => {
  const repo = scratchDir("rewind-repo-");
  git(repo, "init", "-q");
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const a = await store.peek();
  put(repo, { "x.txt": "1" });
  expect(await diff(store, a, await store.peek())).toEqual(["+x.txt"]);
  expect(await diff(store, a, await store.take())).toEqual(["+x.txt"]);
});
