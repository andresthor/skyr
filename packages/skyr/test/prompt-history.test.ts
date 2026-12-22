import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { olderPrompts } from "../src/prompt-history.js";
import { scratchDir } from "./session.js";

/** A session file of `prompts`, written at `age` seconds after the epoch. */
function session(
  dir: string,
  name: string,
  age: number,
  prompts: unknown[],
  cwd = "/work",
): string {
  const path = join(dir, `${name}.jsonl`);
  const entries = [
    { type: "session", cwd },
    ...prompts.map((content) => ({
      type: "message",
      message: { role: "user", content },
    })),
    { type: "message", message: { role: "assistant", content: "no" } },
  ];
  writeFileSync(
    path,
    `${entries.map((e) => JSON.stringify(e)).join("\n")}\n{"cut`,
  );
  utimesSync(path, age, age);
  return path;
}

const source = (dir: string, current?: string) => ({
  getCwd: () => "/work",
  getSessionDir: () => dir,
  getSessionFile: () => current,
});

test("earlier sessions' prompts come oldest first, once each, without this session's", async () => {
  const dir = scratchDir("history");
  session(dir, "a", 10, ["one", "two"]);
  session(dir, "b", 20, [
    [{ type: "text", text: "three" }],
    '<skill name="x" location="/s">\nbody\n</skill>\n\nthe args',
    "one",
    "  ",
  ]);
  const current = session(dir, "c", 30, ["mine"]);
  expect(await olderPrompts(source(dir, current))).toEqual([
    "two",
    "three",
    "/skill:x the args",
    "one",
  ]);
});

test("another folder's session is left out, and only the newest hundred are kept", async () => {
  const dir = scratchDir("history");
  session(dir, "other", 30, ["elsewhere"], "/other");
  session(
    dir,
    "long",
    20,
    Array.from({ length: 130 }, (_, i) => `p${i}`),
  );
  const found = await olderPrompts(source(dir));
  expect(found).toHaveLength(100);
  expect(found.at(0)).toBe("p30");
  expect(found.at(-1)).toBe("p129");
});

test("a folder with no sessions gives nothing", async () => {
  expect(await olderPrompts(source("/nowhere/at/all"))).toEqual([]);
});

test("what a headless run was given is cleaned before it reaches the editor", async () => {
  const dir = scratchDir("history");
  session(dir, "a", 10, ["one\r\n\ttwo \u001b[31mred\u001b[0m"]);
  expect(await olderPrompts(source(dir))).toEqual(["one\n    two red"]);
});

test("a session Pi itself wrote is read back", async () => {
  const dir = scratchDir("history");
  const manager = SessionManager.create("/work", dir);
  manager.appendMessage({ role: "user", content: "typed", timestamp: 1 });
  manager.appendMessage(fauxAssistantMessage("answer"));
  expect(await olderPrompts(source(dir))).toEqual(["typed"]);
});

test("a pipe, a folder or a dangling link among the sessions costs only itself", async () => {
  const dir = scratchDir("history");
  session(dir, "a", 10, ["kept"]);
  execFileSync("mkfifo", [join(dir, "pipe.jsonl")]);
  mkdirSync(join(dir, "folder.jsonl"));
  symlinkSync("/nowhere", join(dir, "gone.jsonl"));
  expect(await olderPrompts(source(dir))).toEqual(["kept"]);
});
