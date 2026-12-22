// What a session finds ended when it is opened again: one message, no turn, for shells and
// subagents together.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { expect, test } from "vitest";
import { createStartNotice } from "../src/start-notice.js";
import { leaveStopped } from "../src/subagent/handoff.js";
import { createRuns } from "../src/subagent/runs.js";
import { hold, lanes, scratchDir, taskOf, textOf } from "./session.js";
import { NO_FRONT, type ShellRuntime, shellRuntime } from "./shells-runtime.js";
import { messageHost } from "./ui.js";

const NOTHING_RUNS = /^Nothing is running in the background now: /;

/** A session with a background job and a background subagent going, both told to the model as started. */
async function working() {
  const child = hold();
  let turns = 0;
  const respond: FauxResponseFactory = (context, ...rest) => {
    if (taskOf(context) === "dig") return child.step(context, ...rest);
    turns += 1;
    return turns === 1
      ? fauxAssistantMessage([
          fauxToolCall(
            "bash",
            { command: "sleep 60", background: true },
            { id: "sh" },
          ),
          lanes("bg", [{ prompt: "dig" }], { background: true }),
        ])
      : fauxAssistantMessage("done");
  };
  const rt = await shellRuntime({ respond });
  await rt.session.prompt("go");
  await child.entered;
  return { rt, file: rt.session.sessionFile! };
}

const told = (rt: ShellRuntime) =>
  rt.session.messages.flatMap((m) =>
    m.role === "custom" && m.customType.startsWith("skyr.") ? [m] : [],
  );

test("a resumed session tells what ended with it in one message, starts no turn, and tells it once", async () => {
  const { rt, file } = await working();
  await rt.newSession();
  const before = rt.requests.length;

  await rt.resume(file);
  await rt.session.waitForIdle();

  const [message, ...more] = told(rt);
  expect(more).toEqual([]);
  expect(message?.customType).toBe("skyr.ended");
  expect(rt.requests).toHaveLength(before);
  const text = textOf(message as never);
  expect(text).toMatch(NOTHING_RUNS);
  expect(text).toContain('background job "sleep 60"');
  expect(text).toContain("stopped when the session that started it ended");
  expect(text).toContain(
    '"run dig" was stopped because the session ended before it answered',
  );

  // The model reads it with the user's next prompt
  await rt.session.prompt("what is running?");
  expect(rt.requests.at(-1)?.messages.map(textOf).join("\n")).toContain(text);

  await rt.newSession();
  await rt.resume(file);
  expect(told(rt)).toHaveLength(1);
});

test("the message draws a line for each, ended with the session, and says that skyr waits", async () => {
  const { rt, file } = await working();
  await rt.newSession();
  await rt.resume(file);
  const renderer = rt.session.extensionRunner.getMessageRenderer("skyr.ended");
  const host = messageHost(renderer!, told(rt)[0] as never, { outputPad: 0 });

  const lines = host
    .lines(100)
    .map((line) => stripTerminalSequences(line).trimEnd())
    .filter((line) => line !== "");
  expect(lines).toEqual([
    expect.stringMatching(/^■ agent & +"run dig" +ended with the session · /),
    expect.stringMatching(/^■ bash & +sleep 60 +ended with the session · /),
    "Nothing is running. Waiting for you.",
  ]);
  for (const width of [1, 16, 40])
    for (const line of host.lines(width))
      expect(stripTerminalSequences(line).length).toBeLessThanOrEqual(width);
});

test("after a reload a job that runs on is not said to have ended", async () => {
  const { rt } = await working();
  await rt.session.reload();
  await rt.session.waitForIdle();

  const [message] = told(rt);
  const text = textOf(message as never);
  expect(text).not.toMatch(NOTHING_RUNS);
  expect(text).not.toContain("sleep 60");
  expect(text).toContain('"run dig" was stopped because Pi reloaded');
});

/** The notice and the subagents' part of a start, on a session dir the test fills, with no Pi and no shells. */
function subagentsAlone() {
  const file = join(scratchDir("sessions"), "a.jsonl");
  const dir = file.replace(/\.jsonl$/, "");
  const sent: string[] = [];
  const on: Record<string, ((event: object) => void)[]> = {
    session_start: [],
    session_shutdown: [],
  };
  const pi = {
    on: (event: string, handler: (event: object) => void) =>
      void on[event]?.push(handler),
    sendMessage: (message: { content: { text: string }[] }) =>
      void sent.push(message.content.map((c) => c.text).join("")),
    registerMessageRenderer: () => {},
    getSettings: () => ({}),
  } as never;
  const notice = createStartNotice(pi);
  const runs = createRuns(
    pi,
    () => ({ agents: new Map(), errors: [] }),
    notice,
    NO_FRONT,
  );
  notice.sendAfter();
  const [first, last] = on.session_start!;
  const reason = "startup" as const;
  return {
    dir,
    file,
    sent,
    notice,
    /** Up to where the message would go out. */
    begin: async () => {
      first!({ reason });
      await runs.open(file, reason);
    },
    send: () => last!({ reason }),
    shutdown: () => {
      for (const handler of on.session_shutdown!) handler({});
      runs.close("quit");
    },
    /** A stopped run's hand-over, and its job dir with `files` in it. */
    leave(files: Record<string, object>) {
      leaveStopped(
        file,
        "quit",
        [
          {
            id: "deadbeef01",
            description: "digs",
            status: "running",
            startedAt: 1,
            turns: 0,
            toolCalls: 0,
            tokens: 0,
          },
        ],
        [],
      );
      const job = join(dir, "jobs", "deadbeef01");
      mkdirSync(job, { recursive: true });
      for (const [name, body] of Object.entries(files))
        writeFileSync(join(job, name), JSON.stringify(body));
      return job;
    },
  };
}

const usage = { input: 1, output: 1, totalTokens: 7, cost: { total: 0 } };

test("a quit before the message is out leaves everything for the next start, which tells it once", async () => {
  const s = subagentsAlone();
  const job = s.leave({
    "result.json": {
      v: 1,
      status: "done",
      text: "THE-ANSWER",
      usage,
      description: "digs",
    },
  });
  await s.begin();
  s.shutdown();
  expect(s.sent).toEqual([]);

  await s.begin();
  s.send();
  expect(s.sent).toEqual([expect.stringContaining("THE-ANSWER")]);
  expect(existsSync(job)).toBe(false);

  await s.begin();
  s.send();
  expect(s.sent).toHaveLength(1);
});

test("a stopped child that still beats is told as stopped, but not that nothing runs", async () => {
  const s = subagentsAlone();
  const job = s.leave({
    "spec.json": { description: "digs" },
    "activity.json": {
      v: 1,
      id: "deadbeef01",
      now: Date.now(),
      pid: process.pid,
    },
  });
  await s.begin();
  s.notice.nothingRuns("shells");
  s.send();
  expect(s.sent).toEqual([
    expect.stringMatching(/^This session was closed .*was stopped because/s),
  ]);

  // Its stop is not told again, but an answer it still finished is
  const result = (body: object) =>
    writeFileSync(
      join(job, "result.json"),
      JSON.stringify({ v: 1, usage, description: "digs", ...body }),
    );
  result({ status: "done", text: "LATE-ANSWER" });
  await s.begin();
  s.send();
  expect(s.sent[1]).toContain("LATE-ANSWER");
  expect(existsSync(job)).toBe(false);
});

test("a run told as stopped while its child still ran is not told again once the child reports the stop", async () => {
  const s = subagentsAlone();
  const job = s.leave({
    "spec.json": { description: "digs" },
    "activity.json": {
      v: 1,
      id: "deadbeef01",
      now: Date.now(),
      pid: process.pid,
    },
  });
  await s.begin();
  s.send();
  writeFileSync(
    join(job, "result.json"),
    JSON.stringify({ v: 1, status: "aborted", usage, description: "digs" }),
  );
  await s.begin();
  s.send();
  expect(s.sent).toHaveLength(1);
  expect(existsSync(job)).toBe(false);
});

test("nothing is said to run only once both features have looked", async () => {
  const stopped = {
    "result.json": { v: 1, status: "aborted", usage, description: "digs" },
  };
  const unseen = subagentsAlone();
  unseen.leave(stopped);
  await unseen.begin();
  unseen.send();
  expect(unseen.sent[0]).toMatch(/^This session was closed /);

  const s = subagentsAlone();
  s.leave(stopped);
  await s.begin();
  s.notice.nothingRuns("shells");
  s.send();
  expect(s.sent[0]).toMatch(NOTHING_RUNS);
  // The stop and its result are one run
  expect(s.sent[0]?.match(/<subagent-answer /g)).toHaveLength(1);
});

test("a dead writer's worktree is named", async () => {
  const s = subagentsAlone();
  const job = join(s.dir, "jobs", "deadbeef01");
  mkdirSync(job, { recursive: true });
  mkdirSync(join(s.dir, "worktrees", "deadbeef"), { recursive: true });
  writeFileSync(
    join(job, "spec.json"),
    JSON.stringify({ description: "digs" }),
  );
  writeFileSync(
    join(job, "activity.json"),
    JSON.stringify({
      v: 1,
      id: "deadbeef01",
      turns: 1,
      toolCalls: 1,
      tokens: 1,
      startedAt: 1,
      now: 2,
      pid: 1,
    }),
  );
  await s.begin();
  s.send();
  expect(s.sent[0]).toContain(
    `Ran in worktree ${join(s.dir, "worktrees", "deadbeef")} `,
  );
});
