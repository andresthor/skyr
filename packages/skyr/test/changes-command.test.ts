// `/changes` end to end: a real Pi session, real files, the box's own keys.
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { beforeAll, expect, test, vi } from "vitest";
import { bash, edit, script, started, write } from "./rewind-live.js";

const DOWN = "\x1b[B";
const ENTER = "\r";
const ESC = "\x1b";

beforeAll(() => initTheme("dark"));

/** The list's rows, without the line that says since when and with single spaces. */
async function listed(s: Awaited<ReturnType<typeof started>>) {
  let rows: string[] = [];
  await s.box("/changes", async (box) => {
    await box.shows("changed since");
    rows = box
      .lines(100)
      .slice(3, -1)
      .map((line) => line.replace(/\s+/g, " ").trim());
    box.press(ESC);
  });
  return rows;
}

test("files changed by tool, by shell and by hand are listed under who changed them, with their diffs", async () => {
  const s = await started(
    script(
      undefined,
      [edit("seed.txt", "seed", "grown"), write("new.txt", "1\n2\n")],
      [bash("sed -i s/old/sed/ shell.txt; rm gone.txt; echo 1 >> both.txt")],
    ),
  );
  for (const name of ["shell.txt", "gone.txt", "both.txt", "mine.txt"])
    s.put(name, "old\n");
  await s.session.prompt("first");
  await s.session.prompt("work");
  s.put("both.txt", "mine\n");
  s.put("mine.txt", "mine\n");
  await s.box("/changes", async (box) => {
    await box.shows("changed since");
    expect(
      box
        .lines(100)
        .slice(3, -1)
        .map((line) => line.replace(/\s+/g, " ").trim()),
    ).toEqual([
      "by the agent, and by you, a subagent or a background job (1)",
      "› both.txt +1 -1",
      "by the agent (4)",
      "deleted gone.txt +0 -1",
      "new new.txt +2 -0",
      "seed.txt +1 -1",
      "shell.txt +1 -1",
      "not by the agent: you, a subagent or a background job (1)",
      "mine.txt +1 -1",
    ]);
    box.press(DOWN, DOWN, DOWN, DOWN, ENTER);
    await box.shows("+1 sed");
    expect(box.text(100)).toMatch(/shell\.txt.*-1 old.*\+1 sed/s);
    box.press(ESC, ESC);
  });
});

test("while a command runs, what it has changed so far is listed as the agent's", async () => {
  const s = await started(
    script([bash("echo 1 > a.txt; until [ -f .git/go ]; do sleep 0.05; done")]),
  );
  const run = s.session.prompt("run");
  await vi.waitFor(() => expect(s.read("a.txt")).toBe("1\n"));
  expect(await listed(s)).toEqual(["by the agent (1)", "› new a.txt +1 -0"]);
  s.put(".git/go", "");
  await run;
  expect(await listed(s)).toEqual(["by the agent (1)", "› new a.txt +1 -0"]);
});

test("what a rewind took back is not listed, and work from before a reload still is", async () => {
  const s = await started(
    script([write("a.txt", "1")], undefined, [write("b.txt", "1")]),
  );
  await s.session.prompt("one");
  await s.session.prompt("two");
  await s.box("/rewind", async (box) => {
    box.press(ENTER);
    await box.shows("goes back");
    box.press("2", ENTER);
  });
  await s.session.reload();
  expect(await listed(s)).toEqual(["by the agent (1)", "› new a.txt +1 -0"]);
  rmSync(join(s.cwd, "a.txt"));
  await s.box("/changes", async (box) => {
    await box.shows("no file is different from");
    box.press(ESC);
  });
});

test("with nothing to compare it says why, without a box", async () => {
  const why = async (s: Awaited<ReturnType<typeof started>>) => {
    // Waits for the first look at the files, which `/changes` waits for in its box
    await s.session.prompt("/rewind");
    await s.session.prompt("/changes");
    return s.notices.at(-1);
  };
  expect(await why(await started(script()))).toBe(
    "changes: nothing to compare with yet; it starts at your next message",
  );
  expect(await why(await started(script(), [], false))).toBe(
    "changes: no files are saved: this is not a git repo",
  );
});

test("when the first save fails, it says why, and promises nothing", async () => {
  const s = await started(script());
  await s.session.prompt("/rewind");
  writeFileSync(join(s.cwd, ".git", "HEAD"), "");
  await s.session.prompt("first");
  await s.session.prompt("/changes");
  expect(s.notices.at(-1)).toMatch(/^changes: no files are saved: git /);
});

test("a look in the middle of a command hides none of its files later", async () => {
  const s = await started(
    script([
      bash(
        "git init -q app; echo 1 > app/a.js; until [ -f .git/go ]; do sleep 0.05; done; rm -rf app/.git",
      ),
    ]),
  );
  const run = s.session.prompt("run");
  await vi.waitFor(() => expect(s.read("app/a.js")).toBe("1\n"));
  await s.box("/changes", async (box) => {
    await box.shows("different from");
    box.press(ESC);
  });
  s.put(".git/go", "");
  await run;
  expect(await listed(s)).toEqual(["by the agent (1)", "› new app/a.js +1 -0"]);
});
