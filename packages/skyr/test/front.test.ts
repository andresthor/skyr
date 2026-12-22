// What the user does to the run in front: which messages, keys and stops count, and when.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createFront } from "../src/front.js";

type Handler = (event: unknown, ctx: unknown) => void;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** A front on a fake Pi in a run, with Pi's queue as a list the test edits. */
function rig() {
  const handlers = new Map<string, Handler>();
  const bus = new Map<string, (data: unknown) => void>();
  const queue: string[] = [];
  const notices: string[] = [];
  const branch: object[] = [];
  const ctx = {
    hasPendingMessages: () => queue.length > 0,
    ui: { notify: (text: string) => notices.push(text) },
    sessionManager: {
      getBranch: () => branch.map((message) => ({ type: "message", message })),
    },
  };
  let press = () => {};
  const front = createFront({
    on: (event: string, fn: Handler) => handlers.set(event, fn),
    events: {
      on: (channel: string, fn: (data: unknown) => void) =>
        bus.set(channel, fn),
    },
    registerShortcut: (_key: string, o: { handler(ctx: unknown): void }) => {
      press = () => o.handler(ctx);
    },
  } as never);
  const emit = (event: string, payload: object = {}) =>
    handlers.get(event)?.(payload, ctx);
  emit("session_start");
  emit("agent_start");
  return {
    front,
    emit,
    notices,
    /** The messages of the session, as a reload finds them. */
    branch,
    press: () => press(),
    /** Pi's order: the input handlers, then the queue. */
    write(
      text: string,
      o: { behavior?: string | undefined; source?: string } = {},
    ) {
      const { source = "interactive" } = o;
      const behavior = "behavior" in o ? o.behavior : "steer";
      emit("input", { text, source, streamingBehavior: behavior });
      if (behavior !== undefined) queue.push(text);
    },
    fromVaka: (text: string) => bus.get("vaka:user-message")?.({ text }),
    /** Pi hands the model the oldest message. */
    deliver() {
      queue.shift();
      emit("message_start", { message: { role: "user" } });
    },
    takeBack: () => void queue.splice(0),
  };
}

const soon = () => vi.advanceTimersByTime(100);

test("a message typed behind a held call moves it, and a call let go is left alone", () => {
  const { front, write } = rig();
  const [held, over] = [vi.fn(), vi.fn()];
  front.hold(held);
  front.hold(over)();
  write("which file?");
  expect(held).not.toHaveBeenCalled();
  soon();
  expect(held.mock.calls).toEqual([["typed"]]);
  expect(over).not.toHaveBeenCalled();
});

test.each([
  ["a follow-up", { behavior: "followUp" }],
  ["a prompt to an idle session", { behavior: undefined }],
  ["another extension's message", { source: "extension" }],
])("%s moves nothing", (_what, o) => {
  const { front, write } = rig();
  const move = vi.fn();
  front.hold(move);
  write("later", o);
  vi.advanceTimersByTime(10_000);
  expect(move).not.toHaveBeenCalled();
});

test("a message vaka marked as its user's counts as typed", () => {
  const { front, write, fromVaka } = rig();
  const move = vi.fn();
  front.hold(move);
  fromVaka("from the page");
  write("from the page", { source: "extension" });
  soon();
  expect(move).toHaveBeenCalledWith("typed");
});

test("a message another extension kept for itself never reaches Pi's queue and moves nothing", () => {
  const { front, write, takeBack } = rig();
  const move = vi.fn();
  front.hold(move);
  write("handled");
  takeBack();
  vi.advanceTimersByTime(10_000);
  expect(move).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test("a call too young to move does once it is old enough, unless the message was taken back", () => {
  const { front, write, takeBack } = rig();
  const move = vi.fn();
  const release = front.hold(move, 3_000);
  write("one");
  vi.advanceTimersByTime(2_900);
  expect(move).not.toHaveBeenCalled();
  vi.advanceTimersByTime(200);
  expect(move).toHaveBeenCalledTimes(1);
  release();

  front.hold(move, 3_000);
  takeBack();
  vi.advanceTimersByTime(10_000);
  expect(move).toHaveBeenCalledTimes(1);
});

test("a move that did not take is asked for again while the message waits", () => {
  const { front, write } = rig();
  const move = vi.fn();
  const release = front.hold(move);
  write("one");
  soon();
  vi.advanceTimersByTime(3_000);
  expect(move).toHaveBeenCalledTimes(2);
  release();
  vi.advanceTimersByTime(10_000);
  expect(move).toHaveBeenCalledTimes(2);
});

test("a call that starts while a message waits moves, and one that starts after its delivery does not", () => {
  const { front, write, deliver } = rig();
  write("one");
  write("two");
  soon();
  deliver();
  const behind = vi.fn();
  front.hold(behind);
  expect(behind).toHaveBeenCalledWith("typed");
  deliver();
  // A follow-up still queued is not a typed message
  write("later", { behavior: "followUp" });
  const next = vi.fn();
  front.hold(next);
  vi.advanceTimersByTime(10_000);
  expect(next).not.toHaveBeenCalled();
});

test("a message taken back does not make a follow-up sent after it count as typed", () => {
  const { front, write, takeBack } = rig();
  write("one");
  soon();
  takeBack();
  write("one", { behavior: "followUp" });
  const move = vi.fn();
  front.hold(move);
  vi.advanceTimersByTime(10_000);
  expect(move).not.toHaveBeenCalled();
});

test("a message delivered before it was seen queued does not make a waiting follow-up count as typed", () => {
  const { front, write, deliver } = rig();
  write("one");
  deliver();
  write("later", { behavior: "followUp" });
  const move = vi.fn();
  front.hold(move);
  vi.advanceTimersByTime(10_000);
  expect(move).not.toHaveBeenCalled();
});

test("another extension's message ahead of the user's does not use up the user's", () => {
  const { front, write, deliver } = rig();
  write("from an extension", { source: "extension" });
  write("from the user");
  soon();
  deliver();
  const move = vi.fn();
  front.hold(move);
  expect(move).toHaveBeenCalledWith("typed");
});

test("the shortcut moves every held call at once, whatever its age, and says so when there is none", () => {
  const { front, press, notices } = rig();
  const moves = [vi.fn(), vi.fn()];
  const releases = moves.map((move) => front.hold(move, 3_000));
  press();
  for (const move of moves) expect(move.mock.calls).toEqual([["key"]]);
  expect(notices).toEqual([]);
  for (const release of releases) release();
  press();
  expect(notices).toEqual([
    "Nothing in front can move to the background; a git commit, push, pull, merge or rebase stays.",
  ]);
});

test("a run the user stopped counts as stopped until the next one starts", () => {
  const { front, emit } = rig();
  expect(front.stopped()).toBe(false);
  emit("agent_settled", { aborted: true });
  expect(front.stopped()).toBe(true);
  emit("agent_start");
  expect(front.stopped()).toBe(false);
  emit("agent_settled", { aborted: false });
  expect(front.stopped()).toBe(false);
});

test("a reload reads the stop back from the session, past a `!command` run since, and no other start does", () => {
  const { front, emit, branch } = rig();
  branch.push(
    { role: "user" },
    { role: "assistant", stopReason: "aborted" },
    { role: "bashExecution" },
  );
  emit("session_start", { reason: "reload" });
  expect(front.stopped()).toBe(true);
  emit("session_start", { reason: "resume" });
  expect(front.stopped()).toBe(false);
  branch.push({ role: "user" }, { role: "assistant", stopReason: "stop" });
  emit("session_start", { reason: "reload" });
  expect(front.stopped()).toBe(false);
});
