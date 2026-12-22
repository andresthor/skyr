// Reading the records back: which prompt a point belongs to, and what a stored shape must look like.
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { ENTRY, promptsOf, recordsOf } from "../src/rewind/session.js";
import { scratchDir } from "./rewind.js";

const at = (n: number) => ({ at: n, tree: `t${n}`, hidden: "h", head: "" });
const stretch = (n: number) => ({
  from: at(n),
  to: at(n + 1),
  by: ["a.txt"],
});

function session(manager = SessionManager.inMemory()) {
  const record = (data: unknown) => manager.appendCustomEntry(ENTRY, data);
  return {
    manager,
    record,
    point: (n: number, store = "s") =>
      record({ v: 1, store, type: "point", snapshot: at(n) }),
    work: (n: number, type: "work" | "restore" = "work", store = "s") =>
      record({ v: 1, store, type, stretch: stretch(n) }),
    prompt: (text: string) =>
      manager.appendMessage({ role: "user", content: text, timestamp: 1 }),
    answer: () =>
      manager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        api: "x",
        provider: "x",
        model: "x",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 1,
      }),
  };
}

/** Each prompt as its text, its snapshot's time, and the times of its own and all later work. */
const read = (manager: SessionManager, store = "s") =>
  promptsOf(manager, store).map(({ text, files }) => [
    text,
    files?.snapshot.at,
    files?.own.map(({ from }) => from.at),
    files?.since.map(({ from }) => from.at),
  ]);

test("a session read back from its file, or forked, has the same points and work", () => {
  const dir = scratchDir("rewind-sessions-");
  const s = session(SessionManager.create(dir, dir));
  s.point(1);
  s.prompt("one");
  s.answer();
  s.work(2);
  s.point(4);
  const two = s.prompt("two");
  s.answer();
  s.work(5);
  const all = [
    ["two", 4, [5], [5]],
    ["one", 1, [2], [2, 5]],
  ];
  expect(read(s.manager)).toEqual(all);
  const file = s.manager.getSessionFile() ?? "";
  expect(read(SessionManager.open(file))).toEqual(all);
  const forked = SessionManager.open(file);
  forked.createBranchedSession(two);
  expect(read(forked)).toEqual([
    ["two", 4, [], []],
    ["one", 1, [2], [2]],
  ]);
});

test("a prompt that got no point of its own does not take an earlier prompt's", () => {
  const s = session();
  const point = s.point(1);
  s.prompt("one");
  s.manager.branch(point);
  s.prompt("instead");
  expect(read(s.manager)).toEqual([
    ["instead", undefined, undefined, undefined],
  ]);
});

test("work on a branch the chat left still counts as the agent's", () => {
  const s = session();
  const point = s.point(1);
  s.prompt("one");
  s.work(2);
  s.manager.branch(point);
  s.point(4);
  s.prompt("again");
  s.work(5);
  s.manager.branch(s.manager.getEntries()[1]?.id ?? "");
  expect(read(s.manager)).toEqual([["one", 1, [], [2, 5]]]);
});

test("records of another store, or of a shape this version does not know, count for nothing", () => {
  const s = session();
  s.point(1, "other");
  s.prompt("elsewhere");
  s.record({ v: 2, store: "s", type: "point", snapshot: at(1) });
  s.prompt("newer");
  s.record({ v: 1, store: "s", type: "point", snapshot: { at: "1" } });
  s.prompt("broken");
  s.point(4);
  s.prompt("fine");
  s.work(5, "work", "other");
  s.record({ v: 1, store: "s", type: "work", stretch: { from: at(1) } });
  s.record({ v: 1, store: "s", type: "job", stretch: stretch(6) });
  s.work(8);
  expect(read(s.manager)).toEqual([
    ["fine", 4, [8], [8]],
    ["broken", undefined, undefined, undefined],
    ["newer", undefined, undefined, undefined],
    ["elsewhere", undefined, undefined, undefined],
  ]);
});

test("records are read in order, without those of another store or that can't be read", () => {
  const s = session();
  const undo = (n: number, store = "s", files: unknown = []) =>
    s.record({ v: 1, store, type: "undo", snapshot: at(n), files });
  expect(recordsOf(s.manager, "s")).toEqual([]);
  undo(1);
  s.work(1, "restore");
  undo(3);
  undo(5, "other");
  undo(6, "s", [{ path: "a", before: "x", after: null }]);
  undo(7);
  expect(
    recordsOf(s.manager, "s").map((r) => [
      r.type,
      "snapshot" in r ? r.snapshot.at : r.stretch.from.at,
    ]),
  ).toEqual([
    ["undo", 1],
    ["restore", 1],
    ["undo", 3],
    ["undo", 7],
  ]);
});
