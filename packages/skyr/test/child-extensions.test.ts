// Extensions named for child sessions: they load, their handlers run, and a child never runs without them.
import {
  existsSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { expect, onTestFinished, test, vi } from "vitest";
import { processRunner } from "../src/subagent/child/proc-runner.js";
import { runChildSession } from "../src/subagent/child/spec-session.js";
import type { ChildSpec } from "../src/subagent/child/types.js";
import {
  call,
  childIds,
  parentSession,
  results,
  router,
  scratchDir,
  scriptTurns,
  textOf,
} from "./session.js";

// Each case starts sessions of its own
vi.setConfig({ testTimeout: 60_000 });

/** Sets the variable for one test. */
function named(...paths: string[]): void {
  process.env.SKYR_CHILD_EXTENSIONS = paths.join(delimiter);
  onTestFinished(() => {
    delete process.env.SKYR_CHILD_EXTENSIONS;
  });
}

/** An extension that logs its life to `<dir>/log` and blocks reads of a path with "closed" in it. */
function guard(dir: string): string {
  const path = join(dir, "guard.ts");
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

/** A child that reads `path` on each run and answers with what the read returned. */
const reads =
  (path: string): FauxResponseFactory =>
  (context) => {
    const last = context.messages.at(-1);
    return last?.role === "toolResult"
      ? fauxAssistantMessage(`read gave: ${textOf(last)}`)
      : fauxAssistantMessage(fauxToolCall("read", { path }));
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

test("a named extension's tool_call handler runs in the child, and its block reaches the child's model", async () => {
  const dir = scratchDir("ext");
  writeFileSync(join(dir, "closed.txt"), "SECRET");
  writeFileSync(join(dir, "open.txt"), "PLAIN");
  named(guard(dir));
  const refused = await answerOf(reads(join(dir, "closed.txt")));
  expect(refused).toContain("closed here");
  expect(refused).not.toContain("SECRET");
  expect(await answerOf(reads(join(dir, "open.txt")))).toContain("PLAIN");
  expect(logOf(dir)).toEqual([
    "start",
    "read",
    "stop",
    "start",
    "read",
    "stop",
  ]);
});

test("an empty variable names nothing", async () => {
  const dir = scratchDir("ext");
  writeFileSync(join(dir, "closed.txt"), "SECRET");
  named("", " ");
  expect(await answerOf(reads(join(dir, "closed.txt")))).toContain("SECRET");
});

test("every extension of a list loads, and one named twice, as a file and as a link, loads once", async () => {
  const [a, b] = [scratchDir("ext"), scratchDir("ext")];
  const file = guard(b);
  const link = join(b, "link.ts");
  symlinkSync(file, link);
  named(guard(a), link, file);
  await answerOf(reads(join(a, "x")));
  expect([logOf(a), logOf(b)]).toEqual([
    ["start", "read", "stop"],
    ["start", "read", "stop"],
  ]);
});

test("a child continued by id loads the extensions again", async () => {
  const dir = scratchDir("ext");
  writeFileSync(join(dir, "closed.txt"), "SECRET");
  named(guard(dir));
  const parent = await parentSession({
    respond: scriptTurns(
      reads(join(dir, "closed.txt")),
      () => fauxAssistantMessage(call({ prompt: "look" })),
      (context) =>
        fauxAssistantMessage(
          call({ prompt: "again", continue: childIds(context)[0] }),
        ),
    ),
  });
  await parent.session.prompt("go");
  for (const id of ["look", "again"]) {
    const result = results(parent.session).get(id);
    expect(result && textOf(result)).toContain("closed here");
  }
  expect(logOf(dir)).toHaveLength(6);
});

test("a named extension that cannot do its work stops the child before any request, and the model is told why", async () => {
  const dir = scratchDir("ext");
  const file = (name: string, text: string) => {
    writeFileSync(join(dir, name), text);
    return join(dir, name);
  };
  const empty = scratchDir("empty");
  for (const [entry, why] of [
    [join(dir, "missing.ts"), /missing\.ts/],
    [empty, /test-empty-/],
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
    let asked = 0;
    const said = await answerOf(() => {
      asked += 1;
      return fauxAssistantMessage("ran");
    });
    expect(said).toContain("no subagent can start");
    expect(said).toContain("do the work without one");
    expect(said).toMatch(why);
    expect(asked).toBe(0);
  }
});

const SPEC: ChildSpec = {
  id: "child-id",
  cwd: process.cwd(),
  model: "faux-1",
  thinkingLevel: undefined,
  tools: ["read"],
  systemPrompt: "",
  task: "look",
  trusted: false,
  description: "look",
};

test("a child in its own process does not run without a named extension either", async () => {
  const models = join(process.env.PI_CODING_AGENT_DIR ?? "", "models.json");
  writeFileSync(
    models,
    JSON.stringify({
      providers: {
        local: {
          baseUrl: "http://localhost:0/v1",
          api: "openai-completions",
          apiKey: "test-key",
          models: [{ id: "m" }],
        },
      },
    }),
  );
  onTestFinished(() => rmSync(models));
  named(join(scratchDir("ext"), "missing.ts"));
  const pi = createRequire(join(getPackageDir(), "package.json"));
  const loader = pathToFileURL(
    join(dirname(pi.resolve("jiti/package.json")), "lib", "jiti-register.mjs"),
  ).href;
  const entry = fileURLToPath(
    new URL("../src/subagent/child/main.ts", import.meta.url),
  );
  const result = await processRunner(entry, {
    loader: ["--import", loader],
  }).run({ ...SPEC, model: "local/m" }, new AbortController().signal, () => {});
  expect(result.status).toBe("failed");
  expect(result.error).toMatch(/no subagent can start: .*missing\.ts/);
});

/** One child run in this process under an extension with this body, which may call `mark()`. */
function childUnder(body: string) {
  const dir = scratchDir("ext");
  const path = join(dir, "ext.ts");
  writeFileSync(
    path,
    `import { writeFileSync } from "node:fs";
const mark = () => writeFileSync(${JSON.stringify(join(dir, "mark"))}, "");
export default (pi) => { ${body} };
`,
  );
  named(path);
  const faux = fauxProvider();
  faux.setResponses([
    () => fauxAssistantMessage("the answer"),
    () => fauxAssistantMessage("one more"),
  ]);
  const stop = new AbortController();
  return {
    result: runChildSession(SPEC, {
      providers: {
        getRegisteredProviderIds: () => ["faux"],
        getRegisteredNativeProvider: () => faux.provider,
        getRegisteredProviderConfig: () => undefined,
      },
      registerTools: () => {},
      signal: stop.signal,
      onEvent: () => {},
    }),
    stop,
    asked: () => faux.state.callCount,
    marked: () =>
      vi.waitFor(() => expect(existsSync(join(dir, "mark"))).toBe(true), {
        timeout: 30_000,
      }),
  };
}

test("a stop while an extension starts ends the child before any request, also when the start hangs", async () => {
  const child = childUnder(
    'pi.on("session_start", () => { mark(); return new Promise(() => {}); });',
  );
  const ended = expect(child.result).rejects.toThrow(/abort/i);
  await child.marked();
  child.stop.abort();
  await ended;
  expect(child.asked()).toBe(0);
});

test("an extension that hangs in session_shutdown does not hold back the answer", async () => {
  const child = childUnder(
    'pi.on("session_shutdown", () => new Promise(() => {}));',
  );
  expect(await child.result).toMatchObject({
    status: "done",
    text: "the answer",
  });
});

test("a handler that fails after the start fails the run and is named", async () => {
  const child = childUnder(
    'pi.on("message_end", () => { throw new Error("lost it"); });',
  );
  const result = await child.result;
  expect(result.status).toBe("failed");
  expect(result.error).toMatch(/stopped working: .*ext\.ts failed: lost it/);
});

test("a stop before the child's first request ends it there", async () => {
  const child = childUnder(
    'pi.on("input", async () => { mark(); await new Promise((r) => setTimeout(r, 1000)); });',
  );
  await child.marked();
  child.stop.abort();
  expect((await child.result).status).toBe("aborted");
  expect(child.asked()).toBe(0);
});

test("an extension that fails before the child's first request leaves it unsent", async () => {
  const child = childUnder(
    'pi.on("input", () => { throw new Error("lost it"); });',
  );
  expect((await child.result).status).toBe("failed");
  expect(child.asked()).toBe(0);
});

test("a handler that gives up because of a stop is no failed extension", async () => {
  const child = childUnder(
    `pi.on("message_end", (event, ctx) => event.message.role !== "user" ? undefined : new Promise((_, reject) => {
      ctx.signal.addEventListener("abort", () => reject(new Error("gave up")));
      mark();
    }));`,
  );
  await child.marked();
  child.stop.abort();
  expect(await child.result).toMatchObject({
    status: "aborted",
    error: expect.not.stringContaining("gave up"),
  });
});

test("a handler that fails in agent_end fails the run, and one it queued after it never starts", async () => {
  const child = childUnder(
    `let ended = false;
    pi.on("agent_end", () => {
      if (ended) return;
      ended = true;
      pi.sendUserMessage("go on", { deliverAs: "followUp" });
      throw new Error("lost it");
    });`,
  );
  const result = await child.result;
  expect(result.status).toBe("failed");
  expect(result.error).toContain("lost it");
  expect(child.asked()).toBe(1);
});
