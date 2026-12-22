// The user writing, moving and stopping in a real session: a command and subagents that run in front.
import { writeFileSync } from "node:fs";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { isRun } from "../src/subagent/store.js";
import {
  call,
  childIds,
  hold,
  lanes,
  listing,
  type Parent,
  parentSession,
  results,
  script,
  scriptTurns,
  taskOf,
  textOf,
} from "./session.js";
import { gated, gateFile } from "./shells-jobs.js";
import { nestTool, shellRuntime, shellsWith } from "./shells-runtime.js";
import { press } from "./voice.js";

const freeable = shellsWith({ limitMs: 60_000, graceMs: 50, freeAfterMs: 0 });

const bash = (id: string, args: { command: string; timeout?: number }) =>
  fauxAssistantMessage([fauxToolCall("bash", args, { id })]);

const running = (session: AgentSession, name: string) =>
  new Promise<void>((resolve) => {
    const off = session.subscribe((event) => {
      if (event.type !== "tool_execution_start" || event.toolName !== name)
        return;
      off();
      resolve();
    });
  });

/** What the parent's last request ends with. */
const lastMessage = (parent: Pick<Parent, "requests">) =>
  textOf(
    parent.requests
      .filter((r) => taskOf(r) === "go")
      .at(-1)!
      .messages.at(-1)!,
  );

test("a message typed behind a command is answered next, with the command still running and its end told later", async () => {
  const gate = gateFile();
  const rt = await shellRuntime({
    extensions: [freeable],
    respond: script(
      bash("slow", {
        command: `echo working; ${gated(gate)}; exit 4`,
        timeout: 100,
      }),
      fauxAssistantMessage("answered"),
    ),
  });
  const { session } = rt;
  const started = running(session, "bash");
  const run = session.prompt("go");
  await started;
  await session.steer("which file?");
  await run;

  const result = results(session).get("slow")!;
  expect(result.isError).toBe(false);
  expect(textOf(result)).toMatch(
    /^(working\n\n)?The user wrote to you while this ran, so after \d+ s it moved to the background, still running, as job [0-9a-f]{8} in .+Answer the user's message now\./s,
  );
  expect(result.details).toMatchObject({
    movedBy: "typed",
    job: { status: "running" },
  });
  // The very next request carries the message, right behind the result
  expect(rt.requests).toHaveLength(2);
  expect(rt.requests[1]!.messages.slice(-2).map(textOf)).toEqual([
    textOf(result),
    "which file?",
  ]);

  const delivery = rt.nextDelivery();
  writeFileSync(gate, "");
  expect(await delivery).toContain("exited with code 4");
});

test("a job that ends after Esc is told without starting a turn", async () => {
  const gate = gateFile();
  const essay = hold();
  let turn = 0;
  const rt = await shellRuntime({
    extensions: [freeable],
    respond: (context, ...rest) => {
      turn += 1;
      return turn === 1
        ? bash("slow", { command: gated(gate) })
        : essay.step(context, ...rest);
    },
  });
  const started = running(rt.session, "bash");
  const run = rt.session.prompt("go");
  await started;
  await rt.session.steer("write an essay");
  await essay.entered;
  await rt.session.abort();
  await run;

  const delivery = rt.nextDelivery();
  writeFileSync(gate, "");
  expect(await delivery).toContain("exited with code 0");
  await rt.session.waitForIdle();
  expect(rt.requests).toHaveLength(2);
});

test("a job that ends after Esc and a /reload is still told without starting a turn", async () => {
  const gate = gateFile();
  const essay = hold();
  let turn = 0;
  const rt = await shellRuntime({
    extensions: [freeable],
    respond: (context, ...rest) => {
      turn += 1;
      return turn === 1
        ? bash("slow", { command: gated(gate) })
        : essay.step(context, ...rest);
    },
  });
  const started = running(rt.session, "bash");
  const run = rt.session.prompt("go");
  await started;
  await rt.session.steer("write an essay");
  await essay.entered;
  await rt.session.abort();
  await run;
  await rt.session.reload();

  const delivery = rt.nextDelivery();
  writeFileSync(gate, "");
  expect(await delivery).toContain("exited with code 0");
  await rt.session.waitForIdle();
  expect(rt.requests).toHaveLength(2);
});

test("a git push behind which the user writes stays in front, while the command beside it moves", async () => {
  const [push, build] = [gateFile(), gateFile()];
  const rt = await shellRuntime({
    extensions: [freeable],
    respond: script(
      fauxAssistantMessage([
        fauxToolCall(
          "bash",
          { command: `${gated(push)}; echo git push --dry-run` },
          { id: "push" },
        ),
        fauxToolCall("bash", { command: gated(build) }, { id: "build" }),
      ]),
    ),
  });
  const started = running(rt.session, "bash");
  const run = rt.session.prompt("go");
  await started;
  const firstEnd = new Promise<string>((resolve) => {
    rt.session.subscribe((event) => {
      if (event.type === "tool_execution_end") resolve(event.toolCallId);
    });
  });
  await rt.session.steer("which file?");
  expect(await firstEnd).toBe("build");
  writeFileSync(push, "");
  await run;
  expect(textOf(results(rt.session).get("push")!).trim()).toBe(
    "git push --dry-run",
  );
  writeFileSync(build, "");
});

test("a command that has run for less than 3 s waits until then, and the shortcut moves one at once", async () => {
  const gate = gateFile();
  const rt = await shellRuntime({
    extensions: [shellsWith({ limitMs: 60_000, graceMs: 50 })],
    respond: script(
      bash("typed", { command: gated(gate) }),
      bash("key", { command: gated(gate) }),
    ),
  });
  const first = running(rt.session, "bash");
  const run = rt.session.prompt("go");
  await first;
  const second = running(rt.session, "bash");
  await rt.session.steer("which file?");
  await second;
  const text = (id: string) => textOf(results(rt.session).get(id)!);
  expect(text("typed")).toMatch(/so after 3 s it moved to the background/);
  // Until the shell has written its pid there is nothing to move
  await vi.waitFor(() => {
    press(rt, "alt+w");
    expect(results(rt.session).has("key")).toBe(true);
  });
  await run;
  expect(text("key")).toMatch(
    /^The user moved this to the background after [0-2] s, still running, as job /,
  );
  writeFileSync(gate, "");
});

/** A parent whose first turn makes `calls`; its later turns answer. */
const parentOf = (
  child: Parameters<typeof scriptTurns>[0],
  calls: ReturnType<typeof call>[],
  ...turns: Parameters<typeof scriptTurns>[1][]
) =>
  parentSession({
    respond: scriptTurns(child, () => fauxAssistantMessage(calls), ...turns),
  });

const delivered = (session: AgentSession) =>
  session.messages.flatMap((m) =>
    m.role === "custom" && m.customType === "skyr.subagent"
      ? [textOf(m as never)]
      : [],
  );

test("a freed subagent call returns the answers it had and delivers the others later", async () => {
  const held = hold();
  const parent = await parentOf(
    (context, ...rest) =>
      taskOf(context) === "quick"
        ? fauxAssistantMessage("QUICK")
        : held.step(context, ...rest),
    [lanes("two", [{ prompt: "slow" }, { prompt: "quick" }])],
  );
  const run = parent.session.prompt("go");
  await held.entered;
  await vi.waitFor(async () => expect(await listing(parent)).toHaveLength(1), {
    timeout: 15_000,
  });
  await parent.session.steer("which file?");
  await run;

  const result = results(parent.session).get("two")!;
  const text = textOf(result);
  expect(result.isError).toBe(false);
  expect(text).toMatch(/^subagent: 1 task · done · /);
  expect(text).toContain('task="2 of 2"');
  expect(text).toContain("\nQUICK\n");
  expect(text).toMatch(
    /subagent: the user wrote to you while this ran, so 1 task moved to the background, still going:\n- task 1: "run slow" \(id [0-9a-f]{8}\)\n.*Answer the user's message now\.$/,
  );
  // Only the model can pass the message on to a subagent that still runs
  expect(parent.session.messages.some((m) => m.role === "toolResult")).toBe(
    true,
  );
  expect(JSON.stringify(parent.session.messages)).toContain(
    "pass it on with tell_subagents",
  );
  const runs = result.details as unknown[];
  expect(runs.every(isRun)).toBe(true);
  expect(runs).toEqual([
    expect.objectContaining({
      status: "running",
      background: true,
      movedBy: "typed",
    }),
    expect.objectContaining({ status: "done" }),
  ]);
  expect(lastMessage(parent)).toBe("which file?");
  expect(await listing(parent)).toEqual([
    expect.stringMatching(/^• running & "run slow"/),
  ]);

  held.release();
  await vi.waitFor(() => expect(delivered(parent.session)).toHaveLength(1), {
    timeout: 15_000,
  });
  expect(delivered(parent.session)[0]).toContain('task="1 of 2"');
  expect(delivered(parent.session)[0]).toContain("\nreleased\n");
});

test("a subagent another tool called stays in front, while the one beside it moves", async () => {
  const held = hold();
  const parent = await parentSession({
    customTools: [
      nestTool(
        { tasks: [{ description: "run nested", prompt: "nested" }] },
        undefined,
        "subagent",
      ),
    ],
    respond: scriptTurns(held.step, () =>
      fauxAssistantMessage([
        fauxToolCall("nest", {}, { id: "nest" }),
        call({ prompt: "slow" }),
      ]),
    ),
  });
  const run = parent.session.prompt("go");
  await vi.waitFor(
    () =>
      expect(parent.requests.map(taskOf).sort()).toEqual([
        "go",
        "nested",
        "slow",
      ]),
    { timeout: 15_000 },
  );
  const firstEnd = new Promise<string>((resolve) => {
    parent.session.subscribe((event) => {
      if (event.type === "tool_execution_end") resolve(event.toolCallId);
    });
  });
  await parent.session.steer("which file?");
  expect(await firstEnd).toBe("slow");
  held.release();
  await run;
  const nested = textOf(results(parent.session).get("nest")!);
  expect(nested).toContain("released");
  expect(nested).not.toContain("moved to the background");
});

test("a /reload stops a moved subagent and says so once", async () => {
  const child = hold();
  const parent = await parentOf(child.step, [call({ prompt: "slow" })]);
  const run = parent.session.prompt("go");
  await child.entered;
  await parent.session.steer("which file?");
  await run;
  await parent.session.reload();
  await parent.session.waitForIdle();
  expect(await listing(parent)).toEqual([]);
  const told = parent.session.messages.flatMap((m) =>
    m.role === "custom" ? [textOf(m as never)] : [],
  );
  expect(told).toHaveLength(1);
  expect(told[0]).toContain("was stopped because Pi reloaded");
});

test("Esc after the move leaves the moved subagent alive, and its answer is shown without starting a turn", async () => {
  const [child, essay] = [hold(), hold()];
  const parent = await parentOf(
    child.step,
    [call({ prompt: "slow" })],
    essay.step,
  );
  const run = parent.session.prompt("go");
  await child.entered;
  await parent.session.steer("write an essay");
  await essay.entered;
  await parent.session.abort();
  await run;
  expect(await listing(parent)).toHaveLength(1);

  child.release();
  await vi.waitFor(() => expect(delivered(parent.session)).toHaveLength(1), {
    timeout: 15_000,
  });
  await parent.session.waitForIdle();
  expect(delivered(parent.session)[0]).toContain("\nreleased\n");
  const turns = () => parent.requests.filter((r) => taskOf(r) === "go").length;
  expect(turns()).toBe(2);
  // The user's next prompt carries it to the model
  await parent.session.prompt("and now?");
  expect(turns()).toBe(3);
  expect(parent.requests.at(-1)!.messages.map(textOf).join("\n")).toContain(
    "\nreleased\n",
  );
});

test("the shortcut moves a subagent call, and the model carries on without a message to answer", async () => {
  const child = hold();
  const parent = await parentOf(child.step, [call({ prompt: "slow" })]);
  const run = parent.session.prompt("go");
  await child.entered;
  press(parent, "alt+w");
  await run;
  expect(textOf(results(parent.session).get("slow")!)).toMatch(
    /^subagent: the user asked for it, so 1 task moved to the background, still going:\n.*\n.*if nothing does, end your turn\.$/,
  );
  expect(await listing(parent)).toHaveLength(1);
  child.release();
});

test("Esc before a move stops the subagents of the call", async () => {
  const child = hold();
  const parent = await parentOf(child.step, [call({ prompt: "slow" })]);
  const run = parent.session.prompt("go");
  await child.entered;
  await parent.session.abort();
  await run;
  expect(textOf(results(parent.session).get("slow")!)).toContain(
    "was stopped by the user before it answered",
  );
  expect(await listing(parent)).toEqual([]);
});

test("a writer still queued when the user writes keeps its place, and runs once the one ahead ends", async () => {
  const first = hold();
  const parent = await parentOf(
    (context, ...rest) =>
      taskOf(context) === "w1"
        ? first.step(context, ...rest)
        : fauxAssistantMessage("SECOND"),
    [
      lanes(
        "writers",
        ["w1", "w2"].map((prompt) => ({ prompt, tools: ["write"], cwd: "." })),
      ),
    ],
  );
  const run = parent.session.prompt("go");
  await first.entered;
  await parent.session.steer("which file?");
  await run;
  const queued = { status: "queued", background: true, movedBy: "typed" };
  expect(results(parent.session).get("writers")!.details).toEqual([
    expect.objectContaining({ status: "running", background: true }),
    expect.objectContaining(queued),
  ]);
  const requests = parent.requests.length;
  expect(parent.requests.some((r) => taskOf(r) === "w2")).toBe(false);

  first.release();
  await vi.waitFor(
    () => expect(delivered(parent.session).join("\n")).toContain("SECOND"),
    { timeout: 15_000 },
  );
  expect(parent.requests.length).toBeGreaterThan(requests);
});

test("a continued subagent that was moved cannot be continued again until it ends", async () => {
  const second = hold();
  let id = "";
  const again = (task: string): ReturnType<typeof call> =>
    lanes(task, [{ prompt: task, continue: id }]);
  const parent = await parentOf(
    (context, ...rest) =>
      textOf(context.messages.at(-1)!) === "more"
        ? second.step(context, ...rest)
        : fauxAssistantMessage("FIRST"),
    [call({ prompt: "first" })],
    (context) => {
      id = childIds(context)[0]!;
      return fauxAssistantMessage([again("more")]);
    },
    () => fauxAssistantMessage([again("twice")]),
  );
  const run = parent.session.prompt("go");
  await second.entered;
  await parent.session.steer("which file?");
  await run;
  expect(textOf(results(parent.session).get("twice")!)).toMatch(
    /already has a run in progress|is still running/,
  );
  second.release();
});
