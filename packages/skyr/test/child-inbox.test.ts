// Messages for a running child: a message reported `taken` is read, unless the run fails or is stopped.
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  type ExtensionFactory,
  getPackageDir,
} from "@earendil-works/pi-coding-agent";
import { expect, onTestFinished, test, vi } from "vitest";
import { readMessages } from "../src/subagent/child/main.js";
import { processRunner } from "../src/subagent/child/proc-runner.js";
import { runChildSession } from "../src/subagent/child/spec-session.js";
import type {
  ChildEvent,
  ChildSpec,
  Deliver,
  Message,
} from "../src/subagent/child/types.js";
import { scratchDir, textOf } from "./session.js";

vi.setConfig({ testTimeout: 60_000 });

const spec = (o: Partial<ChildSpec> = {}): ChildSpec => ({
  id: "child-id",
  cwd: scratchDir("inbox"),
  model: "faux-1",
  thinkingLevel: undefined,
  tools: ["ls"],
  systemPrompt: "",
  task: "the task",
  trusted: false,
  description: "run",
  ...o,
});

/** What the model was told as the user, in order, without the task. */
const told = (context: TranscriptContext) =>
  context.messages
    .filter((m) => m.role === "user")
    .map(textOf)
    .slice(1);

/**
 * One in-process child on faux, its n-th request answered by `turns[n]`. `send` writes to it, as
 * its parent would; `log` holds what it reported and each request, in the order they happened.
 */
function child(
  turns: ((send: Deliver) => ReturnType<FauxResponseFactory>)[],
  o: {
    extension?: (send: Deliver) => ExtensionFactory;
    onListen?: (send: Deliver) => void;
    onEvent?: (event: ChildEvent, send: Deliver) => void;
    signal?: AbortSignal;
    /** A reply cut at 1 is one Pi doesn't take for a full context and retry. */
    maxTokens?: number;
  } = {},
) {
  const log: string[] = [];
  const requests: TranscriptContext[] = [];
  let deliver: Deliver = () => {};
  const send: Deliver = (message) => deliver(message);
  const faux = fauxProvider(
    o.maxTokens === undefined
      ? {}
      : { models: [{ id: "faux-1", maxTokens: o.maxTokens }] },
  );
  faux.setResponses(
    Array.from({ length: 20 }, () => (context: TranscriptContext) => {
      requests.push(context);
      log.push("request");
      const turn = turns[requests.length - 1];
      return turn ? turn(send) : fauxAssistantMessage("more");
    }),
  );
  const result = runChildSession(spec(), {
    providers: {
      getRegisteredProviderIds: () => ["faux"],
      getRegisteredNativeProvider: () => faux.provider,
      getRegisteredProviderConfig: () => undefined,
    },
    registerTools: o.extension?.(send) ?? (() => {}),
    signal: o.signal ?? new AbortController().signal,
    onEvent: (event) => {
      if (event.type === "heard") log.push(`${event.id} ${event.state}`);
      o.onEvent?.(event, send);
    },
    listen: (into) => {
      deliver = into;
      o.onListen?.(send);
    },
  });
  return { result, log, requests, send };
}

const note = (id: string, text = id): Message => ({ id, text });
const later = () => new Promise((resolve) => setTimeout(resolve, 20));

test("a message sent before the child's run has started is in its first request", async () => {
  const run = child([() => fauxAssistantMessage("done")], {
    onListen: (send) => send(note("a", "look in lib")),
  });
  const result = await run.result;

  expect(result.status).toBe("done");
  expect(run.requests).toHaveLength(1);
  expect(told(run.requests[0]!)).toEqual([
    expect.stringContaining("\nlook in lib"),
  ]);
  expect(run.log.filter((l) => l !== "request").sort()).toEqual([
    "a read",
    "a taken",
  ]);
});

test("a message sent during a tool call is taken at once and read before the next request", async () => {
  const run = child(
    [
      () => fauxAssistantMessage(fauxToolCall("ls", {})),
      () => fauxAssistantMessage("done"),
    ],
    {
      onEvent: (event, send) => {
        if (event.type === "tool") send(note("a"));
      },
    },
  );
  await run.result;

  expect(run.log).toEqual(["request", "a taken", "a read", "request"]);
  expect(told(run.requests[1]!)).toHaveLength(1);
});

test("messages sent during the last model call each reach one further request, in order", async () => {
  const run = child([
    async (send) => {
      send(note("a"));
      send(note("b"));
      await later();
      return fauxAssistantMessage("first answer");
    },
    () => fauxAssistantMessage("second"),
    () => fauxAssistantMessage("third"),
  ]);
  const result = await run.result;

  const last = run.requests.at(-1)!;
  expect(told(last).map((t) => t.split("\n")[1])).toEqual(["a", "b"]);
  expect(run.log.filter((l) => l.endsWith("read"))).toEqual([
    "a read",
    "b read",
  ]);
  expect(result.status).toBe("done");
});

/** Sends once the run is past its last look at the queue, where only another prompt delivers. */
const atSettle =
  (...messages: Message[]) =>
  (send: Deliver): ExtensionFactory =>
  (pi) => {
    let sent = false;
    pi.on("agent_settled", () => {
      if (sent) return;
      sent = true;
      for (const message of messages) send(message);
    });
  };

test("messages sent after the last model call get a prompt of their own, and its answer is the run's", async () => {
  const run = child(
    [
      () => fauxAssistantMessage("first answer"),
      () => fauxAssistantMessage("answer with them"),
    ],
    { extension: atSettle(note("a"), note("b", "/not-a-command")) },
  );
  const result = await run.result;

  expect(run.requests).toHaveLength(2);
  const [both] = told(run.requests[1]!);
  expect(both).toContain("\na\n");
  expect(both).toContain("\n/not-a-command");
  expect(run.log).toEqual([
    "request",
    "a taken",
    "b taken",
    "a read",
    "b read",
    "request",
  ]);
  expect(result).toMatchObject({ status: "done", text: "answer with them" });
});

test("a late message an extension then keeps from the model leaves the finished answer, with why", async () => {
  const run = child([() => fauxAssistantMessage("first answer")], {
    extension: (send) => (pi) => {
      atSettle(note("a", "late"))(send)(pi);
      let seen = 0;
      pi.on("input", (event) => {
        if (!event.text.includes("late")) return { action: "continue" };
        seen += 1;
        return { action: seen === 1 ? "continue" : "handled" };
      });
    },
  });
  const result = await run.result;

  expect(result).toMatchObject({
    status: "done",
    text: "first answer",
    error: undefined,
    late: expect.stringContaining("kept a message"),
  });
  expect(run.log).toContain("a taken");
  expect(run.log).not.toContain("a read");
});

test("a late message whose turn fails at the provider leaves the finished answer, with why", async () => {
  const run = child(
    [
      () => fauxAssistantMessage("first answer"),
      () =>
        fauxAssistantMessage("half of", {
          stopReason: "error",
          errorMessage: "400 invalid request",
        }),
    ],
    { extension: atSettle(note("a")) },
  );

  expect(await run.result).toMatchObject({
    status: "done",
    text: "first answer",
    error: undefined,
    late: "400 invalid request",
  });
});

test("a message sent during the last model call whose turn fails leaves the finished answer, with why", async () => {
  const run = child([
    async (send) => {
      send(note("a"));
      await later();
      return fauxAssistantMessage("first answer");
    },
    () =>
      fauxAssistantMessage("half of", {
        stopReason: "error",
        errorMessage: "400 invalid request",
      }),
  ]);

  expect(await run.result).toMatchObject({
    status: "done",
    text: "first answer",
    error: undefined,
    late: "400 invalid request",
  });
  expect(run.requests).toHaveLength(2);
});

test("an empty reply to a late message leaves the finished answer, also when a later one's turn fails", async () => {
  const empty = () => fauxAssistantMessage("");
  const one = child([() => fauxAssistantMessage("first answer"), empty], {
    extension: atSettle(note("a")),
  });
  expect(await one.result).toMatchObject({
    status: "done",
    text: "first answer",
    late: "it ended without an answer",
  });

  const two = child(
    [
      () => fauxAssistantMessage("first answer"),
      async (send) => {
        send(note("b"));
        await later();
        return empty();
      },
      () =>
        fauxAssistantMessage("", { stopReason: "error", errorMessage: "400" }),
    ],
    { extension: atSettle(note("a")) },
  );
  expect(await two.result).toMatchObject({ text: "first answer", late: "400" });
});

test("a run that got no message fails as before, also when a server ended its tool call with stop", async () => {
  const run = child([
    () =>
      fauxAssistantMessage(
        [
          { type: "text", text: "Let me look at the files." },
          fauxToolCall("ls", {}),
        ],
        { stopReason: "stop" },
      ),
    () =>
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "400 invalid request",
      }),
  ]);
  const result = await run.result;

  expect(run.requests).toHaveLength(2);
  expect(result).toMatchObject({
    status: "failed",
    error: "400 invalid request",
  });
  expect(result.late).toBeUndefined();
});

test("a message read in the middle of the work does not make a later failure an answer", async () => {
  const run = child(
    [
      () => fauxAssistantMessage(fauxToolCall("ls", {})),
      () =>
        fauxAssistantMessage("", { stopReason: "error", errorMessage: "x" }),
    ],
    {
      onEvent: (event, send) => {
        if (event.type === "tool") send(note("a"));
      },
    },
  );

  expect((await run.result).status).toBe("failed");
});

test("an answer cut at the output limit survives a failed late turn, and a late turn cut before any text says so", async () => {
  const cut = (text: string) =>
    fauxAssistantMessage(text, { stopReason: "length" });
  const failed = child(
    [
      () => cut("long cut answer"),
      () =>
        fauxAssistantMessage("", { stopReason: "error", errorMessage: "400" }),
    ],
    { extension: atSettle(note("a")), maxTokens: 1 },
  );
  expect(await failed.result).toMatchObject({
    status: "done",
    text: "long cut answer",
    late: "400",
  });

  const empty = child(
    [() => fauxAssistantMessage("first answer"), () => cut("")],
    { extension: atSettle(note("a")), maxTokens: 1 },
  );
  expect(await empty.result).toMatchObject({
    text: "first answer",
    late: "it ended without an answer",
  });
});

test("a run that never gave an answer has no late reason", async () => {
  const run = child([() => fauxAssistantMessage("")]);
  const result = await run.result;

  expect(result).toMatchObject({ status: "done", text: undefined });
  expect(result.late).toBeUndefined();
});

test("a stop during a late message's turn is still a stop", async () => {
  const stop = new AbortController();
  const run = child(
    [
      () => fauxAssistantMessage("first answer"),
      () => {
        stop.abort();
        return fauxAssistantMessage("cut", { stopReason: "aborted" });
      },
    ],
    { extension: atSettle(note("a")), signal: stop.signal },
  );
  const result = await run.result;

  expect(result.status).toBe("aborted");
  expect(result.late).toBeUndefined();
});

test("a message an extension takes at once is never reported", async () => {
  const run = child(
    [
      async (send) => {
        send(note("a", "drop this"));
        await later();
        return fauxAssistantMessage("done");
      },
    ],
    {
      extension: () => (pi) =>
        void pi.on("input", (event) => ({
          action: event.text.includes("drop") ? "handled" : "continue",
        })),
    },
  );
  await run.result;

  expect(run.log).toEqual(["request"]);
});

test("a stopped child reads nothing more and prompts no further", async () => {
  const stop = new AbortController();
  const run = child(
    [
      async (send) => {
        send(note("a"));
        await later();
        stop.abort();
        return fauxAssistantMessage("cut", { stopReason: "aborted" });
      },
    ],
    { signal: stop.signal },
  );
  const result = await run.result;

  expect(result.status).toBe("aborted");
  expect(run.requests).toHaveLength(1);
  expect(run.log).not.toContain("a read");
});

test("a message sent after the child has ended is not reported", async () => {
  const run = child([() => fauxAssistantMessage("done")]);
  await run.result;
  run.send(note("late"));
  await later();

  expect(run.log).toEqual(["request"]);
});

test("only whole lines that are messages reach the child, a line separator inside one included", async () => {
  const input = new PassThrough();
  const got: Message[] = [];
  readMessages(input, (message) => got.push(message));
  const line = JSON.stringify({
    v: 1,
    id: "a",
    text: "one\u2028two\u2029three",
  });
  input.write("nonsense\n\n{}\n");
  input.write(`${JSON.stringify({ v: 2, id: "b", text: "other version" })}\n`);
  input.write(line.slice(0, 10));
  input.write(`${line.slice(10)}\n{"v":1,"id":"torn"`);
  input.end();
  await vi.waitFor(() => expect(input.readableEnded).toBe(true));

  expect(got).toEqual([{ id: "a", text: "one\u2028two\u2029three" }]);
});

/**
 * An OpenAI-style model on localhost for a child in its own process. Every answer is "done"; the
 * first waits until `gate` opens. `asked` holds each request's body.
 */
async function localModel(gate: Promise<void>) {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", async () => {
      asked.push(body);
      if (asked.length === 1) await gate;
      const chunk = (delta: object, finish: string | null) =>
        `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        `${chunk({ role: "assistant", content: "done" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const models = join(process.env.PI_CODING_AGENT_DIR ?? "", "models.json");
  writeFileSync(
    models,
    JSON.stringify({
      providers: {
        local: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: "openai-completions",
          apiKey: "test-key",
          models: [{ id: "m" }],
        },
      },
    }),
  );
  onTestFinished(() => void server.close());
  return { asked };
}

const entry = fileURLToPath(
  new URL("../src/subagent/child/main.ts", import.meta.url),
);
const jiti = () =>
  pathToFileURL(
    join(
      dirname(
        createRequire(join(getPackageDir(), "package.json")).resolve(
          "jiti/package.json",
        ),
      ),
      "lib",
      "jiti-register.mjs",
    ),
  ).href;

test("a child in its own process takes a message on stdin, reports it, and ends with stdin still open", async () => {
  let open!: () => void;
  const model = await localModel(
    new Promise((resolve) => {
      open = resolve;
    }),
  );
  const states: string[] = [];
  const running = processRunner(entry, { loader: ["--import", jiti()] }).run(
    spec({ model: "local/m" }),
    new AbortController().signal,
    (event) => {
      if (event.type !== "heard") return;
      states.push(event.state);
      if (event.state === "taken") open();
    },
    (deliver) => deliver(note("a", "look in lib\u2028and test")),
  );

  expect((await running).status).toBe("done");
  expect(states.at(-1)).toBe("read");
  expect(model.asked.join("")).toContain("look in lib\u2028and test");
}, 180_000);

test("a child in its own process runs as before with stdin at /dev/null", async () => {
  await localModel(Promise.resolve());
  const dir = scratchDir("job");
  writeFileSync(
    join(dir, "spec.json"),
    JSON.stringify(spec({ model: "local/m" })),
  );
  const proc = spawn(process.execPath, ["--import", jiti(), entry, dir], {
    stdio: "ignore",
  });
  const code = await new Promise((resolve) => proc.once("exit", resolve));

  expect(code).toBe(0);
  expect(
    JSON.parse(readFileSync(join(dir, "result.json"), "utf8")),
  ).toMatchObject({ status: "done", text: "done" });
}, 180_000);
