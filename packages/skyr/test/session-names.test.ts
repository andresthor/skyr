/** Session names through skyr's registered handlers, on Pi's own session over a faux model. */
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { expect, test, vi } from "vitest";
import { HOSTILE, hold, parentSession, textOf } from "./session.js";

const isNaming = (context: TranscriptContext) =>
  textOf(context.messages[0]!).startsWith("You name coding sessions");

async function session(
  name: FauxResponseFactory = () => fauxAssistantMessage("Fix the parser"),
  o: Partial<Parameters<typeof parentSession>[0]> = {},
) {
  const options: (SimpleStreamOptions | undefined)[] = [];
  const parent = await parentSession({
    respond: (context, opts, ...rest) => {
      if (!isNaming(context)) return fauxAssistantMessage("done");
      options.push(opts);
      return name(context, opts, ...rest);
    },
    mode: "tui",
    unnamed: true,
    ...o,
  });
  const { session: pi } = parent;
  const entries = () => pi.sessionManager.getEntries();
  /** Settles once the naming call has been recorded, which is just before the name is set. */
  const answered = () =>
    vi.waitFor(() =>
      expect(entries()).toContainEqual(
        expect.objectContaining({ type: "usage", kind: "session_name" }),
      ),
    );
  return {
    ...parent,
    options,
    answered,
    name: () => pi.sessionManager.getSessionName(),
    namings: () => parent.requests.filter(isNaming),
  };
}

test("an unnamed session is named after its first task, from the clipped prompt and answer", async () => {
  const s = await session(() => fauxAssistantMessage('"Fix the parser."\n'));
  await s.session.prompt(`start ${"x".repeat(5_000)} end`);
  await s.answered();

  expect(s.name()).toBe("Fix the parser");
  const asked = textOf(s.namings()[0]!.messages.at(-1)!);
  expect(asked).toMatch(/^Task:\nstart x+\n\[…\]\nx+ end\n\nAnswer:\ndone$/);
  expect(asked.length).toBeLessThan(1_100);
  expect(s.options[0]?.reasoning).toBeUndefined();
  expect(s.options[0]?.maxTokens).toBe(4_000);
});

test.each([
  ["empty", "  "],
  ["longer than five words", "Fix the parser and then the lexer"],
  ["more than one line", "Fix the parser\nand the lexer"],
  ["one endless word", "x".repeat(200)],
])("a reply that is %s gives no name", async (_what, reply) => {
  const s = await session(() => fauxAssistantMessage(reply));
  await s.session.prompt("go");
  await s.answered();
  expect(s.name()).toBeUndefined();
});

test("marks inside a name stay, and a runaway reply names nothing at once", async () => {
  const s = await session(() => fauxAssistantMessage('"Login" vs "logout"'));
  await s.session.prompt("go");
  await s.answered();
  expect(s.name()).toBe('"Login" vs "logout"');

  const runaway = await session(() => fauxAssistantMessage(".".repeat(60_000)));
  await runaway.session.prompt("go");
  await runaway.answered();
  expect(runaway.name()).toBeUndefined();
});

test("nothing a terminal would act on gets into a name", async () => {
  const s = await session(() =>
    fauxAssistantMessage(`Fix ${HOSTILE.slice(0, 30)}`),
  );
  await s.session.prompt("go");
  await s.answered();
  expect(s.name()).toMatch(/^Fix evil/);
  for (const planted of ["\u001b", "\u0007", "\u202e", "cHduZWQ"])
    expect(s.name()).not.toContain(planted);
});

test("a failed try says nothing and is not repeated", async () => {
  const s = await session(() =>
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "down" }),
  );
  await s.session.prompt("go");
  await s.answered();
  await s.session.prompt("on");
  await s.session.prompt("again");

  expect(s.namings()).toHaveLength(1);
  expect(s.name()).toBeUndefined();
  expect(s.notices).toEqual([]);
});

test("a session the user named is never asked about", async () => {
  const s = await session();
  s.session.setSessionName("mine");
  await s.session.prompt("go");
  await s.session.prompt("on");
  expect(s.namings()).toEqual([]);
  expect(s.name()).toBe("mine");
});

test("a name the user gives while the call runs is kept, and the next prompt is not held up", async () => {
  const held = hold();
  const s = await session(held.step);
  await s.session.prompt("go");
  await held.entered;
  await s.session.prompt("on");
  s.session.setSessionName("mine");
  held.release();
  await s.answered();
  expect(s.name()).toBe("mine");
});

test("a shutdown stops the call, and its answer names nothing", async () => {
  const held = hold();
  const s = await session(held.step);
  await s.session.prompt("go");
  await held.entered;
  await s.session.extensionRunner.emit({
    type: "session_shutdown",
    reason: "quit",
  });
  expect(s.options[0]?.signal?.aborted).toBe(true);
  expect(s.name()).toBeUndefined();
});

test("an aborted run is not named; the next finished one is", async () => {
  const held = hold();
  let turns = 0;
  const s = await session(undefined, {
    respond: (context, ...rest) => {
      if (isNaming(context)) return fauxAssistantMessage("Fix the parser");
      return turns++ === 0
        ? held.step(context, ...rest)
        : fauxAssistantMessage("done");
    },
  });
  const run = s.session.prompt("go");
  await held.entered;
  await s.session.abort();
  await run;
  expect(s.namings()).toEqual([]);

  await s.session.prompt("on");
  await vi.waitFor(() => expect(s.name()).toBe("Fix the parser"));
  expect(s.namings()).toHaveLength(1);
});

test.each(["print", "json", "rpc"] as const)(
  "no call is made in %s mode",
  async (mode) => {
    const s = await session(undefined, { mode });
    await s.session.prompt("go");
    await s.session.prompt("on");
    expect(s.namings()).toEqual([]);
  },
);
