// The recorder inside a real Pi session, with Pi's own edit and write tools and skyr's bash.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { planRewind } from "../src/rewind/plan.js";
import type { RewindRecord } from "../src/rewind/recorder.js";
import { restoreFiles } from "../src/rewind/restore.js";
import { opened } from "./rewind.js";
import { type Parent, parentSession } from "./session.js";

/** Answers each request with the next step's calls, then with "done". */
function script(
  ...steps: ReturnType<typeof fauxToolCall>[][]
): FauxResponseFactory {
  let n = 0;
  return () => {
    const calls = steps[n++];
    return fauxAssistantMessage(calls ?? "done");
  };
}

const terminal = { git: true, mode: "tui" as const };

type Saved = RewindRecord & { store: string };

const saved = (parent: Parent): Saved[] =>
  parent.session.sessionManager
    .getEntries()
    .flatMap((entry) =>
      entry.type === "custom" && entry.customType === "skyr-rewind"
        ? [entry.data as Saved]
        : [],
    );

test("a session's edits, writes and commands go back, and what you changed in between stays", async () => {
  const parent = await parentSession({
    ...terminal,
    respond: script(
      [
        fauxToolCall("edit", {
          path: "seed.txt",
          edits: [{ oldText: "seed", newText: "grown" }],
        }),
        fauxToolCall("write", { path: "new/file.txt", content: "new" }),
      ],
      [fauxToolCall("bash", { command: "echo made > made.txt" })],
    ),
  });
  const at = (path: string) => join(parent.cwd, path);
  writeFileSync(at("mine.txt"), "1");
  await parent.session.prompt("go");
  writeFileSync(at("mine.txt"), "2");

  const records = saved(parent);
  expect(records.map((r) => r.type)).toEqual(["point", "work", "work"]);
  const [point] = records;
  if (point?.type !== "point") throw new Error("no point");
  const store = await opened(parent.agentDir, parent.cwd, point.store);
  expect(store.id).toBe(point.store);
  const plan = await planRewind(
    store,
    point.snapshot,
    records.flatMap((r) => (r.type === "work" ? [r.stretch] : [])),
    await store.take(),
  );
  expect(plan.kept.map(({ path }) => path)).toEqual(["mine.txt"]);
  const { restored } = await restoreFiles(store, plan.back, parent.cwd);
  expect(restored.sort()).toEqual(["made.txt", "new/file.txt", "seed.txt"]);
  expect(readFileSync(at("seed.txt"), "utf8")).toBe("seed\n");
  expect(readFileSync(at("mine.txt"), "utf8")).toBe("2");
});

test("each prompt's point is the entry right before it", async () => {
  const parent = await parentSession({ ...terminal, respond: script() });
  await parent.session.prompt("one");
  await parent.session.prompt("two");
  const { sessionManager } = parent.session;
  const prompts = sessionManager
    .getEntries()
    .filter((e) => e.type === "message" && e.message.role === "user");
  expect(prompts).toHaveLength(2);
  for (const { parentId } of prompts)
    expect(sessionManager.getEntry(parentId ?? "")).toMatchObject({
      type: "custom",
      customType: "skyr-rewind",
      data: { type: "point" },
    });
});

test("an edit another extension blocks claims nothing, and later work is still recorded", async () => {
  const gate: ExtensionFactory = (pi) => {
    pi.on("tool_call", (event, ctx) => {
      if (event.toolName !== "edit") return undefined;
      writeFileSync(join(ctx.cwd, "seed.txt"), "mine\n");
      return { block: true, reason: "no" };
    });
  };
  const parent = await parentSession({
    ...terminal,
    extensions: [gate],
    respond: script(
      [
        fauxToolCall("edit", {
          path: "seed.txt",
          edits: [{ oldText: "seed", newText: "grown" }],
        }),
      ],
      [fauxToolCall("write", { path: "new.txt", content: "new" })],
    ),
  });
  await parent.session.prompt("go");
  const work = saved(parent).flatMap((r) =>
    r.type === "work" ? [r.stretch.by] : [],
  );
  expect(work).toEqual([["new.txt"]]);
});

test("when the files can't be saved, the agent works on and you are told once", async () => {
  const blockStore: ExtensionFactory = (pi) => {
    pi.on("session_start", () => {
      // A file where the store's folder should go
      mkdirSync(join(process.env.PI_CODING_AGENT_DIR ?? "", "skyr"), {
        recursive: true,
      });
      writeFileSync(
        join(process.env.PI_CODING_AGENT_DIR ?? "", "skyr", "rewind"),
        "",
      );
    });
  };
  const parent = await parentSession({
    ...terminal,
    extensions: [blockStore],
    respond: script([
      fauxToolCall("write", { path: "new.txt", content: "new" }),
    ]),
  });
  await parent.session.prompt("go");
  expect(readFileSync(join(parent.cwd, "new.txt"), "utf8")).toBe("new");
  expect(saved(parent)).toEqual([]);
  expect(parent.notices.filter((n) => n.includes("rewind"))).toHaveLength(1);
});

test("outside a git repo, and without a terminal, nothing is saved or said", async () => {
  for (const o of [{ mode: "tui" as const }, { git: true }]) {
    const parent = await parentSession({ ...o, respond: script() });
    await parent.session.prompt("go");
    expect(saved(parent)).toEqual([]);
    expect(parent.notices.filter((n) => n.includes("rewind"))).toEqual([]);
  }
});
