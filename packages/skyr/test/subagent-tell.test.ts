// Writing to running subagents: what the model or the user is told, and what the answer then says.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { expect, onTestFinished, test, vi } from "vitest";
import { tellRow } from "../src/subagent/view.js";
import {
  childIds,
  expectInert,
  HOSTILE,
  hold,
  lanes,
  type Parent,
  parentSession,
  plainTheme,
  results,
  scratchDir,
  scriptTurns,
  textOf,
} from "./session.js";

vi.setConfig({ testTimeout: 30_000 });

const tell = (to: string[], message: string, id = "tell") =>
  fauxToolCall("tell_subagents", { to, message }, { id });

/** Starts `tasks` in the background. */
const start =
  (...tasks: Parameters<typeof lanes>[1]) =>
  () =>
    fauxAssistantMessage(lanes("start", tasks, { background: true }));

/** Tells every subagent the parent has started, once `working` resolves. */
const tellAll =
  (message: string, working: Promise<void> = Promise.resolve()) =>
  async (context: TranscriptContext) => {
    await working;
    const ids = JSON.stringify(context.messages).match(
      /(?<=\(id )[0-9a-f]{8}/g,
    );
    return fauxAssistantMessage(tell(ids ?? [], message));
  };

const resultOf = (parent: Parent, id = "tell") => {
  const result = results(parent.session).get(id);
  return result ? textOf(result) : "";
};

/** The delivered answers so far, once there are `n` messages of them. */
const delivered = (parent: Parent, n = 1) =>
  vi.waitFor(
    () => {
      const texts = parent.session.messages.flatMap((m) =>
        m.role === "custom" && m.customType === "skyr.subagent"
          ? [textOf(m as never)]
          : [],
      );
      expect(texts).toHaveLength(n);
      return texts.join("\n");
    },
    { timeout: 15_000 },
  );

/** A child that holds its first request, and keeps what it was told as the user. */
function heldChild() {
  const held = hold();
  const heard: string[] = [];
  const respond: FauxResponseFactory = (context, ...rest) => {
    const said = context.messages.filter((m) => m.role === "user").map(textOf);
    if (said.length === 1) return held.step(context, ...rest);
    heard.push(...said.slice(1));
    return fauxAssistantMessage("changed course");
  };
  return { ...held, heard, respond };
}

test("a running subagent is told, reads the message, and its answer says so after the frame", async () => {
  const child = heldChild();
  const parent = await parentSession({
    respond: scriptTurns(
      child.respond,
      start({ prompt: "bg" }),
      tellAll("look in lib", child.entered),
    ),
  });

  await parent.session.prompt("go");
  expect(resultOf(parent)).toMatch(
    /^tell_subagents:\n- "run bg" \(id [0-9a-f]{8}\): landed; it reads it before its next model call\nEach subagent's answer says whether it read the message\.$/,
  );
  child.release();
  const answer = await delivered(parent);

  expect(child.heard.join()).toContain("\nlook in lib");
  expect(answer).toMatch(
    /<\/subagent-answer>\nYou sent this subagent a message while it was at work; it read it before it ended: "look in lib"/,
  );
});

test("a subagent stopped before it read a message has it reported as not read", async () => {
  const child = heldChild();
  const parent = await parentSession({
    respond: scriptTurns(
      child.respond,
      start({ prompt: "bg" }),
      tellAll("too late", child.entered),
    ),
  });

  await parent.session.prompt("go");
  expect(resultOf(parent)).toContain("landed");
  await parent.session.prompt("/subagents stop all");
  const answer = await delivered(parent);

  expect(answer).toContain(
    'nothing shows it read it before it ended: "too late"',
  );
});

test("one call tells two, and a writer still queued is told it will get the message when it starts", async () => {
  const first = hold();
  const heard: string[] = [];
  const writer = { tools: ["write"], cwd: "." };
  const parent = await parentSession({
    respond: scriptTurns(
      (context, ...rest) => {
        const said = context.messages
          .filter((m) => m.role === "user")
          .map(textOf);
        heard.push(...said.slice(1).map((text) => `${said[0]}: ${text}`));
        return said[0] === "one" && said.length === 1
          ? first.step(context, ...rest)
          : fauxAssistantMessage("done");
      },
      start({ prompt: "one", ...writer }, { prompt: "two", ...writer }),
      tellAll("use tabs", first.entered),
    ),
  });

  const run = parent.session.prompt("go");
  await first.entered;
  const before = Date.now();
  await run;

  expect(resultOf(parent)).toMatch(
    /- "run one" \(id \w+\): landed.*\n- "run two" \(id \w+\): waiting; it is queued behind another writer/,
  );
  expect(Date.now() - before).toBeLessThan(3_000);
  first.release();
  await vi.waitFor(() =>
    expect(heard.filter((h) => h.startsWith("two: "))).not.toHaveLength(0),
  );
});

/** Holds every child in its start until the returned function is called. */
function slowStart() {
  let ready!: () => void;
  const gate = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const shared = globalThis as { skyrStart?: Promise<void> };
  shared.skyrStart = gate;
  const path = join(scratchDir("ext"), "slow.ts");
  writeFileSync(
    path,
    `export default (pi) => { pi.on("session_start", () => globalThis.skyrStart); };`,
  );
  process.env.SKYR_CHILD_EXTENSIONS = path;
  onTestFinished(() => {
    delete process.env.SKYR_CHILD_EXTENSIONS;
    delete shared.skyrStart;
  });
  return ready;
}

test("Esc ends the wait for a subagent that has not answered, and the message still reaches it", async () => {
  const ready = slowStart();
  const heard: string[] = [];
  const parent = await parentSession({
    respond: scriptTurns(
      (context) => {
        heard.push(
          ...context.messages.filter((m) => m.role === "user").map(textOf),
        );
        return fauxAssistantMessage("done");
      },
      start({ prompt: "bg" }),
      tellAll("when you start"),
    ),
  });
  const waiting = new Promise<void>((resolve) => {
    parent.session.subscribe((event) => {
      if (
        event.type === "tool_execution_start" &&
        event.toolName === "tell_subagents"
      )
        resolve();
    });
  });
  const run = parent.session.prompt("go");
  await waiting;
  // Pi says a call starts before it runs it, and an Esc in between would stop it unsent
  await new Promise((resolve) => setTimeout(resolve, 100));
  const from = Date.now();
  await parent.session.abort();
  await run;

  expect(Date.now() - from).toBeLessThan(3_000);
  ready();
  await vi.waitFor(() => expect(heard.join()).toContain("when you start"), {
    timeout: 5_000,
  });
});

test("the command returns at once, whatever the subagent does", async () => {
  const ready = slowStart();
  const parent = await parentSession({
    mode: "tui",
    respond: scriptTurns(
      () => fauxAssistantMessage("done"),
      start({ prompt: "bg" }),
    ),
  });
  await parent.session.prompt("go");
  const from = Date.now();
  await parent.session.prompt("/subagents tell 1 hello");

  expect(Date.now() - from).toBeLessThan(3_000);
  ready();
  await vi.waitFor(() => expect(parent.notices.at(-1)).toContain("landed"), {
    timeout: 5_000,
  });
});

test("a subagent still starting is unconfirmed, never landed, and gets the message once it runs", async () => {
  const ready = slowStart();
  const heard: string[] = [];
  const parent = await parentSession({
    respond: scriptTurns(
      (context) => {
        heard.push(
          ...context.messages.filter((m) => m.role === "user").map(textOf),
        );
        return fauxAssistantMessage("done");
      },
      start({ prompt: "bg" }),
      tellAll("when you start"),
    ),
  });

  await parent.session.prompt("go");
  expect(resultOf(parent)).toContain(
    "unconfirmed; it has not said it took the message",
  );
  expect(resultOf(parent)).not.toContain("landed");
  ready();
  const answer = await delivered(parent);

  expect(heard.join()).toContain("\nwhen you start");
  expect(answer).toContain("it read it before it ended");
});

test("ids sent as a JSON string reach the subagent they name", async () => {
  const child = heldChild();
  const parent = await parentSession({
    respond: scriptTurns(child.respond, start({ prompt: "bg" }), (context) =>
      fauxAssistantMessage(
        fauxToolCall(
          "tell_subagents",
          { to: JSON.stringify(childIds(context)), message: "hello" },
          { id: "tell" },
        ),
      ),
    ),
  });

  await parent.session.prompt("go");
  expect(resultOf(parent)).toMatch(/landed|unconfirmed/);
  child.release();
  expect(await delivered(parent)).toContain("You sent this subagent");
});

test("a lone id that is also a JSON number stays the id", async () => {
  const parent = await parentSession({
    respond: () => fauxAssistantMessage(""),
  });
  const tool =
    parent.session.extensionRunner.getToolDefinition("tell_subagents")!;
  const args = { to: "12e45678", message: "m" };

  expect(tool.prepareArguments!(args)).toEqual(args);
});

test("a late message whose turn fails comes with the finished answer and the way to take it up", async () => {
  let turn = 0;
  const first = hold();
  const parent = await parentSession({
    respond: scriptTurns(
      (context, ...rest) => {
        turn += 1;
        return turn === 1
          ? first.step(context, ...rest)
          : fauxAssistantMessage("", {
              stopReason: "error",
              errorMessage: "400 invalid request",
            });
      },
      start({ prompt: "bg" }),
      tellAll("one more", first.entered),
    ),
  });

  await parent.session.prompt("go");
  first.release();
  const answer = await delivered(parent);

  expect(answer).toContain('status="done"');
  expect(answer).toContain(
    "the further turn for that failed (400 invalid request): this is the answer from before that turn. A task with continue can take the message up.",
  );
});

test("a subagent that has ended is finished, and the way to give it more work is named", async () => {
  const parent = await parentSession({
    respond: scriptTurns(
      () => fauxAssistantMessage("found"),
      start({ prompt: "bg" }),
      () => fauxAssistantMessage("done"),
      () => fauxAssistantMessage("noted"),
      tellAll("one more thing"),
    ),
  });

  await parent.session.prompt("go");
  await delivered(parent);
  await parent.session.waitForIdle();
  await parent.session.prompt("tell it");

  const text = resultOf(parent);
  const id =
    /\(id (\w+)\): finished; it ended before taking the message\. A subagent task with continue: \1 gives it more work$/.exec(
      text,
    );
  expect(id).not.toBeNull();
});

test("an id that names no subagent fails the call, names the running ones and sends nothing", async () => {
  const child = heldChild();
  const parent = await parentSession({
    respond: scriptTurns(child.respond, start({ prompt: "bg" }), (context) => {
      const [id] = childIds(context);
      return fauxAssistantMessage(tell([id!, "zzzz"], "hello"));
    }),
  });

  await parent.session.prompt("go");

  expect(results(parent.session).get("tell")?.isError).toBe(true);
  expect(resultOf(parent)).toMatch(
    /^tell_subagents: no subagent of this session matches "zzzz"; nothing was sent\nRunning: \w{8} "run bg"$/,
  );
  child.release();
  expect(await delivered(parent)).not.toContain("You sent this subagent");
});

test("the user writes to a subagent by slot and by id, spacing kept, and the answer says it was the user", async () => {
  const child = heldChild();
  const parent = await parentSession({
    mode: "tui",
    respond: scriptTurns(child.respond, start({ prompt: "bg" })),
  });
  await parent.session.prompt("go");
  await child.entered;

  await parent.session.prompt("/subagents tell 1 by  slot");
  await vi.waitFor(() =>
    expect(parent.notices.at(-1)).toMatch(
      /^subagent:\n- "run bg" \(id \w{8}\): landed/,
    ),
  );
  const id = /\(id (\w{8})\)/.exec(parent.notices.at(-1)!)![1]!;
  const before = parent.notices.length;
  await parent.session.prompt(`/subagents tell ${id.slice(0, 4)} by id`);
  await vi.waitFor(() => expect(parent.notices.length).toBe(before + 1));
  expect(parent.notices.at(-1)).toContain("landed");

  await parent.session.prompt("/subagents tell 7 nobody");
  expect(parent.notices.at(-1)).toMatch(/^subagent: nothing is in slot 7;/);
  await parent.session.prompt("/subagents tell 1");
  expect(parent.notices.at(-1)).toBe(
    "subagent: /subagents tell <slot|id> <text>",
  );

  child.release();
  const answer = await delivered(parent);
  expect(child.heard.join()).toContain("\nby  slot");
  expect(answer).toContain(
    'The user sent this subagent a message while it was at work; it read it before it ended: "by  slot"',
  );
  expect(answer).toContain('"by id"');
});

test("a settled call never reads as still running, whatever became of each message", () => {
  const head = (...outcomes: string[]) =>
    tellRow({
      args: { to: ["a"], message: "m" },
      settled: {
        content: [],
        details: outcomes.map((outcome) => ({ id: "a", label: "a", outcome })),
      },
    } as never).head;
  expect(head("landed").mark).toBe("done");
  expect(head("waiting").mark).toBe("done");
  expect(head("landed", "waiting").mark).toBe("done");
  expect(head("unconfirmed").mark).toBe("mixed");
  expect(head("finished").mark).toBe("failed");
  expect(head("landed", "finished")).toMatchObject({ mark: "mixed", count: 2 });
  // Saved by another build
  expect(head("landed", "deferred").mark).toBe("done");
});

test("a row with a hostile message fits 20 columns, and its whole message shows expanded", async () => {
  const parent = await parentSession({
    respond: () => fauxAssistantMessage(""),
  });
  initTheme("dark");
  const tool =
    parent.session.extensionRunner.getToolDefinition("tell_subagents")!;
  const theme = {
    ...plainTheme,
    fg: (_: string, t: string) => t,
    bg: (_: string, t: string) => t,
    bold: (t: string) => t,
  } as unknown as Theme;
  const args = {
    to: [HOSTILE, "abcdef01"],
    message: `${HOSTILE}\nsecond\nthird\n\u001b]52;c;cHduZWQ=\u0007`,
  };
  const told = [
    { id: "abcdef012345", label: HOSTILE, outcome: "landed" },
    { id: "0123456789ab", label: HOSTILE, outcome: "waiting" },
  ];
  const draw = (
    result: { content: { type: "text"; text: string }[]; details: unknown },
    o: { expanded: boolean; isError: boolean },
  ) => {
    const context = {
      args,
      toolCallId: "c",
      invalidate() {},
      state: {},
      cwd: parent.cwd,
      expanded: o.expanded,
      isError: o.isError,
      outputPad: 1,
    } as never;
    const row = tool.renderCall!(args, theme, context);
    tool.renderResult!(
      result,
      { expanded: o.expanded, isPartial: false },
      theme,
      context,
    );
    return row.render(20);
  };
  const ok = {
    content: [{ type: "text" as const, text: "tell_subagents:" }],
    details: told,
  };
  for (const expanded of [false, true]) {
    expectInert(draw(ok, { expanded, isError: false }), 20);
    expectInert(
      draw(
        {
          content: [
            { type: "text", text: `tell_subagents: ${HOSTILE}\n${HOSTILE}` },
          ],
          details: {},
        },
        { expanded, isError: true },
      ),
      20,
    );
  }
  const shut = draw(ok, { expanded: false, isError: false }).join("\n");
  const open = draw(ok, { expanded: true, isError: false }).join("\n");
  expect(shut).not.toContain("third");
  expect(open).toContain("third");
});
