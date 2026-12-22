/** The recap through skyr's registered handlers, on Pi's own session over a faux model. */
import { statSync, utimesSync } from "node:fs";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type {
  CustomEntry,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import {
  expectInert,
  HOSTILE,
  hold,
  parentSession,
  textOf,
} from "./session.js";
import { piTheme } from "./ui.js";

const MINUTE = 60_000;
const REPLY = "did: fixed the parser\nnext: run the tests";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const system = (context: TranscriptContext) => textOf(context.messages[0]!);
const isRecap = (context: TranscriptContext) =>
  system(context).startsWith("A user is returning");
const isNaming = (context: TranscriptContext) =>
  system(context).startsWith("You name coding sessions");

/** Fakes only these from now on; vitest ignores a second call while timers are faked. */
function fake(...toFake: ("Date" | "setTimeout" | "clearTimeout")[]) {
  const now = Date.now();
  vi.useRealTimers();
  vi.useFakeTimers({ toFake, now });
}

/** A session with one finished task, left `away` minutes ago. */
async function left(
  o: {
    away?: number;
    recap?: FauxResponseFactory;
    mode?: Parameters<typeof parentSession>[0]["mode"];
    prompt?: string;
  } = {},
) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-01T10:00:00Z"));
  const options: (SimpleStreamOptions | undefined)[] = [];
  const parent = await parentSession({
    mode: o.mode ?? "tui",
    respond: (context, opts, ...rest) => {
      if (isNaming(context)) return fauxAssistantMessage("A name");
      if (!isRecap(context)) return fauxAssistantMessage("done");
      options.push(opts);
      return o.recap?.(context, opts, ...rest) ?? fauxAssistantMessage(REPLY);
    },
  });
  const { session } = parent;
  await session.prompt(o.prompt ?? "go");
  vi.setSystemTime(Date.now() + (o.away ?? 61) * MINUTE);
  const entries = () => session.sessionManager.getEntries();
  const recaps = () =>
    entries().filter(
      (e): e is CustomEntry =>
        e.type === "custom" && e.customType === "skyr.recap",
    );
  const calls = () => parent.requests.filter(isRecap);
  // Watched where it is made: a request dropped at once never reaches the model's side
  const asked = vi.spyOn(
    session.extensionRunner.createContext().modelRegistry,
    "streamSimple",
  );
  /** Emits the start, and lets the wait before the call pass. */
  const start = async (reason: SessionStartEvent["reason"] = "startup") => {
    fake("Date", "setTimeout", "clearTimeout");
    await session.extensionRunner.emit({ type: "session_start", reason });
    vi.advanceTimersByTime(500);
    fake("Date");
  };
  /** Settles once `count` recap calls have been recorded and acted on. */
  const answered = (count = 1) =>
    vi.waitFor(() =>
      expect(
        entries().filter((e) => e.type === "usage" && e.kind === "recap"),
      ).toHaveLength(count),
    );
  /** The saved entry as Pi's transcript would draw it, if it would draw anything. */
  const draw = (data: unknown, width = 80) => {
    const render = session.extensionRunner.getEntryRenderer("skyr.recap")!;
    const entry = {
      type: "custom",
      customType: "skyr.recap",
      data,
      id: "r1",
      parentId: null,
      timestamp: "",
    } as const;
    return render(
      entry,
      { expanded: false, keyText: () => "", keyHint: () => "" },
      piTheme(),
    )?.render(width);
  };
  return { ...parent, options, recaps, calls, asked, start, answered, draw };
}

test.each(["startup", "resume"] as const)(
  "a session left over an hour gets two lines on %s",
  async (reason) => {
    const s = await left();
    await s.start(reason);
    await s.answered();
    expect(s.recaps()).toMatchObject([
      { data: { did: "fixed the parser", next: "run the tests" } },
    ]);
    expect(textOf(s.calls()[0]!.messages.at(-1)!)).toBe(
      "user: go\n\nassistant: done",
    );
    expect(s.options[0]?.reasoning).toBeUndefined();
  },
);

test.each(["reload", "fork", "new"] as const)(
  "%s gives no recap",
  async (reason) => {
    const s = await left();
    await s.start(reason);
    expect(s.asked).not.toHaveBeenCalled();
  },
);

test("a session left under an hour gives none", async () => {
  const s = await left({ away: 59 });
  await s.start();
  expect(s.asked).not.toHaveBeenCalled();
});

test.each(["print", "json", "rpc"] as const)(
  "no call is made in %s mode",
  async (mode) => {
    const s = await left({ mode });
    await s.start();
    expect(s.asked).not.toHaveBeenCalled();
  },
);

test("the input is the last turns, each clipped", async () => {
  const s = await left({ prompt: `start ${"x".repeat(5_000)} end` });
  await s.start();
  await s.answered();
  const sent = textOf(s.calls()[0]!.messages.at(-1)!);
  expect(sent.length).toBeLessThan(1_100);
  expect(sent).toContain("x end\n\nassistant: done");
});

test("the model is never sent the recap", async () => {
  const s = await left();
  await s.start();
  await s.answered();
  await s.session.prompt("on");
  const next = JSON.stringify(s.requests.at(-1)?.messages);
  expect(next).not.toContain("fixed the parser");
  expect(next).not.toContain("run the tests");
});

test("age is that of the last message, and a recap already shown is not paid for again", async () => {
  const s = await left();
  s.session.sessionManager.appendCustomEntry("other", {});
  await s.start();
  await s.answered();
  vi.setSystemTime(Date.now() + 61 * MINUTE);
  await s.start();
  expect(s.calls()).toHaveLength(1);
  expect(s.recaps()).toHaveLength(1);
});

test("the start does not wait, and a prompt sent first drops the recap", async () => {
  const held = hold();
  const s = await left({ recap: held.step });
  await s.start();
  await held.entered;
  await s.session.prompt("on");
  expect(s.options[0]?.signal?.aborted).toBe(true);
  await s.answered();
  await s.session.prompt("again");
  expect(s.recaps()).toEqual([]);
});

test("a prompt that comes with the start, as in `pi -c go`, costs no recap call", async () => {
  const s = await left();
  fake("Date", "setTimeout", "clearTimeout");
  await s.session.extensionRunner.emit({
    type: "session_start",
    reason: "startup",
  });
  await s.session.extensionRunner.emit({ type: "agent_start" });
  vi.advanceTimersByTime(5_000);
  fake("Date");
  expect(s.asked).not.toHaveBeenCalled();
});

test("looking at an old session does not make it the one changed last", async () => {
  const s = await left();
  const file = s.session.sessionManager.getSessionFile()!;
  const long = new Date("2026-02-01T00:00:00Z");
  utimesSync(file, long, long);
  await s.start();
  await s.answered();
  await vi.waitFor(() => expect(s.recaps()).toHaveLength(1));
  expect(statSync(file).mtime).toEqual(long);
});

test("leaving an old session while its recap is made does not make it the one changed last", async () => {
  const held = hold();
  const s = await left({ recap: held.step });
  const file = s.session.sessionManager.getSessionFile()!;
  const long = new Date("2026-02-01T00:00:00Z");
  utimesSync(file, long, long);
  await s.start();
  await held.entered;
  await s.session.extensionRunner.emit({
    type: "session_shutdown",
    reason: "quit",
  });
  await s.answered();
  await vi.waitFor(() => expect(statSync(file).mtime).toEqual(long));
});

test("work done while the recap is made keeps its own file time", async () => {
  let work = () => {};
  const s = await left({
    recap: () => {
      work();
      return fauxAssistantMessage(REPLY);
    },
  });
  work = () => s.session.setSessionName("renamed");
  const file = s.session.sessionManager.getSessionFile()!;
  const long = new Date("2026-02-01T00:00:00Z");
  utimesSync(file, long, long);
  await s.start();
  await vi.waitFor(() => expect(s.recaps()).toHaveLength(1));
  expect(statSync(file).mtime).not.toEqual(long);
});

test("a session opened on another provider than it last used sends it nothing", async () => {
  const s = await left();
  s.session.sessionManager.appendMessage({
    ...fauxAssistantMessage("from elsewhere"),
    provider: "other",
    timestamp: Date.now() - 61 * MINUTE,
  });
  await s.start();
  expect(s.asked).not.toHaveBeenCalled();
});

test("a model chosen after another provider's last answer is the session's own", async () => {
  const s = await left();
  const manager = s.session.sessionManager;
  manager.appendMessage({
    ...fauxAssistantMessage("from elsewhere"),
    provider: "other",
    timestamp: Date.now() - 61 * MINUTE,
  });
  const { provider, id } = s.session.model!;
  manager.appendModelChange(provider, id);
  await s.start();
  await vi.waitFor(() => expect(s.recaps()).toHaveLength(1));
});

test("a shutdown stops the call", async () => {
  const held = hold();
  const s = await left({ recap: held.step });
  await s.start();
  await held.entered;
  await s.session.extensionRunner.emit({
    type: "session_shutdown",
    reason: "quit",
  });
  expect(s.options[0]?.signal?.aborted).toBe(true);
  expect(s.recaps()).toEqual([]);
});

test.each([
  ["a failed call", fauxAssistantMessage("", { stopReason: "error" })],
  ["a reply without both lines", fauxAssistantMessage("did: things")],
])("%s shows nothing and says nothing", async (_what, reply) => {
  const s = await left({ recap: () => reply });
  await s.start();
  await vi.waitFor(() => expect(s.calls()).toHaveLength(1));
  await s.session.prompt("on");
  expect(s.recaps()).toEqual([]);
  expect(s.notices).toEqual([]);
});

test.each([
  ["colour", {}],
  ["NO_COLOR", { NO_COLOR: "1" }],
  ["TERM=dumb", { TERM: "dumb" }],
])(
  "in %s, two lines that fit any width and carry no planted sequence",
  async (_tier, env) => {
    const s = await left();
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    for (const width of [1, 7, 20, 80]) {
      const lines = s.draw({ did: `${HOSTILE}\nmore`, next: HOSTILE }, width)!;
      expect(lines).toHaveLength(2);
      expectInert(lines, width);
    }
  },
);

test.each([
  undefined,
  "did: x",
  { did: "x" },
  { did: 1, next: 2 },
  { did: "  ", next: "x" },
])("a saved entry of shape %j draws nothing", async (data) => {
  const s = await left();
  expect(s.draw(data)).toBeUndefined();
});
