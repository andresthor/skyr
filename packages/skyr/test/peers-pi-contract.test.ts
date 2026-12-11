// Pi behaviour peer delivery rests on, with skyr's own reading of the settle boundary. A failure here after a Pi upgrade means the design
// changes, not the test.
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  defineTool,
  type ExtensionAPI,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { expect, test } from "vitest";
import { unread as unreadPeer } from "../src/peers/inbox.js";
import { parentSession, textOf } from "./session.js";

const note = (text: string) => ({
  customType: "probe",
  content: [{ type: "text" as const, text }],
  display: false,
});

/** An extension that only hands its API out. */
function probe(): { factory: ExtensionFactory; api: () => ExtensionAPI } {
  let api: ExtensionAPI | undefined;
  return {
    factory: (pi) => {
      api = pi;
    },
    api: () => {
      if (!api) throw new Error("probe extension not loaded");
      return api;
    },
  };
}

const mentions = (
  request: { messages: Parameters<typeof textOf>[0][] },
  text: string,
) => request.messages.filter((m) => textOf(m).includes(text)).length;

test("a context-only message sent while a tool runs is in the next request of the same run", async () => {
  const p = probe();
  const work = defineTool({
    name: "work",
    label: "work",
    description: "Does work.",
    parameters: Type.Object({}),
    async execute() {
      p.api().sendMessage(note("note-A"), { triggerTurn: false });
      return { content: [{ type: "text", text: "worked" }], details: {} };
    },
  });
  const { requests, session } = await parentSession({
    respond: (context) =>
      context.messages.at(-1)?.role === "user" &&
      !context.messages.some((m) => m.role === "toolResult")
        ? fauxAssistantMessage([fauxToolCall("work", {}, { id: "w" })])
        : fauxAssistantMessage("done"),
    customTools: [work],
    extensions: [p.factory],
  });
  await session.prompt("go");

  expect(requests).toHaveLength(2);
  expect(mentions(requests[0]!, "note-A")).toBe(0);
  expect(mentions(requests[1]!, "note-A")).toBe(1);
});

test("a context-only message sent during the final answer is visible to agent_before_settle, and a continuation reads it once", async () => {
  const p = probe();
  const seen: boolean[] = [];
  const settle: ExtensionFactory = (pi) => {
    pi.on("agent_before_settle", (event) => {
      const unread = unreadPeer(event.context, "probe");
      seen.push(unread);
      return unread ? { continue: true } : undefined;
    });
  };
  const { requests, session } = await parentSession({
    respond: () => {
      if (requests.length === 1)
        p.api().sendMessage(note("note-B"), { triggerTurn: false });
      return fauxAssistantMessage("done");
    },
    extensions: [p.factory, settle],
  });
  await session.prompt("go");

  expect(seen).toEqual([true, false]);
  expect(requests).toHaveLength(2);
  expect(mentions(requests[1]!, "note-B")).toBe(1);
});

test("an aborted run settles as aborted, and a nextTurn message waits for the next prompt", async () => {
  const p = probe();
  const settled: boolean[] = [];
  const watch: ExtensionFactory = (pi) => {
    pi.on("agent_settled", (event) => {
      settled.push(event.aborted);
      if (event.aborted)
        pi.sendMessage(note("note-C"), { deliverAs: "nextTurn" });
    });
  };
  let entered: () => void = () => {};
  const inside = new Promise<void>((r) => {
    entered = r;
  });
  const hang = defineTool({
    name: "hang",
    label: "hang",
    description: "Waits for the abort.",
    parameters: Type.Object({}),
    async execute(_id, _params, signal) {
      entered();
      await new Promise((r) => signal?.addEventListener("abort", r));
      throw new Error("aborted");
    },
  });
  const { requests, session } = await parentSession({
    respond: (context) =>
      textOf(context.messages.at(-1)!).includes("first")
        ? fauxAssistantMessage([fauxToolCall("hang", {}, { id: "h" })])
        : fauxAssistantMessage("done"),
    customTools: [hang],
    extensions: [p.factory, watch],
  });
  const run = session.prompt("first");
  await inside;
  await session.abort();
  await run;

  expect(settled).toEqual([true]);
  expect(requests).toHaveLength(1);
  await session.prompt("second");
  expect(requests).toHaveLength(2);
  expect(mentions(requests[1]!, "note-C")).toBe(1);
});
