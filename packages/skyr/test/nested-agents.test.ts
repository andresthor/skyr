import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import {
  call,
  type Parent,
  parentSession,
  router,
  script,
  textOf,
} from "./session.js";

const read = (id: string, path: string) =>
  fauxToolCall("read", { path }, { id });

function tree(cwd: string): void {
  const files = {
    "AGENTS.md": "root rules",
    "pkg/AGENTS.md": "pkg rules",
    "pkg/CLAUDE.md": "shadowed rules",
    "pkg/lib/CLAUDE.md": "lib rules",
    "pkg/lib/a.ts": "a",
    "pkg/lib/b.ts": "b",
    "node_modules/dep/AGENTS.md": "dependency rules",
    "node_modules/dep/index.js": "x",
  };
  mkdirSync(join(cwd, "pkg", "lib"), { recursive: true });
  mkdirSync(join(cwd, "node_modules", "dep"), { recursive: true });
  for (const [path, text] of Object.entries(files))
    writeFileSync(join(cwd, path), text);
}

/** The folder instruction blocks a request carries, in order. */
const sent = (context: TranscriptContext) =>
  context.messages
    .map(textOf)
    .flatMap(
      (text) =>
        text.match(/<folder_instructions [\s\S]*?<\/folder_instructions>/g) ??
        [],
    );

const paths = (context: TranscriptContext) =>
  sent(context).map((text) => /path="([^"]*)"/.exec(text)?.[1]);

async function reading(
  turns: ReturnType<typeof read>[][],
  o: { untrusted?: boolean } = {},
): Promise<Parent> {
  const parent = await parentSession({
    respond: script(...turns.map((calls) => fauxAssistantMessage(calls))),
    ...o,
  });
  tree(parent.cwd);
  await parent.session.prompt("go");
  return parent;
}

test("a read under a folder brings that folder's file before the next turn, once", async () => {
  const parent = await reading([
    [read("a", "pkg/lib/a.ts"), read("b", "pkg/lib/b.ts")],
    [read("c", "pkg/lib/a.ts")],
  ]);
  const second = parent.requests[1]!;
  expect(paths(second)).toEqual(["pkg/AGENTS.md", "pkg/lib/CLAUDE.md"]);
  expect(sent(second)[0]).toContain("files under pkg/.\n\npkg rules\n");
  expect(paths(parent.requests.at(-1)!)).toEqual(paths(second));
});

test("another prompt does not send it again, and going back before it does", async () => {
  let turn = 0;
  const parent = await parentSession({
    respond: () =>
      turn++ % 2 === 0
        ? fauxAssistantMessage([read(`r${turn}`, "pkg/lib/a.ts")])
        : fauxAssistantMessage("done"),
  });
  tree(parent.cwd);
  await parent.session.prompt("go");
  await parent.session.prompt("again");
  expect(paths(parent.requests.at(-1)!)).toHaveLength(2);

  const first = parent.session.sessionManager
    .getEntries()
    .find((e) => e.type === "message" && e.message.role === "user")!;
  await parent.session.navigateTree(first.id);
  await parent.session.prompt("over");
  expect(paths(parent.requests.at(-1)!)).toEqual([
    "pkg/AGENTS.md",
    "pkg/lib/CLAUDE.md",
  ]);
});

test("nothing is sent for the working folder, a dependency, or an untrusted project", async () => {
  const own = await reading([
    [read("a", "AGENTS.md"), read("b", "node_modules/dep/index.js")],
  ]);
  expect(sent(own.requests.at(-1)!)).toEqual([]);
  const untrusted = await reading([[read("a", "pkg/lib/a.ts")]], {
    untrusted: true,
  });
  expect(sent(untrusted.requests.at(-1)!)).toEqual([]);
});

test("a subagent gets the folder's file too", async () => {
  let got: unknown[] = [];
  const parent = await parentSession({
    respond: router([call({ prompt: "look" })], (context) => {
      if (context.messages.at(-1)?.role !== "toolResult" && !sent(context)[0])
        return fauxAssistantMessage([read("r", "pkg/lib/a.ts")]);
      got = paths(context);
      return fauxAssistantMessage("done");
    }),
  });
  tree(parent.cwd);
  await parent.session.prompt("go");
  expect(got).toEqual(["pkg/AGENTS.md", "pkg/lib/CLAUDE.md"]);
}, 30_000);

test("--no-context-files sends nothing, and a file over 32 KiB is cut", async () => {
  process.argv.push("--no-context-files");
  try {
    const off = await reading([[read("a", "pkg/lib/a.ts")]]);
    expect(sent(off.requests.at(-1)!)).toEqual([]);
  } finally {
    process.argv.pop();
  }
  const parent = await parentSession({
    respond: script(fauxAssistantMessage([read("a", "pkg/lib/a.ts")])),
  });
  tree(parent.cwd);
  writeFileSync(join(parent.cwd, "pkg", "AGENTS.md"), "r".repeat(40_000));
  await parent.session.prompt("go");
  const [big] = sent(parent.requests.at(-1)!);
  expect(big).toContain("[cut: read pkg/AGENTS.md for the rest]");
  expect(big!.length).toBeLessThan(34_000);
});

test("a FIFO named like a context file is passed over", async () => {
  const parent = await parentSession({
    respond: script(fauxAssistantMessage([read("a", "pkg/lib/a.ts")])),
  });
  tree(parent.cwd);
  execFileSync("mkfifo", [join(parent.cwd, "pkg", "lib", "AGENTS.md")]);
  await parent.session.prompt("go");
  expect(paths(parent.requests.at(-1)!)).toEqual([
    "pkg/AGENTS.md",
    "pkg/lib/CLAUDE.md",
  ]);
});

test("a compaction that drops the file lets the next read send it again", async () => {
  let reads = 0;
  const parent = await parentSession({
    respond: (context) => {
      const last = context.messages.at(-1)!;
      return last.role === "user" && textOf(last) === "go"
        ? fauxAssistantMessage([read(`r${reads++}`, "pkg/lib/a.ts")])
        : fauxAssistantMessage("done");
    },
  });
  tree(parent.cwd);
  await parent.session.prompt("go");
  parent.session.settingsManager.applyOverrides({
    compaction: { keepRecentTokens: 1 },
  });
  await parent.session.compact();
  const before = parent.requests.length;
  await parent.session.prompt("go");
  expect(sent(parent.requests[before]!)).toEqual([]);
  expect(paths(parent.requests.at(-1)!)).toEqual([
    "pkg/AGENTS.md",
    "pkg/lib/CLAUDE.md",
  ]);
});
