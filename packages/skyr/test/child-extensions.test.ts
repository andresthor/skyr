// Extensions named for child sessions: they load, their handlers run, and nothing runs without them.
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { expect, onTestFinished, test } from "vitest";
import {
  call,
  parentSession,
  results,
  router,
  scratchDir,
  textOf,
} from "./session.js";

// Each case starts a session of its own
const TIMEOUT = 60_000;

/** Sets the variable for one test. */
function named(...paths: string[]): void {
  process.env.SKYR_CHILD_EXTENSIONS = paths.join(delimiter);
  onTestFinished(() => {
    delete process.env.SKYR_CHILD_EXTENSIONS;
  });
}

/** An extension that logs its life to `<dir>/log` and blocks reads under `<dir>/closed`. */
function guard(dir: string, name = "guard.ts"): string {
  const path = join(dir, name);
  writeFileSync(
    path,
    `import { appendFileSync } from "node:fs";
const log = (line) => appendFileSync(${JSON.stringify(join(dir, "log"))}, line + "\\n");
export default (pi) => {
  pi.on("session_start", () => log("start"));
  pi.on("session_shutdown", () => log("stop"));
  pi.on("tool_call", (event) => {
    log(event.toolName);
    if (String(event.input.path).includes("closed")) return { block: true, reason: "closed here" };
  });
};
`,
  );
  return path;
}
const logOf = (dir: string) =>
  existsSync(join(dir, "log"))
    ? readFileSync(join(dir, "log"), "utf8").trim().split("\n")
    : [];

/** A child that reads `path` and answers with what the read returned. */
const reads =
  (path: string): FauxResponseFactory =>
  (context) => {
    const result = context.messages.find((m) => m.role === "toolResult");
    return result
      ? fauxAssistantMessage(`read gave: ${textOf(result)}`)
      : fauxAssistantMessage(fauxToolCall("read", { path }), {
          stopReason: "toolUse",
        });
  };

/** What the parent's model reads from one subagent call whose child answers with `child`. */
async function answerOf(child: FauxResponseFactory): Promise<string> {
  const parent = await parentSession({
    respond: router([call({ prompt: "look" })], child),
  });
  await parent.session.prompt("go");
  const result = results(parent.session).get("look");
  return result ? textOf(result) : "";
}
const childReads = (path: string) => answerOf(reads(path));

test(
  "a named extension's tool_call handler runs in the child, and its block reaches the child's model",
  async () => {
    const dir = scratchDir("ext");
    writeFileSync(join(dir, "closed.txt"), "SECRET");
    writeFileSync(join(dir, "open.txt"), "PLAIN");
    named(guard(dir));
    const refused = await childReads(join(dir, "closed.txt"));
    expect(refused).toContain("closed here");
    expect(refused).not.toContain("SECRET");
    expect(await childReads(join(dir, "open.txt"))).toContain("PLAIN");
    expect(logOf(dir)).toEqual([
      "start",
      "read",
      "stop",
      "start",
      "read",
      "stop",
    ]);
  },
  TIMEOUT,
);

test(
  "without the variable, or with an empty one, a child loads no extension",
  async () => {
    const dir = scratchDir("ext");
    writeFileSync(join(dir, "closed.txt"), "SECRET");
    guard(dir);
    expect(await childReads(join(dir, "closed.txt"))).toContain("SECRET");
    named("", " ");
    expect(await childReads(join(dir, "closed.txt"))).toContain("SECRET");
    expect(logOf(dir)).toEqual([]);
  },
  TIMEOUT,
);

test(
  "every extension of a list loads, a linked one too",
  async () => {
    const [a, b] = [scratchDir("ext"), scratchDir("ext")];
    const link = join(b, "link.ts");
    symlinkSync(guard(b), link);
    named(guard(a), link);
    await childReads(join(a, "x"));
    expect([logOf(a), logOf(b)]).toEqual([
      ["start", "read", "stop"],
      ["start", "read", "stop"],
    ]);
  },
  TIMEOUT,
);

test(
  "a named extension that cannot do its work stops the child before any request, and the model is told why",
  async () => {
    const dir = scratchDir("ext");
    const file = (name: string, text: string) => {
      writeFileSync(join(dir, name), text);
      return join(dir, name);
    };
    for (const [entry, why] of [
      [join(dir, "missing.ts"), /missing\.ts/],
      [dir, /ext-\w+/],
      ["guard.ts", /"guard\.ts" is not an absolute path/],
      [file("broken.ts", "export default ("), /broken\.ts/],
      [file("throws.ts", 'throw new Error("no luck");'), /no luck/],
      [
        file(
          "late.ts",
          'export default (pi) => pi.on("session_start", () => { throw new Error("not ready"); });',
        ),
        /late\.ts failed: not ready/,
      ],
    ] as const) {
      named(guard(dir), entry);
      const asked: string[] = [];
      const said = await answerOf(() => {
        asked.push(entry);
        return fauxAssistantMessage("ran");
      });
      expect(said).toContain("no subagent can start");
      expect(said).toContain("do the work without one");
      expect(said).toMatch(why);
      expect(asked).toEqual([]);
    }
  },
  TIMEOUT,
);
