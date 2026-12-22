/**
 * What the turn's tool calls have given so far. Pi saves the results of calls made together only
 * once all of them have ended, so until then the session knows nothing of the ones that have.
 */
import type {
  ExtensionAPI,
  ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import { isRecord } from "../guards.js";

type Message = Parameters<ModelRegistry["streamSimple"]>[1]["messages"][number];
type Result = Extract<Message, { role: "toolResult" }>;

/** A call's result, or a running call's output so far. */
export interface CallOutput {
  content: Result["content"];
  isError: boolean;
  ended: boolean;
}

/** The calls of the turn in progress by id; empty once their results are in the session. */
export function trackCalls(pi: ExtensionAPI): ReadonlyMap<string, CallOutput> {
  const calls = new Map<string, CallOutput>();
  const set = (id: string, result: unknown, isError: boolean, ended: boolean) =>
    calls.set(id, { content: contentOf(result), isError, ended });
  pi.on("tool_execution_start", (e) => {
    if (!e.parentToolCallId) set(e.toolCallId, undefined, false, false);
  });
  pi.on("tool_execution_update", (e) => {
    // A script's own calls are not in the conversation
    if (!e.parentToolCallId) set(e.toolCallId, e.partialResult, false, false);
  });
  pi.on("tool_execution_end", (e) => {
    if (!e.parentToolCallId) set(e.toolCallId, e.result, e.isError, true);
  });
  pi.on("turn_end", () => calls.clear());
  pi.on("session_start", () => calls.clear());
  return calls;
}

/** The blocks a request can carry of a value a tool gave, which may be of any shape. */
function contentOf(result: unknown): Result["content"] {
  const content = isRecord(result) ? result.content : undefined;
  if (!Array.isArray(content)) return [];
  return content.filter(
    (c: unknown) => isRecord(c) && (c.type === "text" || c.type === "image"),
  );
}
