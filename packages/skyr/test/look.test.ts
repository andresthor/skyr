// An opened bar row: Enter on the highlight, the box it opens, and what the box reads for a shell
// and for a subagent.
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { visibleWidth } from "@earendil-works/pi-tui";
import { expect, onTestFinished, test, vi } from "vitest";
import { type BarRow, createBar, type Look } from "../src/chrome/bar.js";
import { openLook } from "../src/chrome/look.js";
import type { ShellSnapshot } from "../src/shells/store.js";
import { jobLook } from "../src/shells/view.js";
import { LEAD } from "../src/subagent/child/protocol.js";
import { runLook } from "../src/subagent/look.js";
import type { RunSnapshot } from "../src/subagent/store.js";
import { tailReader } from "../src/tail.js";
import type { Paint } from "../src/ui/palette.js";
import { panelHost } from "./panel-host.js";
import {
  call,
  expectInert,
  HOSTILE,
  hold,
  parentSession,
  plainTheme,
  router,
  scratchDir,
  script,
  widgetHost,
} from "./session.js";
import { CORPUS } from "./ui.js";
import { keybindings } from "./voice.js";

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";
const ESC = "\x1b";

const paint: Paint = { theme: plainTheme, mode: "color" };

function fakeTicks(): void {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

const tick = () => vi.advanceTimersByTime(1_000);

/** A box over a look whose lines, state and life the test sets. */
async function boxOver(o: { lines: string[]; running?: boolean }) {
  const host = panelHost({ rows: 8 });
  const state = { lines: o.lines, running: o.running ?? true, reads: 0 };
  const look: Look = {
    name: "npm run dev",
    state: () => (state.running ? "still running" : "exit 1"),
    running: () => state.running,
    lines: () => {
      state.reads += 1;
      return [...state.lines];
    },
  };
  const settled = openLook(host.ui, look, "off", () => {});
  const box = await host.opened;
  // A box left open keeps the shared clock, which the next test fakes
  onTestFinished(() => box.component.dispose());
  const body = () => box.lines(60).slice(1, -1);
  return { ...box, body, state, settled };
}

const numbered = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => `row ${from + i}`);

test("the box opens at the end and follows new lines once a second, however often it is drawn", async () => {
  fakeTicks();
  const d = await boxOver({ lines: numbered(0, 10) });
  expect(d.body()).toEqual(numbered(6, 10));
  d.state.lines = numbered(0, 12);
  d.body();
  d.body();
  expect(d.state.reads).toBe(1);
  tick();
  expect(d.body()).toEqual(numbered(8, 12));
});

test("scrolled up, the box holds still while lines arrive or drop off, and follows again at the end", async () => {
  fakeTicks();
  const d = await boxOver({ lines: numbered(0, 10) });
  d.body();
  d.press(UP, UP);
  expect(d.body()).toEqual(numbered(4, 8));
  d.state.lines = numbered(5, 20);
  tick();
  expect(d.body()).toEqual(numbered(4, 8));
  d.press(DOWN, DOWN);
  expect(d.body()).toEqual(numbered(16, 20));
  d.state.lines = numbered(5, 22);
  tick();
  expect(d.body()).toEqual(numbered(18, 22));
});

test.each([ESC, ENTER])(
  "%j closes the box and stops its clock",
  async (key) => {
    fakeTicks();
    const d = await boxOver({ lines: ["a"] });
    expect(vi.getTimerCount()).toBe(1);
    d.press(key);
    await d.settled;
    expect(vi.getTimerCount()).toBe(0);
  },
);

test("the box redraws each second while the row runs, shows how it ended, and then stops", async () => {
  fakeTicks();
  const d = await boxOver({ lines: ["last words"] });
  expect(d.lines(60)[0]).toContain("npm run dev · still running");
  d.state.running = false;
  tick();
  expect(vi.getTimerCount()).toBe(0);
  expect(d.lines(60)[0]).toContain("npm run dev · exit 1");
  expect(d.body()).toEqual(["last words"]);
});

test("a box disposed by a reload stops its clock", async () => {
  fakeTicks();
  const d = await boxOver({ lines: ["a"] });
  d.component.dispose();
  await d.settled;
  expect(vi.getTimerCount()).toBe(0);
});

test("a narrow title cuts the name before how the row stands", async () => {
  const d = await boxOver({ lines: [], running: false });
  expect(d.lines(20)[0]).toBe("── npm ru… · exit 1");
  expect(d.lines(14)[0]).toContain("exit 1");
});

const barRow = (id: string): BarRow => ({
  id,
  mark: "running",
  label: id,
  background: true,
  startedAt: 0,
});

/** A mounted bar over two rows that have something to show, and one source that has not. */
function barOf(o: { rows?: number } = {}) {
  const bar = createBar(() => true);
  const host = widgetHost();
  const box = vi.fn(async (_look: Look) => {});
  const notify = vi.fn();
  bar.start(
    {
      notify,
      setWidget: ((key: string, factory: (...args: unknown[]) => never) =>
        host.setWidget(key, (_tui, theme) =>
          factory(
            {
              requestRender: () => {},
              terminal: { rows: o.rows ?? 40, columns: 100 },
            },
            theme,
          ),
        )) as never,
    },
    box,
  );
  let rows = [barRow("a"), barRow("b")];
  let changed = () => {};
  let failed = (_row: BarRow) => {};
  const look = (row: BarRow): Look => ({
    name: row.id,
    state: () => "",
    running: () => false,
    lines: () => [],
  });
  bar.attach({
    tab: "agents",
    rows: () => rows,
    subscribe(onChange, onFailed) {
      changed = onChange;
      failed = onFailed;
      return () => {};
    },
    look,
  });
  const opened = () => box.mock.calls.map(([shown]) => shown.name);
  return {
    bar,
    opened,
    notify,
    box,
    fail(id: string) {
      rows = rows.filter((row) => row.id !== id);
      failed({ ...barRow(id), mark: "failed" });
    },
    drop(id: string) {
      rows = rows.filter((row) => row.id !== id);
      changed();
    },
  };
}

test("Enter is the bar's only with it open, listing and highlighting a row, even while the agent works", () => {
  const d = barOf();
  expect(d.bar.enter()).toBe(false);
  d.bar.toggle();
  expect(d.bar.enter()).toBe(false);
  d.bar.move(1);
  expect(d.bar.enter()).toBe(true);
  d.bar.close();
  expect(d.bar.enter()).toBe(false);
  expect(d.opened()).toEqual(["a"]);
});

test("Enter stays Pi's on a terminal too small to list the tab", () => {
  const d = barOf({ rows: 8 });
  d.bar.toggle();
  d.bar.move(1);
  expect(d.bar.enter()).toBe(false);
  expect(d.box).not.toHaveBeenCalled();
});

test("Enter opens a listed failed row, and after the highlighted row leaves, the one now there", () => {
  const d = barOf();
  d.bar.toggle();
  d.bar.move(1);
  d.fail("a");
  expect(d.bar.enter()).toBe(true);
  d.drop("b");
  d.bar.enter();
  expect(d.opened()).toEqual(["a", "a"]);
});

test("a box that fails to open is said once and never throws out of the key", async () => {
  const d = barOf();
  d.box.mockRejectedValue(new Error("tui gone"));
  d.bar.toggle();
  d.bar.move(1);
  expect(d.bar.enter()).toBe(true);
  await vi.waitFor(() => expect(d.notify).toHaveBeenCalledTimes(1));
  expect(d.notify.mock.calls[0]?.[0]).toContain("tui gone");
});

test("a file is read again only once it changes, and only its end from a whole line on", () => {
  const file = join(scratchDir("tail"), "log");
  const read = tailReader(file, 64 * 1024);
  expect(read()).toBeUndefined();
  writeFileSync(file, "one\n");
  const first = read();
  expect(first).toEqual({ text: "one\n", cut: false });
  expect(read()).toBe(first);
  appendFileSync(file, `${"x".repeat(99)}\n`.repeat(700));
  const tail = read();
  expect(tail?.cut).toBe(true);
  expect(tail?.text.length).toBe(655 * 100);
  rmSync(file);
  expect(read()).toBe(tail);
});

const WIDTHS = [20, 40, 80, 200];

function job(log: string, over: Partial<ShellSnapshot> = {}): ShellSnapshot {
  return {
    id: "3f2a91c0",
    command: "npm run dev",
    cwd: "/repo",
    log,
    startedAt: 0,
    status: "running",
    ...over,
  };
}

test("a shell's box says there is no output yet, then shows the log's end, and keeps it once the job ends", () => {
  const log = join(scratchDir("look"), "out.log");
  writeFileSync(log, "");
  let now = job(log);
  const look = jobLook(now, () => now);
  expect(look.lines(40, paint)).toEqual([" (no output yet)"]);
  writeFileSync(log, "  indented\n\n10%\r50%\r100%\r\na\tb\r\n\n");
  expect(look.lines(40, paint)).toEqual(["   indented", " ", " 100%", " a  b"]);
  now = job(log, { status: "failed", exitCode: 1, endedAt: 5 });
  rmSync(log);
  expect(look.state()).toBe("exit 1");
  expect(look.running()).toBe(false);
  expect(look.lines(40, paint)).toContain(" 100%");
});

test("hostile, wide and very long output stays inert within every width", () => {
  const log = join(scratchDir("look"), "out.log");
  writeFileSync(
    log,
    [HOSTILE, ...CORPUS, "\x1b]0;unterminated", "漢".repeat(30_000)].join("\n"),
  );
  const look = jobLook(job(log, { command: HOSTILE }), () => undefined);
  for (const width of WIDTHS) expectInert(look.lines(width, paint), width);
  expectInert([look.name], 200);
  for (const line of look.lines(80, paint)) expect(line).not.toMatch(/\p{Cc}/u);
});

const run: RunSnapshot = {
  id: "c1",
  description: "look around",
  status: "running",
  startedAt: 0,
  turns: 0,
  toolCalls: 0,
  tokens: 0,
};

const entry = (message: object) =>
  `${JSON.stringify({ type: "message", message })}\n`;
const asked = (text: string) =>
  entry({ role: "user", content: [{ type: "text", text }] });
const replied = (content: object[], stopReason = "toolUse") =>
  entry({ role: "assistant", content, stopReason });
const toolCall = (id: string, name: string, args: object) => ({
  type: "toolCall",
  id,
  name,
  arguments: args,
});
const returned = (toolCallId: string, isError = false) =>
  entry({ role: "toolResult", toolCallId, isError, content: [] });

function subagent(o: { live?: RunSnapshot | undefined; row?: BarRow } = {}) {
  const file = join(scratchDir("look"), "child.jsonl");
  const state = {
    live: "live" in o ? o.live : run,
    ended: undefined as RunSnapshot | undefined,
    file: undefined as never,
  };
  const look = runLook(o.row ?? barRow('"look around"'), {
    live: () => state.live,
    ended: () => state.ended,
    session: () => state,
  });
  const write = (text: string) => {
    writeFileSync(file, text);
    (state as { file: string }).file = file;
  };
  const text = (width = 60) =>
    look.lines(width, paint).map((line) => line.trimEnd());
  return { look, state, write, text, file };
}

test("a subagent's box shows its prompt, its calls marked by their results and its texts, past a torn last line", () => {
  const d = subagent();
  d.write(
    `${asked("Read the store\nand report")}${replied([
      { type: "text", text: "Looking.\nSecond line." },
      toolCall("1", "read", { path: "src/store.ts" }),
      toolCall("2", "bash", { command: "cd /x && pnpm test" }),
      toolCall("3", "grep", { pattern: "todo" }),
    ])}${returned("1")}${returned("2", true)}{"type":"message","mess`,
  );
  expect(d.text()).toEqual([
    " › Read the store and report",
    "",
    " Looking. Second line.",
    " ✓ read     src/store.ts",
    " × bash     pnpm test",
    ' • grep     "todo"',
  ]);
  expect(d.look.state()).toBe("running");
});

test("a child that ends while its box is open is titled by how the parent saw it end, and an unanswered call is marked stopped", () => {
  const d = subagent();
  d.write(asked("go") + replied([toolCall("1", "find", { pattern: "*.ts" })]));
  expect(d.look.state()).toBe("running");
  d.state.live = undefined;
  expect(d.text().at(-1)).toBe(" ■ find     *.ts");
  d.state.ended = { ...run, status: "failed", error: "429 rate limited" };
  expect(d.look.state()).toBe("failed: 429 rate limited");
  d.state.ended = { ...run, status: "aborted" };
  expect(d.look.state()).toBe("stopped");
  d.state.ended = { ...run, status: "done", error: "no answer" };
  expect(d.look.state()).toBe("failed: no answer");
  d.state.ended = { ...run, status: "done" };
  expect(d.look.state()).toBe("done");
});

test("only the latest reply's calls can be running: not those of an earlier run or a broken-off reply", () => {
  const d = subagent();
  const calls = () => d.text().filter((line) => line.includes("find"));
  d.write(
    asked("go") +
      replied([toolCall("1", "find", { pattern: "a" })]) +
      asked("again"),
  );
  expect(calls()).toEqual([" ■ find     a"]);
  appendFileSync(
    d.file,
    replied([toolCall("2", "find", { pattern: "b" })], "error") +
      replied([toolCall("3", "find", { pattern: "c" })]),
  );
  expect(calls()).toEqual([" ■ find     a", " ■ find     b", " • find     c"]);
});

test("before Pi writes the session the box says starting or queued, and with no session that nothing is saved", () => {
  const d = subagent();
  expect(d.text()).toEqual([" starting"]);
  d.state.live = { ...run, status: "queued", behind: '"writer"' };
  expect(d.text()).toEqual([' queued behind "writer"']);
  expect(d.look.state()).toBe("queued");
  const unsaved = runLook(barRow("x"), {
    live: () => run,
    ended: () => undefined,
    session: () => undefined,
  });
  expect(unsaved.lines(80, paint).join(" ")).toContain("--no-session");
});

test("a session longer than the tail still opens with its prompt", () => {
  const d = subagent();
  d.write(
    asked("the first job") +
      replied([{ type: "text", text: "word ".repeat(90) }]).repeat(5_000),
  );
  expect(d.text().slice(0, 2)).toEqual([
    " › the first job",
    " … earlier steps not shown",
  ]);
});

test("a message sent to the subagent shows as it was written, without the lead its model reads", () => {
  const d = subagent();
  const lead = (text: string) => `${LEAD}\n${text}`;
  d.write(
    asked("go") +
      asked(lead("use spaces")) +
      asked(`${lead("one")}\n\n${lead("two")}`),
  );
  expect(d.text().filter(Boolean)).toEqual([
    " › go",
    " › use spaces",
    " › one two",
  ]);
});

test("an unchanged session is not drawn again, and a changed one is", () => {
  const d = subagent();
  d.write(asked("go") + replied([toolCall("1", "ls", { path: "." })]));
  const before = d.look.lines(60, paint);
  expect(d.look.lines(60, paint)).toBe(before);
  appendFileSync(d.file, returned("1"));
  expect(d.text().at(-1)).toContain("✓ ls");
  d.state.live = undefined;
  expect(d.look.lines(60, paint)).not.toBe(before);
});

test("a call is named as its own transcript row names it", () => {
  const d = subagent();
  d.write(
    asked("go") +
      replied([
        toolCall("1", "read", { path: "a.ts", offset: 10, limit: 5 }),
        toolCall("2", "grep", { pattern: "x", path: "src", glob: "*.ts" }),
        toolCall("3", "edit", { path: "b.ts" }),
        toolCall("4", "read", {}),
      ]),
  );
  expect(d.text().slice(2)).toEqual([
    " • read     a.ts:10-14",
    ' • grep     "x" src (*.ts)',
    " • edit     b.ts",
    " • read",
  ]);
});

test("steps before a few large results still show", () => {
  const d = subagent();
  const large = (id: string) =>
    replied([toolCall(id, "read", { path: `${id}.ts` })]) +
    entry({
      role: "toolResult",
      toolCallId: id,
      isError: false,
      content: [{ type: "text", text: "z".repeat(50_000) }],
    });
  d.write(asked("go") + large("a") + large("b") + large("c"));
  expect(d.text()).toEqual([
    " › go",
    "",
    " ✓ read     a.ts",
    " ✓ read     b.ts",
    " ✓ read     c.ts",
  ]);
});

test("a prompt the tail still holds is shown once", () => {
  const d = subagent();
  const header = `${JSON.stringify({ type: "session", pad: "x".repeat(40_000) })}\n`;
  const long = replied([
    { type: "text", text: "y".repeat(2 * 1024 * 1024 - 20_000) },
  ]);
  d.write(header + asked("the first job") + long);
  expect(d.text().slice(0, 2)).toEqual([" › the first job", ""]);
  expect(d.text().join("")).not.toContain("earlier");
});

test("hostile and wide text in a child's session stays inert within every width", () => {
  const d = subagent({ row: barRow("x") });
  const nasty = [HOSTILE, ...CORPUS].join("\n");
  d.write(
    asked(nasty.repeat(20)) +
      replied([
        { type: "text", text: nasty },
        toolCall("1", "read", { path: nasty }),
        toolCall("2", HOSTILE, { any: nasty }),
        toolCall("3", "web_fetch", { url: nasty }),
        toolCall("4", "bash", { command: nasty }),
        toolCall("5", "grep", { pattern: nasty, path: nasty }),
        toolCall("6", "find", { pattern: nasty, path: nasty }),
        toolCall("7", "web_search", { query: nasty }),
      ]),
  );
  for (const width of [...WIDTHS, 21, 44])
    expectInert(d.look.lines(width, paint), width);
  for (const line of d.look.lines(80, paint))
    expect(line).not.toMatch(/\p{Cc}/u);
});

/** A terminal session whose editor the test types into and whose boxes it reads. */
async function terminal(
  respond: Parameters<typeof parentSession>[0]["respond"],
) {
  const boxes = panelHost();
  let factory: ((...args: unknown[]) => Editor) | undefined;
  interface Editor {
    focused: boolean;
    handleInput(data: string): void;
  }
  const parent = await parentSession({
    mode: "tui",
    respond,
    ui: {
      custom: boxes.ui.custom,
      getEditorComponent: () => factory as never,
      setEditorComponent: (next) => {
        factory = next as never;
      },
    },
  });
  const editor = () => {
    const built = factory?.(
      { terminal: { rows: 40 }, requestRender: () => {} },
      { borderColor: (s: string) => s, selectList: {} },
      keybindings(),
    );
    if (!built) throw new Error("no editor");
    built.focused = true;
    return built;
  };
  return { parent, boxes, editor };
}

test("Enter on a highlighted subagent opens its prompt and steps, and the box says when it is done", async () => {
  const held = hold();
  let turns = 0;
  const { parent, boxes, editor } = await terminal(
    router([call({ prompt: "survey the tests" })], (context, ...rest) => {
      turns += 1;
      return turns === 1
        ? fauxAssistantMessage([fauxToolCall("ls", { path: "." })])
        : held.step(context, ...rest);
    }),
  );
  const prompted = parent.session.prompt("go");
  await held.entered;
  await parent.session.prompt("/subagents");
  const keys = editor();
  keys.handleInput(DOWN);
  keys.handleInput(ENTER);
  const box = await boxes.opened;
  expect(box.text(80)).toContain("running");
  expect(box.text(80)).toContain("› survey the tests");
  expect(box.text(80)).toContain("✓ ls");
  held.release();
  await prompted;
  expect(box.lines(80)[0]).toContain('"run survey the tests" · done');
  box.press(ESC);
});

test("Enter on a highlighted shell opens the end of its log", async () => {
  const gate = join(scratchDir("gate"), "go");
  const { parent, boxes, editor } = await terminal(
    script(
      fauxAssistantMessage([
        fauxToolCall("bash", {
          command: `echo listening on 3000; while [ ! -e ${gate} ]; do sleep 0.05; done`,
          background: true,
        }),
      ]),
    ),
  );
  await parent.session.prompt("go");
  await parent.session.prompt("/shells");
  const keys = editor();
  keys.handleInput(DOWN);
  keys.handleInput(ENTER);
  const box = await boxes.opened;
  await vi.waitFor(() => expect(box.text(80)).toContain("listening on 3000"), {
    timeout: 5_000,
  });
  expect(box.lines(80)[0]).toContain("still running");
  writeFileSync(gate, "");
  await vi.waitFor(() => expect(box.lines(80)[0]).toContain("exit 0"), {
    timeout: 5_000,
  });
  box.press(ESC);
  for (const line of box.component.render(20))
    expect(visibleWidth(line)).toBeLessThanOrEqual(20);
});
