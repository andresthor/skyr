/**
 * The messages of a side question: what the chat last sent, then the box's earlier exchanges and
 * the question. Starting with the chat's own messages lets the provider's cache serve them.
 */
import type {
  ExtensionContext,
  ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import type { PiModule } from "../pi.js";
import type { CallOutput } from "./calls.js";

type Message = Parameters<ModelRegistry["streamSimple"]>[1]["messages"][number];
type Assistant = Extract<Message, { role: "assistant" }>;

/** A question the box has had an answer to. */
export interface Exchange {
  question: string;
  reply: Assistant;
}

const INSTRUCTION =
  "[A side question from the user, asked while you work. Answer it briefly from what you already know from this conversation. You cannot use tools for it: if the answer needs one, say so. Do not go on with the main task. Your answer is shown to the user and is not kept in the conversation.]";
const NOT_STARTED = "[This call has not started yet.]";
const NO_OUTPUT = "[This call is still running and has no output yet.]";
const SO_FAR = "[This call is still running. Its output so far:]";
// Pi's own wording, so a blocked image reads as it did in the chat's request
const NO_IMAGE = "Image reading is disabled.";

export function sideMessages(
  ctx: ExtensionContext,
  { convertToLlm }: Pick<PiModule, "convertToLlm">,
  blockImages: boolean,
  calls: ReadonlyMap<string, CallOutput>,
  earlier: readonly Exchange[],
  question: string,
): Message[] {
  let messages: Message[] = convertToLlm(
    ctx.sessionManager.buildSessionProjection().messages,
  );
  if (!messages.some((m) => m.role === "system"))
    messages = [
      { role: "system", content: ctx.getSystemPrompt(), timestamp: 0 },
      ...messages,
    ];
  messages = withOpenCalls(messages, calls);
  if (blockImages) messages = messages.map(withoutImages);

  const ask = (text: string): Message => ({
    role: "user",
    content: `${INSTRUCTION}\n\n${text}`,
    timestamp: Date.now(),
  });
  return [
    ...messages,
    ...earlier.flatMap((e) => [ask(e.question), e.reply]),
    ask(question),
  ];
}

/**
 * While the last assistant message's calls run, gives each one with no saved result the one it
 * has ended with, or its output so far; Pi would otherwise send "No result provided" as an error,
 * which stays right for a call that a killed session left without one.
 */
function withOpenCalls(
  messages: Message[],
  calls: ReadonlyMap<string, CallOutput>,
): Message[] {
  const at = messages.map((m) => m.role).lastIndexOf("assistant");
  const last = messages[at];
  // Pi leaves a failed or aborted message out of the request, so its calls need no results
  if (
    last?.role !== "assistant" ||
    last.stopReason === "error" ||
    last.stopReason === "aborted"
  )
    return messages;
  if (!last.content.some((c) => c.type === "toolCall" && calls.has(c.id)))
    return messages;
  const answered = new Set(
    messages
      .slice(at + 1)
      .flatMap((m) => (m.role === "toolResult" ? [m.toolCallId] : [])),
  );
  const open: Message[] = last.content.flatMap((c) => {
    if (c.type !== "toolCall" || answered.has(c.id)) return [];
    const call = calls.get(c.id);
    const output = call?.content ?? [];
    const running = output.length > 0 ? SO_FAR : NO_OUTPUT;
    const note = call ? running : NOT_STARTED;
    return [
      {
        role: "toolResult",
        toolCallId: c.id,
        toolName: c.name,
        content: call?.ended
          ? output
          : [{ type: "text", text: note }, ...output],
        isError: call?.isError ?? false,
        timestamp: last.timestamp,
      },
    ];
  });
  const after = Math.max(
    at,
    messages.map((m) => m.role).lastIndexOf("toolResult"),
  );
  return [
    ...messages.slice(0, after + 1),
    ...open,
    ...messages.slice(after + 1),
  ];
}

function withoutImages(message: Message): Message {
  if (message.role !== "user" && message.role !== "toolResult") return message;
  const { content } = message;
  if (typeof content === "string" || !content.some((c) => c.type === "image"))
    return message;
  const kept = content
    .map((c) =>
      c.type === "image" ? { type: "text" as const, text: NO_IMAGE } : c,
    )
    .filter((c, i, all) => {
      const prior = all[i - 1];
      return !(
        c.type === "text" &&
        c.text === NO_IMAGE &&
        prior?.type === "text" &&
        prior.text === NO_IMAGE
      );
    });
  return { ...message, content: kept };
}
