// `/rewind` end to end: a real Pi session, real files, the box's own keys.
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { beforeAll, expect, test, vi } from "vitest";
import { type Mounted, panelHost } from "./panel-host.js";
import { hangingGit, isRunning } from "./rewind.js";
import { hold, parentSession, textOf } from "./session.js";

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";

beforeAll(() => initTheme("dark"));

const edit = (path: string, oldText: string, newText: string) =>
  fauxToolCall("edit", { path, edits: [{ oldText, newText }] });
const write = (path: string, content: string) =>
  fauxToolCall("write", { path, content });
const bash = (command: string) => fauxToolCall("bash", { command });

/** `steps` in order: calls make a turn, `undefined` ends the run. */
function script(
  ...steps: (ReturnType<typeof fauxToolCall>[] | undefined)[]
): FauxResponseFactory {
  let n = 0;
  return () => fauxAssistantMessage(steps[n++] ?? "done");
}

async function started(
  respond: FauxResponseFactory,
  extensions: ExtensionFactory[] = [],
  git = true,
) {
  let host = panelHost();
  const parent = await parentSession({
    git,
    mode: "tui",
    respond,
    extensions,
    ui: {
      custom: ((...args: Parameters<typeof host.ui.custom>) =>
        host.ui.custom(...args)) as typeof host.ui.custom,
    },
  });
  const { session } = parent;
  const unused = async () => ({ cancelled: true });
  session.extensionRunner.bindCommandContext({
    waitForIdle: async () => {},
    newSession: unused,
    fork: unused,
    switchSession: unused,
    reload: async () => {},
    navigateTree: (id, options) => session.navigateTree(id, options),
  });
  const at = (path: string) => join(parent.cwd, path);
  return {
    ...parent,
    put: (path: string, text: string) => writeFileSync(at(path), text),
    read: (path: string) =>
      existsSync(at(path)) ? readFileSync(at(path), "utf8") : undefined,
    async rewind(drive: (box: Mounted) => Promise<void> | void) {
      host = panelHost();
      const settled = session.prompt("/rewind");
      await drive(await host.opened);
      await settled;
      return parent.notices.at(-1);
    },
    /** The texts the model is sent for the next prompt. */
    async nextRequest() {
      await session.prompt("next");
      return parent.requests.at(-1)?.messages.map(textOf) ?? [];
    },
  };
}

test("files and chat go back to the chosen prompt; your edits stay, and you and the model are told", async () => {
  const s = await started(
    script(
      undefined,
      [
        edit("seed.txt", "seed", "grown"),
        write("a.txt", "1"),
        write("b.txt", "1"),
      ],
      undefined,
      [bash("echo 2 > a.txt")],
    ),
  );
  s.put("mine.txt", "1");
  await s.session.prompt("first");
  await s.session.prompt("second");
  s.put("b.txt", "1 and mine");
  s.put("mine.txt", "2");
  await s.session.prompt("third");

  const said = await s.rewind(async (box) => {
    await box.shows("1 file +1 -1");
    expect(box.lines().slice(1, 4)).toEqual([
      expect.stringMatching(/› third +1 file \+1 -1/),
      expect.stringMatching(/second +3 files \+3 -1/),
      expect.stringMatching(/first$/),
    ]);
    box.press(DOWN, ENTER);
    await box.shows("goes back");
    box.press(ENTER);
  });
  expect(["seed.txt", "a.txt", "b.txt", "mine.txt"].map(s.read)).toEqual([
    "seed\n",
    undefined,
    "1 and mine",
    "2",
  ]);
  expect(said).toMatch(
    /took back 2 files \((seed\.txt, a\.txt|a\.txt, seed\.txt)\) and the chat\. Kept as they are: /,
  );
  expect(said).toMatch(/To undo: \/rewind, first row$/);
  expect(said).toContain("b.txt (changed since, not by the agent)");
  expect(said).toContain("mine.txt");

  const sent = await s.nextRequest();
  expect(sent.join("\n")).toContain("first");
  expect(sent.join("\n")).not.toContain("second");
  expect(sent.at(-2)).toContain('"b.txt" (changed since');
});

test("files only leaves the chat, and the model learns what is gone", async () => {
  const s = await started(script([write("a.txt", "1")]));
  await s.session.prompt("make a");
  await s.rewind(async (box) => {
    box.press(ENTER);
    await box.shows("goes back");
    box.press("2", ENTER);
  });
  expect(s.read("a.txt")).toBeUndefined();
  const sent = (await s.nextRequest()).join("\n");
  expect(sent).toContain("make a");
  expect(sent).toMatch(/took back your file changes.*"make a".*\n?.*"a\.txt"/s);
});

test("chat only leaves the files, and the model learns which are not as it remembers", async () => {
  const s = await started(script([write("a.txt", "1")]));
  await s.session.prompt("make a");
  const said = await s.rewind(async (box) => {
    box.press(ENTER);
    await box.shows("goes back");
    box.press("3", ENTER);
  });
  expect(s.read("a.txt")).toBe("1");
  expect(said).toContain("1 changed file left as they are");
  const sent = await s.nextRequest();
  expect(sent.join("\n")).not.toContain("make a");
  expect(sent.at(-2)).toContain('"a.txt"');
});

test("after a rewind, new work goes back too, and so does work from before it", async () => {
  const s = await started(
    script([write("a.txt", "1")], undefined, [write("b.txt", "1")], undefined, [
      edit("seed.txt", "seed", "grown"),
    ]),
  );
  await s.session.prompt("one");
  await s.session.prompt("two");
  const back = (steps: string[]) =>
    s.rewind(async (box) => {
      box.press(...steps, ENTER);
      await box.shows("goes back");
      box.press(ENTER);
    });
  await back([]);
  expect([s.read("a.txt"), s.read("b.txt")]).toEqual(["1", undefined]);
  await s.session.prompt("three");
  expect(s.read("seed.txt")).toBe("grown\n");
  await back([DOWN]);
  expect([s.read("a.txt"), s.read("seed.txt")]).toEqual([undefined, "seed\n"]);
});

test("when another extension refuses the move in the chat, no file changes", async () => {
  const s = await started(script([write("a.txt", "1")]), [
    (pi) => {
      pi.on("session_before_tree", () => ({ cancel: true }));
    },
  ]);
  await s.session.prompt("make a");
  const said = await s.rewind(async (box) => {
    box.press(ENTER);
    await box.shows("goes back");
    box.press(ENTER);
  });
  expect(said).toContain("nothing changed");
  expect(s.read("a.txt")).toBe("1");
});

test("when the agent starts working while the box is open, nothing is touched", async () => {
  const held = hold();
  let n = 0;
  const s = await started((...args) =>
    n++ === 0
      ? fauxAssistantMessage([write("a.txt", "1")])
      : n === 2
        ? fauxAssistantMessage("done")
        : held.step(...args),
  );
  await s.session.prompt("make a");
  let run: Promise<void> | undefined;
  const said = await s.rewind(async (box) => {
    box.press(ENTER);
    await box.shows("goes back");
    run = s.session.sendCustomMessage(
      { customType: "job", content: "a job ended", display: false },
      { triggerTurn: true },
    );
    await held.entered;
    box.press("2", ENTER);
  });
  expect(said).toContain("the agent started working");
  expect(s.read("a.txt")).toBe("1");
  held.release();
  await run;
});

test("when the files fail after the chat went back, both you and the model hear so", async () => {
  const s = await started(script([write("a.txt", "1")]));
  await s.session.prompt("make a");
  const said = await s.rewind(async (box) => {
    box.press(ENTER);
    await box.shows("goes back");
    const base = join(s.agentDir, "skyr", "rewind");
    renameSync(base, `${base}-gone`);
    box.press(ENTER);
  });
  expect(said).toContain("went back in the chat");
  expect(said).toContain("the files could not be taken back");
  expect(s.read("a.txt")).toBe("1");
  expect((await s.nextRequest()).at(-2)).toContain('"a.txt"');
});

test("outside a git repo the chat still goes back, and the model is told the files may differ", async () => {
  const s = await started(script([write("a.txt", "1")]), [], false);
  await s.session.prompt("make a");
  await s.rewind(async (box) => {
    box.press(ENTER);
    await box.shows("not a git repo");
    box.press(ENTER);
  });
  expect(s.read("a.txt")).toBe("1");
  expect((await s.nextRequest()).at(-2)).toContain("were not taken back");
});

test("it refuses while the agent works, and before the first prompt", async () => {
  const held = hold();
  const s = await started((...args) => held.step(...args));
  await s.session.prompt("/rewind");
  expect(s.notices.at(-1)).toContain("no prompt to go back to");
  const run = s.session.prompt("go");
  await held.entered;
  await s.session.prompt("/rewind");
  expect(s.notices.at(-1)).toContain("the agent is working");
  held.release();
  await run;
});

test("the last rewind can be undone, and the model learns the files are back", async () => {
  const s = await started(script([write("a.txt", "1")]));
  await s.session.prompt("make a");
  await s.rewind(async (box) => {
    expect(box.text()).not.toContain("undo");
    box.press(ENTER);
    await box.shows("goes back");
    box.press("2", ENTER);
  });
  expect(s.read("a.txt")).toBeUndefined();
  const said = await s.rewind(async (box) => {
    box.press(UP, ENTER);
    await box.shows("goes back");
    box.press(ENTER);
  });
  expect(said).toBe(
    "rewind: undid the last rewind of 1 file (a.txt). To redo: /rewind, first row",
  );
  expect(s.read("a.txt")).toBe("1");
  const sent = (await s.nextRequest()).join("\n");
  expect(sent).toContain("make a");
  expect(sent).toMatch(/undid an earlier rewind.*"a\.txt"/s);
});

test("a rewind to the first prompt, which leaves no prompt to go back to, can be undone", async () => {
  const s = await started(script([write("a.txt", "1")]));
  await s.session.prompt("make a");
  for (const text of [undefined, "1"]) {
    await s.rewind(async (box) => {
      box.press(ENTER);
      await box.shows("goes back");
      box.press(ENTER);
    });
    expect(s.read("a.txt")).toBe(text);
  }
});

test("ending the session stops the git at work, without a word", async () => {
  const git = hangingGit();
  const s = await started(script());
  const pid = await git.started();
  await s.session.extensionRunner.emit({
    type: "session_shutdown",
    reason: "quit",
  });
  await vi.waitFor(() => expect(isRunning(pid)).toBe(false));
  expect(s.notices).toEqual([]);
});

// An unhandled rejection ends Pi, and here fails the test run
test("a failure after the session is gone reaches nobody and breaks nothing", async () => {
  const git = hangingGit();
  const s = await started(script());
  const pid = await git.started();
  s.session.dispose();
  git.release();
  await vi.waitFor(() => expect(isRunning(pid)).toBe(false));
  await new Promise((done) => setTimeout(done, 200));
  expect(s.notices).toEqual([]);
});

test("a repo known to be too big gives no notice at the start, and the box says why", async () => {
  const s = await started(script());
  await s.session.prompt("go");
  const base = join(s.agentDir, "skyr", "rewind");
  const [store = ""] = readdirSync(base);
  writeFileSync(join(base, store, "slow"), "");
  await s.session.reload();
  await s.rewind(async (box) => {
    box.press(ENTER);
    await box.shows("again after a day");
    box.press("\x1b", "\x1b");
  });
  expect(s.notices).toEqual([]);
});

test("while the files can't be saved, the list says that rewinds can't be undone and why; after that they can", async () => {
  const s = await started(script([write("a.txt", "1")]));
  await s.session.prompt("make a");
  await s.rewind(async (box) => {
    box.press(ENTER);
    await box.shows("goes back");
    box.press("2", ENTER);
  });
  const missing = async (why: string) =>
    s.rewind((box) => {
      const text = box.text(100).replace(/\s+/g, " ");
      expect(text).toContain("Earlier rewinds can't be undone right now: ");
      expect(text).toContain(why);
      expect(text).toContain("What they took is still saved.");
      expect(text).not.toContain("undo the last");
      box.press("\x1b");
    });

  const head = join(s.cwd, ".git", "HEAD");
  const ref = readFileSync(head, "utf8");
  writeFileSync(head, "");
  await missing("git");
  writeFileSync(head, ref);

  const base = join(s.agentDir, "skyr", "rewind");
  const slow = join(base, readdirSync(base)[0] ?? "", "slow");
  writeFileSync(slow, "");
  await s.session.reload();
  await missing("over a minute");
  rmSync(slow);
  await s.session.reload();
  await s.rewind(async (box) => {
    box.press(UP, ENTER);
    await box.shows("goes back");
    box.press(ENTER);
  });
  expect(s.read("a.txt")).toBe("1");
});

/** The list's text, unwrapped. */
const list = async (s: Awaited<ReturnType<typeof started>>) => {
  let text = "";
  await s.rewind((box) => {
    text = box.text(100).replace(/\s+/g, " ");
    box.press("\x1b");
  });
  return text;
};

test("once the saved copies are gone, the list says nothing of earlier rewinds", async () => {
  const s = await started(script([write("a.txt", "1")]));
  await s.session.prompt("make a");
  await s.rewind(async (box) => {
    box.press(ENTER);
    await box.shows("goes back");
    box.press("2", ENTER);
  });
  rmSync(join(s.agentDir, "skyr", "rewind"), { recursive: true });
  const text = await list(s);
  expect(text).toContain("make a");
  expect(text).not.toContain("Earlier rewinds");
});

test("a rewind that took no file is not one that can't be undone", async () => {
  const s = await started(script([write("a.txt", "1")]));
  await s.session.prompt("make a");
  await s.rewind(async (box) => {
    box.press(ENTER);
    await box.shows("goes back");
    // Saved over after the box looked, so the rewind leaves it
    s.put("a.txt", "mine");
    box.press("2", ENTER);
  });
  expect(s.read("a.txt")).toBe("mine");
  writeFileSync(join(s.cwd, ".git", "HEAD"), "");
  const text = await list(s);
  expect(text).toContain("make a");
  expect(text).not.toContain("Earlier rewinds");
});
