// Putting files back: what returns, and everything that must be left alone.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { type FileReturn, restoreFiles } from "../src/rewind/restore.js";
import type { Sight } from "../src/rewind/snapshots.js";
import { changesBetween, gitRepo, opened, put, scratchDir } from "./rewind.js";

const seen = (at: Sight) => {
  if (at === "unseen") throw new Error("a snapshot missed a file");
  return at;
};

/** A repo saved as `files`, then changed by `edit`; `back` returns to the first state. */
async function edited(
  files: Record<string, string>,
  edit: (repo: string) => void,
) {
  const repo = gitRepo("rewind-repo-");
  put(repo, files);
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const before = await store.take();
  edit(repo);
  const changes = (await changesBetween(store, before, await store.take())).map(
    (change): FileReturn => ({
      path: change.path,
      before: seen(change.before),
      after: seen(change.after),
    }),
  );
  return {
    repo,
    store,
    before,
    changes,
    back: (cwd = repo) => restoreFiles(store, changes, cwd),
    read: (path: string) => readFileSync(join(repo, path), "utf8"),
  };
}

test("changed, new and deleted files return to the snapshot exactly", async () => {
  const it = await edited(
    { "a.txt": "a\r\n", "deep/b.txt": "b", "run.sh": "#!/bin/sh\n" },
    (repo) => {
      put(repo, { "a.txt": "A", "made/new.txt": "n" });
      rmSync(join(repo, "deep"), { recursive: true });
      chmodSync(join(repo, "run.sh"), 0o755);
    },
  );
  const { restored, kept } = await it.back();
  expect(kept).toEqual([]);
  expect(restored).toHaveLength(4);
  const after = await it.store.take();
  expect(await changesBetween(it.store, it.before, after)).toEqual([]);
  expect(it.read("a.txt")).toBe("a\r\n");
  expect(existsSync(join(it.repo, "made"))).toBe(false);
});

test("a file edited after the list was made is kept and named", async () => {
  const it = await edited({ "a.txt": "1", "b.txt": "1" }, (repo) =>
    put(repo, { "a.txt": "2", "b.txt": "2", "new.txt": "2" }),
  );
  put(it.repo, { "a.txt": "mine", "new.txt": "mine" });
  const { restored, kept } = await it.back();
  expect(restored).toEqual(["b.txt"]);
  expect(kept.map((k) => k.path).sort()).toEqual(["a.txt", "new.txt"]);
  expect(it.read("a.txt")).toBe("mine");
  expect(it.read("new.txt")).toBe("mine");
});

test("nothing is written or deleted through a folder that became a link", async () => {
  const outside = scratchDir("rewind-outside-");
  put(outside, { "a.txt": "2", "new.txt": "2" });
  const it = await edited({ "d/a.txt": "1", "d/gone.txt": "1" }, (repo) => {
    put(repo, { "d/a.txt": "2", "d/new.txt": "2" });
    rmSync(join(repo, "d/gone.txt"));
  });
  rmSync(join(it.repo, "d"), { recursive: true });
  symlinkSync(outside, join(it.repo, "d"));
  const { restored, kept } = await it.back();
  expect(restored).toEqual([]);
  expect(kept).toHaveLength(3);
  expect(readdirSync(outside).sort()).toEqual(["a.txt", "new.txt"]);
  expect(readFileSync(join(outside, "a.txt"), "utf8")).toBe("2");
});

test("a link and a file, or a file and a folder, that traded places trade back", async () => {
  const it = await edited({ "x/in.txt": "1", file: "1", y: "1" }, (repo) => {
    symlinkSync("file", join(repo, "link"));
    rmSync(join(repo, "x"), { recursive: true });
    rmSync(join(repo, "y"));
    put(repo, { x: "now a file", "y/in.txt": "now a folder" });
    rmSync(join(repo, "file"));
    symlinkSync("seed.txt", join(repo, "file"));
  });
  expect((await it.back()).kept).toEqual([]);
  expect(it.read("x/in.txt")).toBe("1");
  expect(it.read("y")).toBe("1");
  expect(lstatSync(join(it.repo, "file")).isFile()).toBe(true);
  expect(() => readlinkSync(join(it.repo, "link"))).toThrow("ENOENT");
});

test("a folder with files the snapshot never saw is not removed or replaced", async () => {
  const it = await edited({ ".gitignore": "*.log\n", y: "1" }, (repo) => {
    rmSync(join(repo, "y"));
    put(repo, { "y/in.txt": "2" });
  });
  put(it.repo, { "y/my.log": "mine" });
  const { restored, kept } = await it.back();
  // Where "y" can't come back, the agent's file may be all that is left of it
  expect(restored).toEqual([]);
  expect(kept.map((k) => k.path)).toEqual(["y", "y/in.txt"]);
  expect(it.read("y/my.log")).toBe("mine");
});

test("the folder the session runs in stays, even when a restore empties it", async () => {
  const it = await edited({}, (repo) => put(repo, { "work/sub/new.txt": "1" }));
  const { restored } = await it.back(join(it.repo, "work"));
  expect(restored).toEqual(["work/sub/new.txt"]);
  expect(readdirSync(join(it.repo, "work"))).toEqual([]);
});

test("a file keeps its permissions, and only the executable bit comes from the snapshot", async () => {
  const it = await edited({ "private.txt": "1", tool: "1" }, (repo) => {
    put(repo, { "private.txt": "2", tool: "2" });
    chmodSync(join(repo, "private.txt"), 0o600);
    chmodSync(join(repo, "tool"), 0o750);
  });
  await it.back();
  expect(statSync(join(it.repo, "private.txt")).mode & 0o777).toBe(0o600);
  expect(statSync(join(it.repo, "tool")).mode & 0o777).toBe(0o640);
});

test("a file that can't be written is named with its cause, and the rest go on", async () => {
  const it = await edited({ "locked/a.txt": "1", "b.txt": "1" }, (repo) =>
    put(repo, { "locked/a.txt": "2", "b.txt": "2" }),
  );
  const locked = join(it.repo, "locked");
  chmodSync(locked, 0o500);
  onTestFinished(() => chmodSync(locked, 0o700));
  const { restored, kept } = await it.back();
  expect(restored).toEqual(["b.txt"]);
  expect(kept).toEqual([
    { path: "locked/a.txt", why: expect.stringContaining("EACCES") },
  ]);
  expect(readdirSync(locked)).toEqual(["a.txt"]);
});

test("when the store lost any content, nothing is touched", async () => {
  const it = await edited({ "a.txt": "1", "b.txt": "1" }, (repo) =>
    put(repo, { "a.txt": "2", "b.txt": "2", "new.txt": "2" }),
  );
  const [first, ...rest] = it.changes;
  const lost = {
    path: "a.txt",
    before: { mode: "100644", oid: "0".repeat(39).concat("1") },
    after: first?.after ?? null,
  };
  await expect(
    restoreFiles(it.store, [lost, ...rest], it.repo),
  ).rejects.toThrow("nothing was changed");
  expect(it.read("a.txt")).toBe("2");
  expect(it.read("b.txt")).toBe("2");
  expect(it.read("new.txt")).toBe("2");
});

test("when a file can't come back, nothing is deleted: its content may be under the new name", async () => {
  const it = await edited({ "locked/a.txt": "1", "b.txt": "1" }, (repo) => {
    renameSync(join(repo, "locked/a.txt"), join(repo, "moved.txt"));
    put(repo, { "b.txt": "2" });
  });
  const locked = join(it.repo, "locked");
  mkdirSync(locked, { recursive: true });
  chmodSync(locked, 0o500);
  onTestFinished(() => chmodSync(locked, 0o700));
  const { restored, kept } = await it.back();
  expect(restored).toEqual(["b.txt"]);
  expect(kept.map((k) => k.path)).toEqual(["locked/a.txt", "moved.txt"]);
  expect(it.read("moved.txt")).toBe("1");
});
