/** `/context` through the registered command, on Pi's own session over a faux model. */
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  type BuildSystemPromptOptions,
  defineTool,
  type ExtensionAPI,
  initTheme,
  type Skill,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { beforeAll, expect, test, vi } from "vitest";
import { registerContext } from "../src/context/index.js";
import { panelHost } from "./panel-host.js";
import {
  expectInert,
  HOSTILE,
  hold,
  parentSession,
  textOf,
} from "./session.js";
import { CORPUS, WIDTHS_SWEEP } from "./ui.js";

const ESC = "\x1b";
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

beforeAll(() => initTheme("dark"));

const FILE_TEXT = "Always answer in the plural. ".repeat(40);
const SKILL_TEXT = "Use when the pelicans are restless. ".repeat(10);

/** A context file and a skill in the system prompt, put there by an extension as a user's would be. */
const loaded =
  (path: string) =>
  (pi: ExtensionAPI): void => {
    pi.on("before_agent_start", (event) => {
      const options: BuildSystemPromptOptions = event.systemPromptOptions;
      options.contextFiles = [{ path, content: FILE_TEXT }];
      options.skills = [
        {
          name: "pelicans",
          description: SKILL_TEXT,
          filePath: "/skills/pelicans/SKILL.md",
          disableModelInvocation: false,
        } as Skill,
      ];
    });
  };

const look = (name: string, output: string) =>
  defineTool({
    name,
    label: name,
    description: `${name} looks`,
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text", text: output }], details: {} };
    },
  });

/** The chat calls each of `calls` once, then answers "done". */
async function session(
  calls: string[] = [],
  o: Partial<Parameters<typeof parentSession>[0]> = {},
) {
  const host = panelHost({ rows: 200 });
  let n = 0;
  const parent = await parentSession({
    respond: () =>
      n++ === 0 && calls.length > 0
        ? fauxAssistantMessage(
            calls.map((name, i) => fauxToolCall(name, {}, { id: `c${i}` })),
          )
        : fauxAssistantMessage("done"),
    mode: "tui",
    ui: host.ui,
    ...o,
  });
  const open = async () => {
    const settled = parent.session.prompt("/context");
    return { ...(await host.opened), settled };
  };
  return { ...parent, open };
}

const number = (text: string) => Number(text.replaceAll(",", ""));

/** Each table row's name and token count, as drawn. */
function rows(lines: string[]) {
  return lines.flatMap((line) => {
    const found = /^ ( *)(\S.*?) +~?([\d,]+) +[\d.]+%/.exec(line);
    return found
      ? [{ child: found[1] !== "", name: found[2]!, tokens: number(found[3]!) }]
      : [];
  });
}

function shown(box: { lines(width?: number): string[] }) {
  const lines = box.lines(100);
  const all = rows(lines);
  const top = all.filter((row) => !row.child);
  const [, total, window] =
    /^ ([\d,]+) of ([\d,]+) tokens/.exec(lines[1] ?? "") ?? [];
  const tokens = (name: string) =>
    all.find((row) => row.name === name)?.tokens ?? 0;
  const childrenOf = (name: string) => {
    const from = all.findIndex((row) => row.name === name) + 1;
    const to = all.findIndex((row, i) => i >= from && !row.child);
    return all.slice(from, to);
  };
  return {
    lines,
    top,
    tokens,
    childrenOf,
    total: total === undefined ? undefined : number(total),
    window: window === undefined ? undefined : number(window),
  };
}

const sumOf = (list: { tokens: number }[]) =>
  list.reduce((all, row) => all + row.tokens, 0);

test("the parts and other add up to Pi's total as shown, and the top line has the free space", async () => {
  const s = await session(["peek", "gaze"], {
    customTools: [
      look("peek", "a".repeat(400)),
      look("gaze", "b".repeat(4000)),
    ],
  });
  await s.session.prompt("go");
  const box = await s.open();
  const view = shown(box);

  expect(view.total).toBe(s.session.getContextUsage()?.tokens);
  expect(view.window).toBe(128_000);
  expect(view.top.map((row) => row.name)).toContain("other");
  expect(sumOf(view.top)).toBe(view.total);
  const free = 128_000 - view.total!;
  expect(view.lines[1]).toContain(`${free.toLocaleString("en-US")} free`);
  expect(view.childrenOf("tool results")).toEqual([
    { child: true, name: "gaze", tokens: 1000 },
    { child: true, name: "peek", tokens: 100 },
  ]);
  expect(view.tokens("tool results")).toBe(1100);
  box.press(ESC);
  await box.settled;
});

test("context files and skills are counted once, not again in the system prompt", async () => {
  const s = await session([], {
    extensions: [loaded("/repo/AGENTS.md")],
  });
  await s.session.prompt("go");
  const box = await s.open();
  const view = shown(box);

  const [system] = s.requests[0]!.messages;
  if (system?.role !== "system") throw new Error("no system message was sent");
  const sent =
    textOf(system).length +
    Object.values(system.sections ?? {}).join("").length +
    JSON.stringify(system.toolsAdded).length;
  const head =
    view.tokens("system prompt") +
    view.tokens("tools") +
    view.tokens("context files") +
    view.tokens("skills");
  expect(head).toBe(Math.ceil(sent / 4));
  expect(view.tokens("/repo/AGENTS.md")).toBeGreaterThan(FILE_TEXT.length / 4);
  expect(view.tokens("context files")).toBe(view.tokens("/repo/AGENTS.md"));
  expect(view.tokens("skills")).toBeGreaterThan(SKILL_TEXT.length / 4);
  box.press(ESC);
  await box.settled;
});

test("an empty session shows what would be sent, and says the total is unknown", async () => {
  const s = await session();
  const box = await s.open();
  const view = shown(box);

  expect(view.lines.join("\n")).toContain("Total unknown until the next reply");
  expect(view.top.map((row) => row.name)).toEqual(["system prompt", "tools"]);
  expect(view.tokens("system prompt")).toBeGreaterThan(100);
  expect(view.tokens("tools")).toBeGreaterThan(100);
  expect(s.requests).toEqual([]);
  box.press(ESC);
  await box.settled;
});

test("right after a compaction the total is unknown and the summary is a part", async () => {
  const s = await session();
  await s.session.prompt("go");
  const first = s.session.sessionManager
    .getBranch()
    .find((e) => e.type === "message" && e.message.role === "user");
  s.session.sessionManager.appendCompaction("S".repeat(800), first!.id, 5000);
  const box = await s.open();
  const view = shown(box);

  expect(view.total).toBeUndefined();
  expect(view.lines.join("\n")).toContain("Total unknown until the next reply");
  expect(view.tokens("compaction summary")).toBe(200);
  expect(view.top.map((row) => row.name)).not.toContain("other");
  expect(view.lines.join("\n")).not.toContain(" free");
  box.press(ESC);
  await box.settled;
});

test("an answer stopped with Esc is not counted, since no request carries it", async () => {
  const s = await session();
  await s.session.prompt("go");
  s.session.sessionManager.appendMessage(
    fauxAssistantMessage("x".repeat(4_000), { stopReason: "aborted" }),
  );
  const box = await s.open();
  // "done" alone, at four characters a token
  expect(shown(box).tokens("answers")).toBe(1);
  box.press(ESC);
  await box.settled;
});

test("estimates above the total are said plainly, with no other", async () => {
  const s = await session();
  await s.session.prompt("go");
  // A reply that reports a tiny prompt puts Pi's total far below any estimate
  const small = fauxAssistantMessage("ok");
  s.session.sessionManager.appendMessage({
    ...small,
    usage: { ...small.usage, totalTokens: 10 },
  });
  const box = await s.open();
  const view = shown(box);

  expect(view.total).toBe(10);
  const estimated = sumOf(view.top);
  expect(view.top.map((row) => row.name)).not.toContain("other");
  expect(view.lines.join(" ").replace(/\s+/g, " ")).toContain(
    `The estimates come to ${estimated.toLocaleString("en-US")}, ${(estimated - 10).toLocaleString("en-US")} more than the total`,
  );
  box.press(ESC);
  await box.settled;
});

test("images are their own part, apart from the text they came with", async () => {
  const s = await session();
  await s.session.prompt("four", {
    images: [{ type: "image", data: PIXEL, mimeType: "image/png" }],
  });
  const box = await s.open();
  const view = shown(box);
  expect(view.tokens("images")).toBe(1200);
  expect(view.tokens("your messages")).toBeLessThan(100);
  box.press(ESC);
  await box.settled;
});

test("it opens while the agent runs, and the run goes on", async () => {
  const held = hold();
  const s = await session([], { respond: held.step });
  const run = s.session.prompt("go");
  await held.entered;
  const box = await s.open();
  expect(shown(box).tokens("your messages")).toBe(1);
  box.press(ESC);
  await box.settled;
  expect(s.session.isStreaming).toBe(true);
  held.release();
  await run;
});

test("a file under the cwd or home is shortened, and a narrow pane keeps its end and the numbers", async () => {
  vi.stubEnv("HOME", "/home/someone");
  const s = await session([], {
    extensions: [
      loaded("/home/someone/a/rather/long/way/down/to/the/AGENTS.md"),
    ],
  });
  await s.session.prompt("go");
  const box = await s.open();
  expect(box.text(100)).toContain("~/a/rather/long/way/down/to/the/AGENTS.md");
  const narrow = box.lines(40).find((line) => line.includes("AGENTS.md"));
  const amount = shown(box).tokens("context files").toLocaleString("en-US");
  expect(narrow).toContain("…");
  expect(narrow).toContain(`~${amount}`);
  box.press(ESC);
  await box.settled;
  vi.unstubAllEnvs();
});

test("a path under the cwd is relative to it", async () => {
  let cwd = "";
  const s = await session([], {
    extensions: [
      (pi) => {
        pi.on("before_agent_start", (event, ctx) => {
          cwd = ctx.cwd;
          event.systemPromptOptions.contextFiles = [
            { path: `${ctx.cwd}/docs/AGENTS.md`, content: FILE_TEXT },
          ];
        });
      },
    ],
  });
  await s.session.prompt("go");
  const box = await s.open();
  expect(box.text(100)).toContain("  docs/AGENTS.md");
  expect(box.text(100)).not.toContain(cwd);
  box.press(ESC);
  await box.settled;
});

test("hostile paths and tool names stay inert, within every width", async () => {
  const name = `${HOSTILE} tool`;
  const s = await session([name], {
    customTools: [look(name, "out")],
    extensions: [loaded(`/${CORPUS.join("/").replace(/\n/g, "")}${HOSTILE}`)],
  });
  await s.session.prompt("go");
  const box = await s.open();
  for (const width of WIDTHS_SWEEP)
    expectInert(box.component.render(width), width);
  box.press(ESC);
  await box.settled;
});

test("without the terminal UI, or without a model, it only warns", async () => {
  let handler!: Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
  registerContext({
    registerCommand: (_name: string, command: { handler: typeof handler }) => {
      handler = command.handler;
    },
  } as unknown as ExtensionAPI);
  const notify = vi.fn();
  await handler("", { mode: "rpc", ui: { notify } } as never);
  await handler("", {
    mode: "tui",
    ui: { notify },
    getContextUsage: () => undefined,
  } as never);
  expect(notify.mock.calls).toEqual([
    ["context: needs the terminal UI; run it in interactive pi", "warning"],
    [
      "context: no model with a known context window; pick one with /model",
      "warning",
    ],
  ]);
});
