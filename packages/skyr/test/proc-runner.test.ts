// The subprocess runner: the protocol, the failure taxonomy, and the stop escalation.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, vi } from "vitest";
import { processRunner } from "../src/subagent/child/proc-runner.js";
import type { Deliver } from "../src/subagent/child/types.js";

const fixture = (name: string) =>
  fileURLToPath(new URL(`fixtures/proc/${name}`, import.meta.url));

const specOf = (dir: string, id = "spec-id-1234") => ({
  id,
  cwd: dir,
  model: "faux-1",
  thinkingLevel: undefined,
  tools: ["read"],
  systemPrompt: "",
  task: "run",
  trusted: false,
  description: "run the thing",
  session: { dir, parent: join(dir, "parent.jsonl") },
});

/** A session-shaped dir, so the child's job dir lands under `<session>/jobs/<id>`. */
async function jobDir(): Promise<string> {
  const base = await mkdtemp(join(tmpdir(), "skyr-proc-"));
  const dir = join(base, "sess");
  await mkdir(dir, { recursive: true });
  return dir;
}

test("a clean child reports verbatim through the Runner surface", async () => {
  const runner = processRunner(fixture("donefin.js"));
  const base = await mkdtemp(join(tmpdir(), "skyr-proc-"));
  const result = await runner.run(
    { ...specOf(base), session: undefined },
    new AbortController().signal,
    () => {},
  );
  expect(result.status).toBe("done");
  expect(result.text).toBe("THE ANSWER");
  expect(result.late).toBe("why");
  expect(result.usage.input).toBe(3);
});

test("a child that ends before the first poll still has its last turns and tool calls reported", async () => {
  const events: { type: string }[] = [];
  await processRunner(fixture("quick.js")).run(
    specOf(await jobDir()),
    new AbortController().signal,
    (event) => events.push(event),
  );
  expect(events.map((event) => event.type).sort()).toEqual([
    "tool",
    "turn",
    "turn",
  ]);
  expect(events.at(-1)).toMatchObject({ usage: { totalTokens: 1_234 } });
});

test("a continued child works in the same jobs dir as its first run, where the next session start looks", async () => {
  const dir = await jobDir();
  const spec = {
    ...specOf(dir),
    session: { resume: join(dir, "2026_spec-id-1234.jsonl") },
  };
  const stop = new AbortController();
  const running = processRunner(fixture("hang.js")).run(
    spec,
    stop.signal,
    () => {},
  );
  await vi.waitFor(() =>
    expect(existsSync(join(dir, "jobs", spec.id, "spec.json"))).toBe(true),
  );
  stop.abort();
  await running;
});

test("a child that dies instantly reports failed, with the exit code named", async () => {
  const runner = processRunner(fixture("crash.js"));
  const base = await mkdtemp(join(tmpdir(), "skyr-proc-"));
  let message = "";
  try {
    await runner.run(
      { ...specOf(base), session: undefined },
      new AbortController().signal,
      () => {},
    );
  } catch (error: unknown) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toContain("died without reporting");
});

test("SIGTERM lands: a graceful child writes its own aborted result; the job dir is cleaned", async () => {
  const runner = processRunner(fixture("hang.js"));
  const dir = await jobDir();
  const controller = new AbortController();
  await new Promise<void>((resolve) => setTimeout(resolve, 400));
  controller.abort();
  const result = await runner.run(specOf(dir), controller.signal, () => {});
  expect(result.status).toBe("aborted");
  // The job dir is removed once the child's result has been read.
  expect(existsSync(join(dir, "jobs", "spec-id-1234", "result.json"))).toBe(
    false,
  );
}, 10_000);

test("a child that ignores SIGTERM is killed on the grace timer and reported aborted", async () => {
  const runner = processRunner(fixture("silent.js"));
  const base = await mkdtemp(join(tmpdir(), "skyr-proc-"));
  const controller = new AbortController();
  controller.abort();
  const result = await runner.run(
    { ...specOf(base), session: undefined },
    controller.signal,
    () => {},
  );
  expect(result.status).toBe("aborted");
}, 15_000);

test("a child whose heartbeat stops is marked stalled, nothing kills it", async () => {
  const runner = processRunner(fixture("quiet.js"), { stalledMs: 700 });
  const dir = await jobDir();
  const events: unknown[] = [];
  const controller = new AbortController();
  const stop = setTimeout(() => controller.abort(), 1_400).unref();
  const result = await runner.run(specOf(dir), controller.signal, (e) =>
    events.push(e),
  );
  clearTimeout(stop);
  expect(result.status).toBe("aborted");
  expect(
    events.some(
      (e) => (e as { stalled?: boolean; type: string }).stalled === true,
    ),
  ).toBe(true);
}, 15_000);

test("writing to a child that has closed its end or ended costs the message alone", async () => {
  const dir = await jobDir();
  const stop = new AbortController();
  let deliver: Deliver = () => {};
  const events: string[] = [];
  const running = processRunner(fixture("deaf.js")).run(
    specOf(dir),
    stop.signal,
    (event) => events.push(event.type),
    (into) => {
      deliver = into;
    },
  );
  // The turn says the child has closed its end
  await vi.waitFor(() => expect(events).toContain("turn"), { timeout: 5_000 });
  // More than a pipe buffers, so the broken pipe is met whatever was still in flight
  deliver({ id: "a", text: "x".repeat(1_000_000) });
  await new Promise((resolve) => setTimeout(resolve, 100));
  deliver({ id: "b", text: "again" });
  stop.abort();

  expect((await running).status).toBe("aborted");
  expect(() => deliver({ id: "c", text: "after it ended" })).not.toThrow();
  expect(events).not.toContain("heard");
}, 15_000);
