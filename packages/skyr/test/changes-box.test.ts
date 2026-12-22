// The `/changes` box by its keys and frames, over made-up files and diffs.
import { initTheme, renderDiff } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { type ChangesSource, openChangesBox } from "../src/changes/box.js";
import { panelHost } from "./panel-host.js";
import { expectInert, HOSTILE } from "./session.js";
import { CORPUS, WIDTHS_SWEEP } from "./ui.js";

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const PAGE_DOWN = "\x1b[6~";
const PAGE_UP = "\x1b[5~";
const ENTER = "\r";
const ESC = "\x1b";

beforeEach(() => {
  vi.stubEnv("TERM", "xterm");
  vi.stubEnv("NO_COLOR", "");
  return () => {
    vi.unstubAllEnvs();
  };
});

type File = ChangesSource["files"][number];
const state = { mode: "100644", oid: "1" };
const file = (path: string, o: Partial<File> = {}): File => ({
  path,
  before: state,
  after: { ...state, oid: "2" },
  by: "agent",
  added: 3,
  removed: 1,
  ...o,
});
const FILES = [
  file("README.md", { by: "others" }),
  file("built.js", { by: "git" }),
  file("new.js", { before: null, added: 2, removed: 0 }),
  file("old.js", { after: null, added: 0, removed: 9 }),
  file("src/stock.js", { by: "both" }),
];

const many = (n: number) =>
  Array.from({ length: n }, (_, i) => file(`src/f${i}.js`));

async function box(o: Partial<ChangesSource> & { rows?: number } = {}) {
  const host = panelHost({ rows: o.rows });
  const closed = openChangesBox(host.ui, "off", {
    since: "22:10",
    files: FILES,
    diff: async () => [" 1 one", "-2 two", "+2 2"],
    renderDiff: (diff) => diff,
    ...o,
  });
  return { ...(await host.opened), closed };
}

/** The body: the frame without its two rules. */
const body = (lines: readonly string[]) => lines.slice(1, -1);

test("files are listed under who changed them, with what is new or deleted and the line counts", async () => {
  const b = await box();
  expect(body(b.lines(80))).toEqual([
    " changed since 22:10",
    "",
    " by the agent, and by you, a subagent or a background job (1)",
    " ›          src/stock.js                                                  +3 -1",
    " by the agent (2)",
    "   new      new.js                                                        +2 -0",
    "   deleted  old.js                                                        +0 -9",
    " by a command of the agent's that also ran git (1)",
    "            built.js                                                      +3 -1",
    " not by the agent: you, a subagent or a background job (1)",
    "            README.md                                                     +3 -1",
  ]);
});

test("a notice stands between the time and the list", async () => {
  const b = await box({ notice: "Files stopped being saved: disk full." });
  expect(body(b.lines(80)).slice(0, 3)).toEqual([
    " changed since 22:10",
    " Files stopped being saved: disk full.",
    "",
  ]);
});

test("Enter opens the highlighted file's diff, Esc returns to that row, and Esc again closes", async () => {
  const diff = vi.fn(async () => [" 1 one", "-2 two", "+2 2"]);
  const b = await box({ diff });
  b.press(DOWN, DOWN, ENTER);
  await b.shows("+2 2");
  expect(diff).toHaveBeenCalledWith("old.js");
  expect(body(b.lines(80))).toEqual([
    " old.js",
    "",
    "  1 one",
    " -2 two",
    " +2 2",
  ]);
  expect(b.lines(80).at(-1)).toContain("escape back");
  b.press(ESC);
  expect(b.text(80)).toContain("› deleted  old.js");
  b.press(ESC);
  await b.closed;
});

test("the cursor stops at the first and the last file and never on a heading", async () => {
  const b = await box();
  b.press(UP, UP);
  expect(b.text(80)).toContain("›          src/stock.js");
  b.press(DOWN, DOWN, DOWN, DOWN, DOWN, DOWN);
  expect(b.text(80)).toContain("›          README.md");
  b.press(PAGE_UP);
  expect(b.text(80)).toContain("›          src/stock.js");
  b.press(PAGE_DOWN);
  expect(b.text(80)).toContain("›          README.md");
});

test.each([8, 12, 24, 40])(
  "in a terminal of %d rows the highlighted file is always in view, and on the first one so is what stands above it",
  async (rows) => {
    const b = await box({
      rows,
      files: [...many(30), file("z.js", { by: "others" })],
    });
    const top = () => body(b.lines(80))[0];
    expect(top()).toBe(" changed since 22:10");
    for (let i = 1; i < 31; i++) {
      b.press(DOWN);
      expect(b.text(80)).toContain(i < 30 ? `› src/f${i}.js` : "› z.js");
    }
    for (let i = 29; i >= 0; i--) {
      b.press(UP);
      expect(b.text(80)).toContain(`› src/f${i}.js`);
    }
    expect(top()).toBe(" changed since 22:10");
  },
);

test("going up to the first file of a group brings its heading along", async () => {
  const b = await box({
    rows: 10,
    files: [...many(2), ...many(9).map((f) => ({ ...f, by: "git" as const }))],
  });
  for (let i = 0; i < 10; i++) b.press(DOWN);
  b.lines(80);
  for (let i = 0; i < 8; i++) {
    b.press(UP);
    b.lines(80);
  }
  expect(body(b.lines(80))[0]).toBe(
    " by a command of the agent's that also ran git (9)",
  );
});

test("a long diff scrolls by line and by page, stops at 5000 lines and counts the rest", async () => {
  const b = await box({
    rows: 20,
    diff: async () =>
      Array.from({ length: 5_300 }, (_, i) => `+${i + 1} line ${i + 1}`),
  });
  b.press(ENTER);
  await b.shows("line 1");
  expect(b.lines(80).at(-1)).toContain("scroll 1-10/5003");
  b.press(DOWN);
  b.lines(80);
  b.press(PAGE_DOWN);
  expect(body(b.lines(80))[0]).toBe(" +10 line 10");
  for (let i = 0; i < 600; i++) {
    b.press(PAGE_DOWN);
    b.lines(80);
  }
  expect(body(b.lines(80)).slice(-2)).toEqual([
    " +5000 line 5000",
    " 300 more lines",
  ]);
});

test("a diff keeps its blank lines, and tabs become spaces", async () => {
  const b = await box({ diff: async () => ["+1 ", "+2 \tx", " 3 "] });
  b.press(ENTER);
  await b.shows("+2");
  expect(body(b.lines(80)).slice(2)).toEqual([" +1", " +2   x", "  3"]);
});

test("a file with a side that was not saved says so, and Enter does nothing for it", async () => {
  const diff = vi.fn(async () => []);
  const b = await box({
    diff,
    files: [
      file("secret", { before: "unseen" }),
      file("gone", { after: "unseen" }),
    ],
  });
  expect(b.text(80)).toMatch(/secret +not saved at the time/);
  expect(b.text(80)).toMatch(/gone +not saved at the time/);
  expect(b.text(80)).not.toContain("+3");
  expect(b.text(80)).not.toContain("diff");
  b.press(ENTER, DOWN, ENTER);
  expect(diff).not.toHaveBeenCalled();
  expect(b.text(80)).toContain("› gone");
});

test("until git has answered the diff view says it is looking", async () => {
  const b = await box({ diff: () => new Promise(() => {}) });
  b.press(ENTER);
  expect(b.text()).toContain("looking at the file…");
});

test("a diff that fails says why in its place", async () => {
  const b = await box({
    diff: () => Promise.reject(new Error("git diff: \u001b]52;c;x\u0007boom")),
  });
  b.press(ENTER);
  await b.shows("boom");
  expect(b.text()).toContain("no diff: git diff: boom");
});

test("a diff that arrives after you left it changes nothing, also once the box is closed", async () => {
  const finish = new Map<string, (lines: string[]) => void>();
  const b = await box({
    diff: (path) => new Promise((resolve) => finish.set(path, resolve)),
  });
  b.press(ENTER, ESC);
  finish.get("src/stock.js")?.(["+1 late"]);
  await Promise.resolve();
  expect(b.text()).not.toContain("late");
  b.press(DOWN, ENTER);
  expect(b.text()).toContain("looking at the file");
  b.press(ESC, ESC);
  await b.closed;
  const drawn = vi.spyOn(b.component, "render");
  finish.get("new.js")?.(["+1 late"]);
  await Promise.resolve();
  expect(drawn).not.toHaveBeenCalled();
});

test("a diff is coloured once for a theme, not once for a frame", async () => {
  let theme = "dark";
  const colour = vi.fn((diff: string) =>
    diff
      .split("\n")
      .map((line) => `${theme} ${line}`)
      .join("\n"),
  );
  const b = await box({ renderDiff: colour });
  b.press(ENTER);
  await b.shows("dark");
  b.lines(80);
  b.lines(40);
  expect(colour).toHaveBeenCalledTimes(1);
  theme = "light";
  b.component.invalidate();
  expect(b.text(80)).toContain("light -2 two");
});

test("Pi's own colouring is used, and where it throws the text is shown plain", async () => {
  initTheme("dark");
  const b = await box({ renderDiff });
  b.press(ENTER);
  await b.shows("-2 two");
  expect(b.component.render(80).join("\n")).toContain("\u001b[");
  const broken = await box({
    renderDiff: () => {
      throw new Error("no theme");
    },
  });
  broken.press(ENTER);
  await broken.shows("-2 two");
});

test.each([
  ["NO_COLOR", "1"],
  ["TERM", "dumb"],
] as const)("with %s=%s nothing is coloured", async (name, value) => {
  vi.stubEnv(name, value);
  const colour = vi.fn((diff: string) => `\u001b[31m${diff}`);
  const b = await box({ renderDiff: colour });
  const drawn = () => b.component.render(80).join("\n");
  const list = drawn();
  b.press(ENTER);
  await b.shows("+2 2");
  expect(colour).not.toHaveBeenCalled();
  for (const frame of [list, drawn()]) {
    // Foreground and background colour codes
    expect(frame).not.toMatch(
      new RegExp(`${ESC}\\[(?:3[0-8]|4[0-8]|9\\d|10\\d)`),
    );
    if (name === "TERM") {
      expect(frame).not.toContain(ESC);
      expect(stripTerminalSequences(frame)).not.toMatch(/[^\x20-\x7e\n]/);
    }
  }
});

test("file names can't act on the terminal or break a row, at any width", async () => {
  const names = [HOSTILE, "two\nlines", "a\tb", ...CORPUS.filter(Boolean)];
  const files = names.map((name, i) =>
    file(name, i === 0 ? { before: "unseen" } : { before: null }),
  );
  const b = await box({
    rows: 200,
    files,
    notice: HOSTILE,
    diff: async () => [],
  });
  const sweep = () => {
    for (const width of WIDTHS_SWEEP.filter((w) => w <= 120)) {
      const frame = b.component.render(width);
      expectInert(frame, width);
      for (const line of frame) expect(line).not.toMatch(/[\n\t]/);
    }
  };
  sweep();
  b.press(DOWN, ENTER);
  sweep();
});

test("file contents can't act on the terminal, at any width, coloured or not", async () => {
  initTheme("dark");
  const contents = [HOSTILE, ...CORPUS].map((text, i) => `+${i + 1} ${text}`);
  for (const colour of [renderDiff, (diff: string) => diff]) {
    const b = await box({
      rows: 200,
      diff: async () => contents,
      renderDiff: colour,
    });
    b.press(ENTER);
    await b.shows("hello world");
    for (const width of WIDTHS_SWEEP.filter((w) => w <= 120))
      for (const line of b.component.render(width)) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        expect(line).not.toContain(`${ESC}]`);
        expect(line).not.toContain(`${ESC}[2J`);
        expect(line).not.toContain("\u202e");
        expect(line).not.toMatch(/[\n\t]/);
      }
  }
});

test("a line of a minified file is cut before it is coloured", async () => {
  const colour = vi.fn((diff: string) => diff);
  const b = await box({
    diff: async () => [`+1 ${"x".repeat(100_000)}`],
    renderDiff: colour,
  });
  b.press(ENTER);
  await b.shows("xxx");
  expect(colour.mock.calls[0]?.[0].length).toBe(1_000);
  onTestFinished(() => b.press(ESC, ESC));
});
