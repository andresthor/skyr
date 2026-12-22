// What the main agent is doing, as skyr's chrome learns it from Pi's events.

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { openPanel } from "../src/ui/panel.js";
import { chromeOnFakePi } from "./working.js";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

test("agent_start records the start and agent_end clears it", () => {
  const { working, emit } = chromeOnFakePi();
  vi.setSystemTime(5_000);
  expect(working.state().since).toBeUndefined();
  emit("agent_start");
  expect(working.state().since).toBe(5_000);
  emit("agent_end");
  expect(working.state().since).toBeUndefined();
});

test("time spent waiting on a prompt is not the agent's: the run's time stands still while it waits", () => {
  const { working, emit } = chromeOnFakePi();
  vi.setSystemTime(1_000);
  emit("agent_start");
  vi.setSystemTime(4_000);
  emit("ui_prompt_start", { kind: "custom" });
  const elapsed = () => Date.now() - (working.state().since ?? 0);
  expect(elapsed()).toBe(3_000);
  vi.setSystemTime(54_000);
  expect(elapsed()).toBe(3_000);
  emit("ui_prompt_end", { kind: "custom" });
  vi.setSystemTime(56_000);
  expect(elapsed()).toBe(5_000);
  // A new run starts with no wait carried over
  emit("agent_end");
  vi.setSystemTime(60_000);
  emit("agent_start");
  vi.setSystemTime(61_000);
  expect(elapsed()).toBe(1_000);
});

test("a panel the user opened beside the run is no wait: the time goes on", async () => {
  const { working, emit } = chromeOnFakePi();
  vi.setSystemTime(1_000);
  emit("agent_start");
  let close = () => {};
  const elapsed = () => Date.now() - (working.state().since ?? 0);
  const box = openPanel(
    {
      custom: () => {
        emit("ui_prompt_start", { kind: "custom" });
        return new Promise((resolve) => {
          close = () => resolve(undefined as never);
        });
      },
    },
    { title: "box", rule: "off" },
    () => {
      throw new Error("never drawn here");
    },
  );
  vi.setSystemTime(9_000);
  expect(elapsed()).toBe(8_000);
  close();
  await box;
  emit("ui_prompt_end", { kind: "custom" });
  // The agent's own question still stops it
  emit("ui_prompt_start", { kind: "custom" });
  vi.setSystemTime(20_000);
  expect(elapsed()).toBe(8_000);
});

test("a tool runs from its start event to its end event; one called by another tool is ignored", () => {
  const { working, emit, start } = chromeOnFakePi();
  emit("agent_start");
  start("a", "bash", { command: "ls" });
  start("b", "read", { path: "x" }, "a");
  expect(working.state().tools).toEqual(["bash"]);
  emit("tool_execution_end", { toolCallId: "b" });
  expect(working.state().tools).toEqual(["bash"]);
  emit("tool_execution_end", { toolCallId: "a" });
  expect(working.state().tools).toEqual([]);
});

test("a session start or end forgets the last run", () => {
  const { working, emit, start } = chromeOnFakePi();
  for (const event of ["session_start", "session_shutdown"]) {
    emit("agent_start");
    start("a", "bash", { command: "ls" });
    emit(event);
    expect(working.state()).toEqual({ since: undefined, tools: [] });
  }
});
