import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
    '<skill name="x">body</skill>',
    "one",
    "  ",
  ]);
  const current = session(dir, "c", 30, ["mine"]);
  expect(await olderPrompts(source(dir, current))).toEqual([
    "two",
    "three",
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
