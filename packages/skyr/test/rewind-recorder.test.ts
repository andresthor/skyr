// Who gets the blame for a change, given the order in which tools begin and end.
import {
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import type { Stretch } from "../src/rewind/plan.js";
import { createRecorder, type RewindRecord } from "../src/rewind/recorder.js";
import { restoreFiles } from "../src/rewind/restore.js";
import { offersOf } from "../src/rewind/taken.js";
import { commitAll, diff, gitRepo, opened, put, scratchDir } from "./rewind.js";

async function recording(files: Record<string, string> = {}, sub = "") {
  const repo = gitRepo("rewind-repo-");
  put(repo, files);
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const records: RewindRecord[] = [];
  const failures: unknown[] = [];
  const recorder = createRecorder(
    store,
    join(repo, sub),
    (record) => records.push(record),
    (cause) => failures.push(cause),
  );
  return {
    repo,
    store,
    recorder,
    records,
    failures,
    edit: (id: string, path: string, nested = false) =>
      recorder.begin({ id, writes: { path }, nested }),
    bash: (id: string) =>
      recorder.begin({ id, writes: "command", nested: false }),
    /** Each recorded stretch as who it is by and what changed in it. */
    async work() {
      await recorder.flush();
      const stretches = records.flatMap((r): Stretch[] =>
        r.type === "work" ? [r.stretch] : [],
      );
      return Promise.all(
        stretches.map(async ({ from, to, by }) => ({
          by,
          changed: await diff(store, from, to),
        })),
      );
    },
  };
}

test("an edit is recorded with its path, and what you save before and after it is not in it", async () => {
  const r = await recording({ mine: "1" });
  put(r.repo, { mine: "2" });
  await r.edit("a", "a.txt");
  put(r.repo, { "a.txt": "1" });
  await r.recorder.end("a", "done");
  put(r.repo, { mine: "3" });
  await r.edit("b", "b.txt");
  put(r.repo, { "b.txt": "1" });
  await r.recorder.end("b", "done");
  expect(await r.work()).toEqual([
    { by: ["a.txt"], changed: ["+a.txt"] },
    { by: ["b.txt"], changed: ["+b.txt"] },
  ]);
});

test("a file you save while a question waits beside a finished edit is not the agent's", async () => {
  const r = await recording({ "a.txt": "1" });
  await r.edit("a", "a.txt");
  put(r.repo, { "a.txt": "2" });
  await r.recorder.end("a", "done");
  put(r.repo, { "a.txt": "2 and mine" });
  await r.recorder.end("the question", "done");
  expect(await r.work()).toEqual([{ by: ["a.txt"], changed: ["~a.txt"] }]);
  const [work] = r.records;
  if (work?.type !== "work") throw new Error("no work recorded");
  expect(await diff(r.store, work.stretch.to, await r.store.take())).toEqual([
    "~a.txt",
  ]);
});

test("a refused call claims nothing you saved while it waited for a yes", async () => {
  const r = await recording({ "a.txt": "1" });
  await r.edit("a", "a.txt");
  put(r.repo, { "a.txt": "mine" });
  await r.recorder.end("a", "refused");
  await r.bash("run");
  put(r.repo, { "a.txt": "mine again", "new.md": "mine" });
  await r.recorder.end("run", "refused");
  expect(await r.work()).toEqual([]);
});

test("what you save between two commands of one message, while the second waits, is yours", async () => {
  const r = await recording({ mine: "1" });
  await r.bash("first");
  put(r.repo, { mine: "2" });
  await r.bash("second");
  put(r.repo, { made: "1" });
  await r.recorder.end("first", "done");
  await r.recorder.end("second", "done");
  expect(await r.work()).toEqual([{ by: "command", changed: ["+made"] }]);
});

test("a command that waits beside a refused one claims nothing before it runs", async () => {
  const r = await recording({ mine: "1" });
  await r.bash("first");
  await r.edit("no", "a.txt");
  put(r.repo, { mine: "2" });
  await r.recorder.end("no", "refused");
  put(r.repo, { made: "1" });
  await r.recorder.end("first", "done");
  expect(await r.work()).toEqual([{ by: "command", changed: ["+made"] }]);
});

test("an edit that failed after writing is recorded as unclear", async () => {
  const r = await recording({ "a.txt": "1" });
  await r.edit("a", "a.txt");
  put(r.repo, { "a.txt": "2" });
  await r.recorder.end("a", "failed");
  await r.recorder.flush();
  expect(r.records).toMatchObject([
    { type: "work", stretch: { by: [], unclear: ["a.txt"] } },
  ]);
});

test("what you save while a later call of the same message waits for a yes is yours", async () => {
  const r = await recording({ "a.txt": "1" });
  await r.edit("a", "a.txt");
  put(r.repo, { "a.txt": "mine" });
  await r.edit("b", "b.txt");
  put(r.repo, { "a.txt": "mine, then the agent's", "b.txt": "1" });
  await r.recorder.end("a", "done");
  await r.recorder.end("b", "done");
  expect(await r.work()).toEqual([
    { by: ["a.txt", "b.txt"], changed: ["+b.txt", "~a.txt"] },
  ]);
});

test("edits another tool runs side by side are all the agent's, whichever ends first", async () => {
  const r = await recording();
  await r.edit("a", "a.txt", true);
  put(r.repo, { "a.txt": "1" });
  await r.edit("b", "b.txt", true);
  put(r.repo, { "b.txt": "1" });
  await r.recorder.end("b", "done");
  await r.recorder.end("a", "done");
  expect(await r.work()).toEqual([
    { by: ["b.txt", "a.txt"], changed: ["+a.txt", "+b.txt"] },
  ]);
});

test("everything that changes while a command runs is the command's, also around an edit beside it", async () => {
  const r = await recording();
  await r.bash("run");
  await r.edit("a", "a.txt");
  put(r.repo, { made: "1", "a.txt": "1" });
  await r.recorder.end("a", "done");
  put(r.repo, { later: "1" });
  await r.recorder.end("run", "failed");
  put(r.repo, { mine: "1" });
  await r.edit("b", "b.txt");
  await r.recorder.end("b", "refused");
  expect(await r.work()).toEqual([
    { by: "command", changed: ["+a.txt", "+made"] },
    { by: "command", changed: ["+later"] },
  ]);
});

test("a path is recorded as git names it, whichever way the tool was given it", async () => {
  const r = await recording({ "AGENTS.md": "1", "sub/x": "1" }, "sub");
  symlinkSync("AGENTS.md", join(r.repo, "CLAUDE.md"));
  const outside = scratchDir("rewind-outside-");
  put(outside, { x: "1" });
  const given = ["x", "@x", join(r.repo, "sub/x"), "../CLAUDE.md"];
  for (const [i, path] of [...given, join(outside, "x")].entries()) {
    await r.edit(String(i), path);
    put(r.repo, { "sub/x": `${i}`, "AGENTS.md": `${i}` });
    await r.recorder.end(String(i), "done");
  }
  expect((await r.work()).map(({ by }) => by)).toEqual([
    ["sub/x"],
    ["sub/x"],
    ["sub/x"],
    ["AGENTS.md"],
  ]);
});

test("a prompt's point holds the files as it finds them, after the work before it", async () => {
  const r = await recording();
  await r.recorder.point();
  await r.bash("run");
  put(r.repo, { made: "1" });
  await r.recorder.end("run", "done");
  put(r.repo, { mine: "1" });
  await r.recorder.point();
  expect(r.records.map(({ type }) => type)).toEqual(["point", "work", "point"]);
  const last = r.records.at(-1);
  if (last?.type !== "point") throw new Error("no point");
  expect(await diff(r.store, last.snapshot, await r.store.take())).toEqual([]);
});

test("a store that stops working is reported once, and no call ever throws", async () => {
  const r = await recording();
  await r.bash("run");
  r.store.take = () => Promise.reject(new Error("disk full"));
  await r.recorder.end("run", "done");
  await r.edit("a", "a.txt");
  await r.recorder.end("a", "done");
  await r.recorder.point();
  expect(r.failures).toEqual([new Error("disk full")]);
  expect(await r.work()).toEqual([]);
});

test("a command that moved in an older file, or got rid of an ignored one, can't vouch for what it left", async () => {
  const r = await recording({ ".gitignore": "*.log\n", "x.log": "1", a: "1" });
  const outside = join(scratchDir("rewind-outside-"), "old.txt");
  writeFileSync(outside, "mine");
  const before = new Date(Date.now() - 60_000);
  utimesSync(outside, before, before);
  await r.bash("move");
  renameSync(outside, join(r.repo, "moved.txt"));
  renameSync(join(r.repo, "a"), join(r.repo, "b"));
  put(r.repo, { made: "1" });
  await r.recorder.end("move", "done");
  await r.bash("clean");
  rmSync(join(r.repo, "x.log"));
  put(r.repo, { made: "2" });
  await r.recorder.end("clean", "done");
  await r.recorder.flush();
  expect(
    r.records.map((x) => (x.type === "work" ? x.stretch.unclear : [])),
  ).toEqual([["moved.txt"], ["made"]]);
});

/** A change of `a` from "2" to "1" as a rewind would make it, noting that it ran. */
async function rewinding(r: Awaited<ReturnType<typeof recording>>) {
  const [changes = []] = await (async () => {
    const now = await r.store.take();
    put(r.repo, { a: "1" });
    const back = await r.store.take();
    put(r.repo, { a: "2" });
    return r.store.changes([[back, now]]);
  })();
  const files = changes.flatMap(({ path, before, after }) =>
    before === "unseen" || after === "unseen" ? [] : [{ path, before, after }],
  );
  expect(files).toHaveLength(1);
  let ran = false;
  return {
    files,
    ran: () => ran,
    restore: async () => {
      ran = true;
      put(r.repo, { a: "1" });
      return { restored: ["a"] };
    },
  };
}

test("what a rewind is about to change is saved and recorded before it changes anything", async () => {
  const r = await recording({ a: "2" });
  const { files, restore } = await rewinding(r);
  const seen: unknown[] = [];
  await r.recorder.during(files, () => {
    seen.push(...r.records);
    return restore();
  });
  expect(seen).toMatchObject([{ type: "undo", files }]);
  expect(await r.store.missing(files.map((f) => f.after?.oid ?? ""))).toEqual(
    [],
  );
  expect(r.records.map(({ type }) => type)).toEqual(["undo", "restore"]);
});

test.each([
  ["no snapshot can be taken", "take", () => Promise.reject(new Error("full"))],
  ["a file's content is not in the store", "missing", async () => ["1"]],
] as const)("when %s, there is no rewind", async (_name, method, fails) => {
  const r = await recording({ a: "2" });
  const { files, restore, ran } = await rewinding(r);
  Object.assign(r.store, { [method]: fails });
  await expect(r.recorder.during(files, restore)).rejects.toThrow();
  expect(ran()).toBe(false);
  expect(r.records).toEqual([]);
});

test("when the record can't be written, there is no rewind", async () => {
  const r = await recording({ a: "2" });
  const { files, restore, ran } = await rewinding(r);
  r.records.push = () => {
    throw new Error("session gone");
  };
  await expect(r.recorder.during(files, restore)).rejects.toThrow("gone");
  expect(ran()).toBe(false);
});

test("a rewind that dies halfway can be undone from what was recorded", async () => {
  const r = await recording({ a: "2" });
  const { files } = await rewinding(r);
  await expect(
    r.recorder.during(files, async () => {
      put(r.repo, { a: "1" });
      throw new Error("died");
    }),
  ).rejects.toThrow("died");
  const [record] = r.records;
  if (record?.type !== "undo") throw new Error("no record");
  const [offer] = await offersOf(r.store, [record], await r.store.take());
  await restoreFiles(r.store, offer?.plan.back ?? [], r.repo);
  expect(readFileSync(join(r.repo, "a"), "utf8")).toBe("2");
});

test("a rewind after a failed snapshot is saved once snapshots work again", async () => {
  const r = await recording({ a: "2" });
  const { files, restore } = await rewinding(r);
  const { take } = r.store;
  r.store.take = () => Promise.reject(new Error("too slow"));
  await r.recorder.point();
  r.store.take = take;
  await r.recorder.during(files, restore);
  expect(r.failures).toEqual([new Error("too slow")]);
  expect(r.records.map(({ type }) => type)).toEqual(["undo", "restore"]);
});

test("when the stash can't be read, what a command left may be from it", async () => {
  const r = await recording();
  r.store.stashed = () => Promise.reject(new Error("too big"));
  await r.bash("run");
  put(r.repo, { made: "1" });
  await r.recorder.end("run", "done");
  await r.recorder.flush();
  expect(r.failures).toEqual([]);
  expect(r.records).toMatchObject([{ stretch: { unclear: ["made"] } }]);
});

/** One session of calls and your saves; with `looking`, with a look after every step. */
async function played(looking: boolean) {
  const r = await recording({ a: "1", mine: "1" });
  const steps = [
    () => r.recorder.point(),
    () => r.bash("run"),
    async () => put(r.repo, { made: "1" }),
    () => r.recorder.end("run", "done"),
    () => r.bash("clone"),
    async () => commitAll(join(r.repo, "app"), { "app.txt": "1" }),
    async () => rmSync(join(r.repo, "app/.git"), { recursive: true }),
    () => r.recorder.end("clone", "done"),
    async () => put(r.repo, { mine: "2", "app/app.txt": "2" }),
    () => r.edit("e", "a"),
    async () => put(r.repo, { a: "2" }),
    () => r.recorder.end("e", "done"),
    () => r.edit("f", "a"),
    async () => put(r.repo, { a: "3" }),
    () => r.recorder.end("f", "failed"),
    () => r.edit("g", "a"),
    async () => put(r.repo, { a: "mine" }),
    () => r.recorder.end("g", "refused"),
    () => r.edit("h", "made"),
    () => r.edit("i", "a", true),
    async () => put(r.repo, { made: "2", a: "4" }),
    () => r.recorder.end("h", "done"),
    () => r.recorder.end("i", "done"),
    () => r.recorder.point(),
  ];
  for (const step of steps) {
    await step();
    if (looking) await r.recorder.look();
  }
  await r.recorder.flush();
  // Only the times, and with them the commit in `head`, differ between two repos
  return JSON.parse(
    JSON.stringify(r.records, (key, value) =>
      key === "at" || key === "head" ? undefined : value,
    ),
  );
}

test("looking changes nothing of what is recorded, whatever is under way", async () => {
  expect(await played(true)).toEqual(await played(false));
});

/** The work a look reports, as `work` does for what was recorded. */
async function looked(r: Awaited<ReturnType<typeof recording>>) {
  const { now, stretches } = await r.recorder.look();
  return {
    now,
    work: await Promise.all(
      stretches.map(async ({ from, to, by }) => ({
        by,
        changed: await diff(r.store, from, to),
      })),
    ),
  };
}

test("a look counts what an open command has changed as the agent's, up to now", async () => {
  const r = await recording({ a: "1" });
  await r.recorder.point();
  await r.bash("run");
  put(r.repo, { a: "2" });
  const { now, work } = await looked(r);
  expect(work).toEqual([{ by: "command", changed: ["~a"] }]);
  expect(await diff(r.store, now, await r.store.take())).toEqual([]);
});

test("a look counts the paths of open edits, and of those done beside them", async () => {
  const r = await recording({ a: "1", b: "1", mine: "1" });
  await r.edit("a", "a");
  await r.edit("b", "b", true);
  put(r.repo, { a: "2", mine: "2" });
  await r.recorder.end("a", "done");
  put(r.repo, { b: "2" });
  expect((await looked(r)).work).toEqual([
    { by: ["a", "b"], changed: ["~a", "~b", "~mine"] },
  ]);
});

test("between calls a look adds nothing to the work already done", async () => {
  const r = await recording({ a: "1" });
  await r.edit("a", "a");
  put(r.repo, { a: "2" });
  await r.recorder.end("a", "done");
  put(r.repo, { a: "mine" });
  expect((await looked(r)).work).toEqual([{ by: ["a"], changed: ["~a"] }]);
  await r.recorder.flush();
  expect((await looked(r)).work).toEqual([]);
});

test("work handed over after a look is not yet among the records when the look answers", async () => {
  const r = await recording({ a: "1" });
  await r.edit("a", "a");
  put(r.repo, { a: "2" });
  await r.recorder.end("a", "done");
  const look = r.recorder.look();
  const flushed = r.recorder.flush();
  const { stretches } = await look;
  expect([stretches.length, r.records.length]).toEqual([1, 0]);
  await flushed;
  expect(r.records.length).toBe(1);
});

test("a look that can't take a snapshot fails alone: recording goes on", async () => {
  const r = await recording({ a: "1" });
  const { take } = r.store;
  r.store.take = () => Promise.reject(new Error("too slow"));
  await expect(r.recorder.look()).rejects.toThrow("too slow");
  r.store.take = take;
  await r.edit("a", "a");
  put(r.repo, { a: "2" });
  await r.recorder.end("a", "done");
  expect(await r.work()).toEqual([{ by: ["a"], changed: ["~a"] }]);
  expect(r.failures).toEqual([]);
});

test("after a failure a look still gives the work recorded before it", async () => {
  const r = await recording({ a: "1" });
  await r.edit("a", "a");
  put(r.repo, { a: "2" });
  await r.recorder.end("a", "done");
  const { take } = r.store;
  r.store.take = () => Promise.reject(new Error("too slow"));
  await r.bash("run");
  r.store.take = take;
  put(r.repo, { a: "3" });
  expect((await looked(r)).work).toEqual([{ by: ["a"], changed: ["~a"] }]);
});
