/** `/btw` through the registered command and real keys, on Pi's own session over a faux model. */
import {
  createAssistantMessageEventStream,
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
  initTheme,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { beforeAll, expect, test, vi } from "vitest";
import { registerBtw } from "../src/btw/index.js";
import { sideCall } from "../src/side-call.js";
import { panelHost } from "./panel-host.js";
import {
  expectInert,
  HOSTILE,
  hold,
  parentSession,
  textOf,
} from "./session.js";
import { CORPUS, WIDTHS_SWEEP } from "./ui.js";

const copied = vi.hoisted(() => vi.fn(async (_text: string) => {}));
vi.mock("../src/pi.js", () => ({
  loadPi: async () => ({
    ...(await import("@earendil-works/pi-coding-agent")),
    copyToClipboard: copied,
  }),
}));

const ESC = "\x1b";
const ENTER = "\r";
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

beforeAll(() => initTheme("dark"));

const isSide = (context: TranscriptContext) => {
  const last = context.messages.at(-1);
  return last !== undefined && textOf(last).startsWith("[A side question");
};

/** The chat answers "done"; side questions get `side`, in order. */
function answering(...side: FauxResponseFactory[]): FauxResponseFactory {
  let n = 0;
  return (context, ...rest) => {
    if (!isSide(context)) return fauxAssistantMessage("done");
    const step = side[n++];
    return step
      ? step(context, ...rest)
      : fauxAssistantMessage("The amount left.");
  };
}

async function session(
  respond: FauxResponseFactory,
  o: Partial<Parameters<typeof parentSession>[0]> = {},
  rows?: number,
) {
  const host = panelHost({ rows });
  const parent = await parentSession({
    respond,
    mode: "tui",
    ui: host.ui,
    ...o,
  });
  /** Runs `/btw` and hands back the box it opened; `settled` resolves once it closes. */
  const ask = async (question: string) => {
    const settled = parent.session.prompt(`/btw ${question}`);
    return { ...(await host.opened), settled };
  };
  return { ...parent, ask };
}

test("a side question leaves only its usage in the session, and the chat never sends it", async () => {
  const s = await session(answering());
  await s.session.prompt("go");
  const before = s.session.sessionManager.getEntries().length;
  const box = await s.ask("what does take() return?");
  await box.shows("f follow up");
  box.press(ESC);
  await box.settled;

  const added = s.session.sessionManager.getEntries().slice(before);
  expect(added).toMatchObject([{ type: "usage", kind: "btw" }]);
  await s.session.prompt("on");
  const next = JSON.stringify(s.requests.at(-1)?.messages);
  expect(next).not.toContain("take()");
  expect(next).not.toContain("The amount left.");
});

test("the side request starts with exactly the messages of the chat's last request", async () => {
  const s = await session(answering());
  await s.session.prompt("go");
  const box = await s.ask("why?");
  await box.shows("f follow up");

  const [chat, side] = s.requests;
  expect(side?.messages.slice(0, chat?.messages.length)).toEqual(
    chat?.messages,
  );
  expect(side?.messages.slice(chat?.messages.length)).toMatchObject([
    { role: "assistant" },
    { role: "user" },
  ]);
  expect(textOf(side!.messages.at(-1)!)).toMatch(/\n\nwhy\?$/);
  box.press(ESC);
  await box.settled;
});

test("before anything was asked, the request leads with the system prompt", async () => {
  const s = await session(answering());
  const box = await s.ask("why?");
  await box.shows("f follow up");
  expect(s.requests[0]?.messages.map((m) => m.role)).toEqual([
    "system",
    "user",
  ]);
  expect(textOf(s.requests[0]!.messages[0]!)).toBe(s.session.systemPrompt);
  box.press(ESC);
  await box.settled;
});

test("during a running tool call it is told the call is still running, and Esc stops only the side call", async () => {
  let started!: () => void;
  let finish!: () => void;
  const running = new Promise<void>((r) => {
    started = r;
  });
  const done = new Promise<void>((r) => {
    finish = r;
  });
  const wait = defineTool({
    name: "wait",
    label: "Wait",
    description: "waits",
    parameters: Type.Object({}),
    async execute() {
      started();
      await done;
      return { content: [{ type: "text", text: "waited" }], details: {} };
    },
  });
  const side = hold();
  let signal: AbortSignal | undefined;
  let chatTurns = 0;
  const s = await session(
    (context, options, ...rest) => {
      if (isSide(context)) {
        signal = options?.signal;
        return side.step(context, options, ...rest);
      }
      return chatTurns++ === 0
        ? fauxAssistantMessage(fauxToolCall("wait", {}, { id: "w1" }))
        : fauxAssistantMessage("finished");
    },
    { customTools: [wait] },
  );
  const run = s.session.prompt("go");
  await running;
  const box = await s.ask("why?");
  await side.entered;

  const sent = s.requests[1]!.messages;
  expect(sent.slice(-3)).toMatchObject([
    { role: "assistant" },
    { role: "toolResult", toolCallId: "w1", isError: false },
    { role: "user" },
  ]);
  expect(textOf(sent.at(-2)!)).toContain("still running");
  expect(box.text()).toContain("answering…");

  box.press(ESC);
  await box.settled;
  expect(signal?.aborted).toBe(true);
  expect(s.session.isStreaming).toBe(true);
  finish();
  await run;
  expect(s.session.messages.at(-1)).toMatchObject({
    role: "assistant",
    stopReason: "stop",
  });
});

test("a call that ended beside a running one is sent with its result, the running one with its output so far", async () => {
  let ended!: () => void;
  let finish!: () => void;
  const quickEnded = new Promise<void>((r) => {
    ended = r;
  });
  const done = new Promise<void>((r) => {
    finish = r;
  });
  const text = (t: string) => ({
    content: [{ type: "text" as const, text: t }],
    details: {},
  });
  const tool = (
    name: string,
    execute: Parameters<typeof defineTool>[0]["execute"],
  ) =>
    defineTool({
      name,
      label: name,
      description: name,
      parameters: Type.Object({}),
      execute,
    });
  let chatTurns = 0;
  const s = await session(
    (context) => {
      if (isSide(context)) return fauxAssistantMessage("yes");
      return chatTurns++ === 0
        ? fauxAssistantMessage([
            fauxToolCall("slow", {}, { id: "slow1" }),
            fauxToolCall("quick", {}, { id: "quick1" }),
          ])
        : fauxAssistantMessage("finished");
    },
    {
      customTools: [
        tool("slow", async (_id, _params, _signal, onUpdate) => {
          onUpdate?.(text("round 3"));
          await done;
          return text("passed");
        }),
        tool("quick", async () => text("the file")),
      ],
      extensions: [
        (pi) => {
          pi.on("tool_execution_end", (e) => {
            if (e.toolName === "quick") ended();
          });
        },
      ],
    },
  );
  const run = s.session.prompt("go");
  await quickEnded;
  const box = await s.ask("how far?");
  await box.shows("f follow up");
  const [slow, quick] = s.requests[1]!.messages.slice(-3);
  expect(slow).toMatchObject({ role: "toolResult", toolCallId: "slow1" });
  expect(textOf(slow!)).toContain("still running");
  expect(textOf(slow!)).toContain("round 3");
  expect(quick).toMatchObject({ role: "toolResult", toolCallId: "quick1" });
  expect(textOf(quick!)).toBe("the file");
  finish();
  await run;

  // Once saved, the results are the session's and are sent once
  box.press("f", ..."and now?", ENTER);
  await vi.waitUntil(() => isSide(s.requests.at(-1)!));
  await box.shows("f follow up");
  const sent = s.requests.at(-1)!.messages;
  const results = sent.filter((m) => m.role === "toolResult");
  expect(results.map(textOf)).toEqual(["passed", "the file"]);
  box.press(ESC);
  await box.settled;
});

test("a call queued behind a running one is not said to be running", async () => {
  let started!: () => void;
  let finish!: () => void;
  const running = new Promise<void>((r) => {
    started = r;
  });
  const done = new Promise<void>((r) => {
    finish = r;
  });
  const queue = defineTool({
    name: "queue",
    label: "queue",
    description: "one at a time",
    parameters: Type.Object({}),
    executionMode: "sequential",
    async execute() {
      started();
      await done;
      return { content: [{ type: "text", text: "ok" }], details: {} };
    },
  });
  let chatTurns = 0;
  const s = await session(
    (context) => {
      if (isSide(context)) return fauxAssistantMessage("yes");
      return chatTurns++ === 0
        ? fauxAssistantMessage([
            fauxToolCall("queue", {}, { id: "q1" }),
            fauxToolCall("queue", {}, { id: "q2" }),
          ])
        : fauxAssistantMessage("finished");
    },
    { customTools: [queue] },
  );
  const run = s.session.prompt("go");
  await running;
  const box = await s.ask("where are you?");
  await box.shows("f follow up");
  const [first, second] = s.requests[1]!.messages.slice(-3);
  expect(textOf(first!)).toContain("still running");
  expect(textOf(second!)).toContain("has not started");
  box.press(ESC);
  await box.settled;
  finish();
  await run;
});

test("a call a killed session left without a result is not said to be running", async () => {
  const s = await session(answering());
  await s.session.prompt("go");
  s.session.sessionManager.appendMessage(
    fauxAssistantMessage(fauxToolCall("bash", {}, { id: "lost" }), {
      stopReason: "toolUse",
    }),
  );
  const box = await s.ask("did it finish?");
  await box.shows("f follow up");
  const sent = s.requests.at(-1)!.messages;
  expect(sent.map(textOf)).not.toContainEqual(
    expect.stringContaining("[This call is still running"),
  );
  box.press(ESC);
  await box.settled;
});

test("a theme change redraws an answer in the new theme's colours", async () => {
  const s = await session(
    answering(() => fauxAssistantMessage("Call `take()` once.")),
  );
  const box = await s.ask("how?");
  await box.shows("f follow up");
  const line = () => box.component.render(60).find((l) => l.includes("take()"));
  const dark = line();
  try {
    initTheme("light");
    box.component.invalidate();
    expect(line()).not.toBe(dark);
  } finally {
    initTheme("dark");
  }
  box.press(ESC);
  await box.settled;
});

test("a follow-up is sent the earlier question and its reply", async () => {
  const s = await session(answering());
  const box = await s.ask("first?");
  await box.shows("f follow up");
  expect(box.text()).toContain("f follow up · c copy · escape close");
  box.press("f", ..."second?", ENTER);
  await vi.waitUntil(() => s.requests.length === 2);
  await box.shows("f follow up");

  const roles = s.requests[1]!.messages.map((m) => m.role);
  expect(roles).toEqual(["system", "user", "assistant", "user"]);
  expect(textOf(s.requests[1]!.messages[1]!)).toContain("first?");
  expect(textOf(s.requests[1]!.messages[2]!)).toBe("The amount left.");
  expect(box.text().indexOf("first?")).toBeLessThan(
    box.text().indexOf("second?"),
  );
  box.press(ESC);
  await box.settled;
});

test("a new question is brought to the top once its answer is long enough", async () => {
  const long = () =>
    fauxAssistantMessage(
      Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n\n"),
    );
  const s = await session(answering(long, long), {}, 16);
  const box = await s.ask("first?");
  await box.shows("f follow up");
  expect(box.lines()[1]).toBe(" first?");
  box.press("f");
  expect(box.text()).toContain("ask a side question");
  box.press(..."second?", ENTER);
  await box.shows("f follow up");
  expect(box.lines()[1]).toBe(" second?");
  box.press(ESC);
  await box.settled;
});

test("Esc leaves the input line, not the box", async () => {
  const s = await session(answering());
  const box = await s.ask("");
  expect(box.text()).toContain("ask a side question");
  expect(box.text()).toContain("enter ask · escape back");
  box.press("f", "c", ESC);
  expect(box.text()).toContain("f ask · escape close");
  box.press(ESC);
  await box.settled;
  expect(s.requests).toEqual([]);
});

test("a failed call shows why in the box, and f still asks", async () => {
  const s = await session(
    answering(() =>
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "overloaded",
      }),
    ),
  );
  const box = await s.ask("why?");
  await box.shows("the model call failed: overloaded");
  expect(box.text()).not.toContain("c copy");
  box.press("f", ..."again", ENTER);
  await box.shows("f follow up");
  // The failed question is not sent again as history
  expect(s.requests[1]!.messages.map((m) => m.role)).toEqual([
    "system",
    "user",
  ]);
  box.press(ESC);
  await box.settled;
});

test("a reply with a stray tool call keeps its text; only a tool call says to ask the agent", async () => {
  const call = fauxToolCall("bash", { command: "ls" });
  const s = await session(
    answering(
      () =>
        fauxAssistantMessage([{ type: "text", text: "Three files." }, call], {
          stopReason: "toolUse",
        }),
      () => fauxAssistantMessage(call, { stopReason: "toolUse" }),
    ),
  );
  const box = await s.ask("how many?");
  await box.shows("f follow up");
  expect(box.text()).toContain("Three files.");
  box.press("f", ..."list them", ENTER);
  await box.shows("called a tool instead of answering");
  box.press(ESC);
  await box.settled;
});

test("c copies the latest answer and says so, or says why not in a notice", async () => {
  const s = await session(answering());
  const box = await s.ask("why?");
  await box.shows("f follow up");
  copied.mockRejectedValueOnce(new Error("no clipboard"));
  box.press("c");
  await vi.waitUntil(() => s.notices.length > 0);
  expect(s.notices).toEqual(["btw: could not copy: no clipboard"]);
  box.press("c");
  await box.shows("copied");
  expect(copied).toHaveBeenLastCalledWith("The amount left.");
  box.press(ESC);
  await box.settled;
});

test("a hostile question and answer stay inert at every width", async () => {
  const s = await session(
    answering(() =>
      fauxAssistantMessage([HOSTILE, ...CORPUS].join("\n\n") || "x"),
    ),
  );
  const box = await s.ask(HOSTILE);
  await box.shows("f follow up");
  for (const width of WIDTHS_SWEEP)
    expectInert(box.component.render(width), width);
  box.press(ESC);
  await box.settled;
});

test("with the user's images blocked, the question sends none", async () => {
  const s = await session(answering());
  await s.session.prompt("go", {
    images: [{ type: "image", data: PIXEL, mimeType: "image/png" }],
  });
  s.session.settingsManager.setBlockImages(true);
  const box = await s.ask("why?");
  await box.shows("f follow up");
  const sent = JSON.stringify(s.requests[1]?.messages);
  expect(sent).not.toContain(PIXEL);
  expect(sent).toContain("Image reading is disabled.");
  box.press(ESC);
  await box.settled;
});

test("without the terminal UI, or without a model, it only warns", async () => {
  let handler!: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
  registerBtw({
    on: () => {},
    registerCommand: (_name: string, command: { handler: typeof handler }) => {
      handler = command.handler;
    },
  } as unknown as ExtensionAPI);
  const notify = vi.fn();
  await handler("why?", { mode: "rpc", ui: { notify } } as never);
  await handler("why?", { mode: "tui", ui: { notify } } as never);
  expect(notify.mock.calls).toEqual([
    ["btw: needs the terminal UI; ask in the chat instead", "warning"],
    ["btw: no model selected; pick one with /model", "warning"],
  ]);
});

/** A `sideCall` against a model of `api`, on a Pi with or without `appendUsage`. */
async function called(
  api: string,
  appendUsage?: ExtensionAPI["appendUsage"],
  baseUrl = "https://api.anthropic.com",
  thinkingLevelMap?: Record<string, string | null>,
) {
  const reply = {
    ...fauxAssistantMessage("yes"),
    usage: { ...fauxAssistantMessage("").usage, totalTokens: 5 },
  };
  const streamSimple = vi.fn(
    (_model: unknown, _context: unknown, _options: { sessionId: string }) => {
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "stop", message: reply });
      return stream;
    },
  );
  const ctx = {
    model: { api, baseUrl, thinkingLevelMap },
    modelRegistry: { streamSimple },
    sessionManager: { getSessionId: () => "s1" },
  } as unknown as ExtensionContext;
  const { text } = await sideCall(
    {
      appendUsage,
      getSettings: () => ({
        transport: "sse",
        httpIdleTimeoutMs: "disabled",
        thinkingBudgets: { low: 512 },
        retry: { provider: { maxRetries: 4 } },
      }),
    } as unknown as ExtensionAPI,
    ctx,
    {
      kind: "btw",
      messages: [],
      thinking: "off",
      maxTokens: 4_000,
      signal: new AbortController().signal,
      onText: () => {},
    },
  );
  return { text, options: streamSimple.mock.calls[0]?.[2] };
}

test.each([
  ["openai-completions", "s1"],
  ["openai-responses", "s1"],
  ["azure-openai-responses", "s1"],
  ["mistral-conversations", "s1"],
  ["anthropic-messages", "s1:btw"],
  ["openai-codex-responses", "s1:btw"],
  ["google-generative-ai", "s1:btw"],
])("a %s call goes under session id %s", async (api, sessionId) => {
  const { options } = await called(api);
  expect(options).toMatchObject({ sessionId });
  expect(options).not.toHaveProperty("reasoning");
});

test("an anthropic-messages gateway without threads gets the chat's id, which routes to its cache", async () => {
  const { options } = await called(
    "anthropic-messages",
    undefined,
    "https://api.fireworks.ai/inference",
  );
  expect(options).toMatchObject({ sessionId: "s1" });
});

test("on a model that always reasons, off asks for the least, and the reply is capped", async () => {
  const { options } = await called("anthropic-messages", undefined, undefined, {
    off: null,
  });
  expect(options).toMatchObject({ reasoning: "minimal", maxTokens: 4_000 });
});

test("a side call carries the user's request settings, as the chat's requests do", async () => {
  const { options } = await called("openai-codex-responses");
  expect(options).toMatchObject({
    transport: "sse",
    thinkingBudgets: { low: 512 },
    maxRetries: 4,
    timeoutMs: 2_147_483_647,
  });
});

test("on a Pi with no appendUsage, or one whose session has gone, it still answers", async () => {
  expect((await called("anthropic-messages")).text).toBe("yes");
  const stale = () => {
    throw new Error("stale");
  };
  expect((await called("anthropic-messages", stale)).text).toBe("yes");
});
