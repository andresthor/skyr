// The `/rewind` box by its keys and frames, over made-up prompts and plans.
import { expect, test, vi } from "vitest";
import { type BoxSource, openRewindBox } from "../src/rewind/box.js";
import type { BackFile, RewindPlan } from "../src/rewind/plan.js";
import type { PromptPoint } from "../src/rewind/session.js";
import { panelHost } from "./panel-host.js";
import { expectInert, HOSTILE } from "./session.js";
import { WIDTHS_SWEEP } from "./ui.js";

const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ENTER = "\r";
const ESC = "\x1b";

const snapshot = { at: 1, tree: "t", hidden: "h", head: "" };
const prompt = (text: string, saved = true): PromptPoint => ({
  id: `id of ${text}`,
  text,
  ...(saved ? { files: { snapshot, own: [], since: [] } } : {}),
});
const file = (path: string, o: Partial<BackFile> = {}): BackFile => ({
  path,
  before: { mode: "100644", oid: "1" },
  after: { mode: "100644", oid: "2" },
  byCommand: false,
  ...o,
});
const PLAN: RewindPlan = {
  back: [
    file("src/stock.js"),
    file("new.js", { before: null }),
    file("built.js", { byCommand: true }),
  ],
  kept: [{ path: "README.md", why: "changed since, not by the agent" }],
};

async function box(
  o: Partial<BoxSource> & { rows?: number; plans?: RewindPlan } = {},
) {
  const host = panelHost({ rows: o.rows });
  const choice = openRewindBox(host.ui, "off", {
    prompts: [prompt("three"), prompt("two"), prompt("one", false)],
    sizes: async () => [
      { files: 5, added: 44, removed: 7 },
      { files: 1, added: 0, removed: 1 },
      undefined,
    ],
    plan: async () => o.plans ?? PLAN,
    offers: [],
    ...o,
  });
  return { ...(await host.opened), choice };
}

test("prompts are listed newest first with how much the agent changed for each", async () => {
  const b = await box();
  await b.shows("5 files");
  const [, ...rows] = b.lines(50);
  expect(rows.slice(0, 3)).toEqual([
    " › three                           5 files +44 -7",
    "   two                               1 file +0 -1",
    "   one                            files not saved",
  ]);
});

test("choosing a prompt shows every file by what happens to it, before anything is done", async () => {
  const b = await box();
  b.press(ENTER);
  await b.shows("goes back");
  expect(b.lines(90).slice(1, -1)).toEqual([
    " › 1  files and chat",
    "   2  files only",
    "   3  chat only",
    "",
    " goes back (2)",
    "   src/stock.js",
    "   new.js  removed",
    " goes back, with anything else written to it while a command ran (1)",
    "   built.js",
    " stays as it is (1)",
    "   README.md  changed since, not by the agent",
  ]);
});

test.each([
  [[ENTER], "both"],
  [["2", ENTER], "files"],
  [[DOWN, DOWN, DOWN, UP, DOWN, ENTER], "chat"],
])("keys %j choose %s for the highlighted prompt", async (keys, scope) => {
  const b = await box();
  b.press(DOWN, ENTER);
  await b.shows("goes back");
  b.press(...keys);
  expect(await b.choice).toEqual({
    prompt: prompt("two"),
    scope,
    plan: PLAN,
  });
});

test("Enter does nothing until the files have been looked at", async () => {
  let finish!: (plan: RewindPlan) => void;
  const b = await box({
    plan: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  b.press(ENTER, ENTER, ENTER);
  expect(b.text()).toContain("looking at the files");
  expect(b.text()).not.toContain("go back");
  finish(PLAN);
  await b.shows("goes back");
  b.press(ENTER);
  expect(await b.choice).toMatchObject({ scope: "both" });
});

test("a number picked before the plan showed only the chat is left does not carry over", async () => {
  let finish!: (plan: RewindPlan) => void;
  const b = await box({
    plan: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  b.press(ENTER, "2");
  finish({ back: [], kept: [] });
  await b.shows("no file changes");
  expect(b.text()).toContain("› 1  chat only");
});

test("Esc goes back to the list, and from there closes without a choice", async () => {
  const b = await box();
  b.press(DOWN, ENTER);
  await b.shows("goes back");
  b.press(ESC);
  expect(b.text()).toContain("› two");
  b.press(ESC);
  expect(await b.choice).toBeUndefined();
});

test("a late plan for a prompt you left does not show for the next one", async () => {
  const finish = new Map<string, (plan: RewindPlan) => void>();
  const b = await box({
    plan: ({ text }) => new Promise((resolve) => finish.set(text, resolve)),
  });
  b.press(ENTER, ESC, DOWN, ENTER);
  finish.get("three")?.(PLAN);
  await Promise.resolve();
  expect(b.text()).toContain("looking at the files");
});

test.each([
  [
    "nothing of the agent's to take back",
    { plans: { back: [], kept: [] } },
    "no file changes",
  ],
  [
    "a plan that failed",
    { plan: () => Promise.reject(new Error("disk gone")) },
    "disk gone",
  ],
  ["no store", { noFiles: "this is not a git repo" }, "not a git repo"],
])(
  "with %s only the chat can go back, and the box says why",
  async (_name, o, why) => {
    const b = await box(o);
    b.press(ENTER);
    await b.shows(why);
    expect(b.text()).not.toContain("files only");
    b.press(ENTER);
    expect(await b.choice).toMatchObject({ scope: "chat" });
  },
);

test("a prompt whose files were not saved offers the chat, without asking for a plan", async () => {
  const plan = vi.fn(async () => PLAN);
  const b = await box({ plan });
  b.press(DOWN, DOWN, ENTER);
  expect(b.text()).toContain("not saved for this prompt");
  expect(plan).not.toHaveBeenCalled();
});

test("a long list keeps some of every kind in view, counts the rest, and `a` shows them all", async () => {
  const many = Array.from({ length: 30 }, (_, i) => file(`src/f${i}.js`));
  const b = await box({
    rows: 24,
    plans: { back: [...many, ...PLAN.back], kept: PLAN.kept },
  });
  b.press(ENTER);
  await b.shows("goes back");
  const text = b.text(90);
  expect(text).toMatch(/goes back \(32, \d+ not shown\)/);
  expect(text).toContain("built.js");
  expect(text).toContain("README.md");
  b.press("a");
  expect(b.lines(90).at(-1)).toMatch(/scroll 1-12\/37/);
  b.press(ESC);
  expect(b.text(90)).toContain("files and chat");
});

test("the highlighted prompt stays in view in a long list", async () => {
  const b = await box({
    rows: 12,
    prompts: Array.from({ length: 40 }, (_, i) => prompt(`p${i}.`)),
    sizes: async () => [],
  });
  b.press(...Array.from({ length: 20 }, () => DOWN));
  expect(b.text()).toContain("› p20.");
  b.press(...Array.from({ length: 15 }, () => UP));
  expect(b.text()).toContain("› p5.");
  b.press("\x1b[6~");
  expect(b.text()).toContain("› p11.");
  b.press("\x1b[5~");
  expect(b.text()).toContain("› p5.");
});

test("prompt text can't act on the terminal, at any width", async () => {
  const b = await box({ prompts: [prompt(HOSTILE)] });
  await b.shows("5 files");
  for (const width of WIDTHS_SWEEP)
    expectInert(b.component.render(width), width);
});

test("file names can't act on the terminal, at any width", async () => {
  const b = await box({
    plans: {
      back: [file(HOSTILE), file(HOSTILE, { byCommand: true })],
      kept: [{ path: HOSTILE, why: `it may hold what was in ${HOSTILE}` }],
    },
  });
  b.press(ENTER);
  await b.shows("goes back");
  for (const width of WIDTHS_SWEEP)
    expectInert(b.component.render(width), width);
});

const offer = (whole: boolean, at = 0) => ({ at, whole, plan: PLAN });

test("the last rewind is undone from the top row, older ones from below the prompts; the cursor starts on neither", async () => {
  const older = offer(false, new Date(2026, 0, 1, 21, 40).getTime());
  const b = await box({ offers: [offer(true), older] });
  await b.shows("5 files");
  const [, ...rows] = b.lines(60);
  expect(rows[0]).toBe("   undo the last rewind of the files");
  expect(rows[1]).toMatch(/^ › three +5 files \+44 -7$/);
  expect(rows[4]).toBe("   bring back 3 files the rewind at 21:40 took");
  b.press(DOWN, DOWN, DOWN, ENTER);
  expect(b.text()).toContain("goes back");
  expect(b.text()).not.toMatch(/chat|go back/);
  b.press(ENTER);
  expect(await b.choice).toEqual({ scope: "files", offer: older, plan: PLAN });
});

test("a file that comes back under a new name says why", async () => {
  const back = [file("a.rewound.js", { beside: "a.js", after: null })];
  const plan = { back, kept: [] };
  const b = await box({ offers: [{ at: 0, whole: true, plan }] });
  b.press(UP, ENTER);
  expect(b.text(80)).toContain(
    "a.rewound.js  was a.js, which is something else now",
  );
});

test("a notice stands above the list, whole at any width, and gives way when you go down", async () => {
  const notice =
    "Earlier rewinds can't be undone right now: saving took over 5 s. What they took is still saved.";
  const b = await box({
    notice,
    rows: 14,
    prompts: Array.from({ length: 20 }, (_, i) => prompt(`p${i}.`)),
    sizes: async () => [],
  });
  for (const width of [30, 60, 100])
    expect(b.lines(width).join(" ").replace(/\s+/g, " ")).toContain(notice);
  expect(b.text()).toContain("› p0.");
  b.press(...Array.from({ length: 19 }, () => DOWN));
  expect(b.text()).toContain("› p19.");
  expect(b.text()).not.toContain("Earlier rewinds");
  b.press(...Array.from({ length: 19 }, () => UP));
  expect(b.text()).toContain("Earlier rewinds");
});

const NOTICE =
  "Earlier rewinds can't be undone right now: saving the files of /home/somebody/projects/a-rather-long-name took over 5 s. What they took is still saved.";

test.each([6, 14, 16, 24, 40])(
  "in a pane %i rows high, the first row shows the notice from its start and the cursor's row",
  async (rows) => {
    const b = await box({ rows, noFiles: "slow", notice: NOTICE });
    for (const width of [30, 40, 60, 80, 100]) {
      const frame = b.lines(width);
      expect(frame[1]).toMatch(/^ Earlier rewinds/);
      expect(frame.join("\n")).toContain("› three");
    }
  },
);

test("a notice the pane has no room for ends in an ellipsis", async () => {
  const b = await box({ rows: 6, noFiles: "slow", notice: NOTICE });
  expect(b.lines(40)[1]).toMatch(/…$/);
  const tall = await box({ noFiles: "slow", notice: NOTICE });
  expect(tall.text(200)).toContain("What they took is still saved.");
});
