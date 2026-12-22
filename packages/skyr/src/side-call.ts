/** One model call outside the chat: nothing of it enters the conversation, only its cost. */
import type {
  ExtensionAPI,
  ExtensionContext,
  ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import { oneLine } from "./ui/text.js";

type Stream = ReturnType<ModelRegistry["streamSimple"]>;
type Reply = Awaited<ReturnType<Stream["result"]>>;
type Model = Parameters<ModelRegistry["streamSimple"]>[0];
type Messages = Parameters<ModelRegistry["streamSimple"]>[1]["messages"];

// These read the session id only as a cache routing key.
const CACHE_KEY_ONLY: ReadonlySet<string> = new Set([
  "openai-completions",
  "openai-responses",
  "azure-openai-responses",
  "mistral-conversations",
]);

const ERROR_CHARS = 200;
// What Pi's chat requests wait at most when no setting says otherwise, and its "never"
const IDLE_TIMEOUT_MS = 300_000;
const NO_TIMEOUT_MS = 2_147_483_647;

/**
 * Sends `messages` to the session's model and records what it cost as a `kind` usage entry.
 *
 * @param thinking `"off"` asks for no reasoning, or the least a model that always reasons allows.
 * @param maxTokens The most the reply may take, reasoning included; the model's own limit without it.
 * @param onText If given, gets the whole text so far at each text delta, unsanitised.
 * @returns The reply as received, and its text (marked when cut at the output limit).
 * @throws With a readable reason when the call fails, is stopped or gives no text.
 */
export async function sideCall(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  o: {
    kind: string;
    messages: Messages;
    thinking: ReturnType<ExtensionAPI["getThinkingLevel"]>;
    maxTokens?: number;
    signal: AbortSignal;
    onText?: (text: string) => void;
  },
): Promise<{ reply: Reply; text: string }> {
  const { model } = ctx;
  if (!model) throw new Error("no model selected; pick one with /model");
  const id = ctx.sessionManager.getSessionId();
  const stream = ctx.modelRegistry.streamSimple(
    model,
    { messages: o.messages },
    {
      ...reasoningOf(model, o.thinking),
      ...(o.maxTokens === undefined ? {} : { maxTokens: o.maxTokens }),
      sessionId: sharesId(model) ? id : `${id}:${o.kind}`,
      signal: o.signal,
      ...requestSettings(pi.getSettings()),
    },
  );
  for await (const event of stream)
    if (event.type === "text_delta") o.onText?.(textOf(event.partial));
  const reply = await stream.result();
  record(pi, o.kind, reply);

  if (reply.stopReason === "aborted")
    throw new Error("stopped before the answer was finished");
  if (reply.stopReason === "error")
    throw new Error(
      `the model call failed: ${oneLine(reply.errorMessage ?? "no error message", ERROR_CHARS)}`,
    );
  const text = textOf(reply).trim();
  if (!text) {
    if (reply.content.some((c) => c.type === "toolCall"))
      throw new Error("the model called a tool instead of answering");
    throw new Error(
      reply.stopReason === "length"
        ? "the model used its whole output limit on reasoning and wrote no answer"
        : `the model returned no answer (stop reason: ${reply.stopReason})`,
    );
  }
  return {
    reply,
    text:
      reply.stopReason === "length"
        ? `${text}\n\n[cut off at the output limit]`
        : text,
  };
}

/**
 * Whether the side call can go under the chat's session id, which routes it to the chat's cache.
 * Not where the id also names the chat's server-side thread or socket, which it would take.
 */
function sharesId(model: Model): boolean {
  if (model.api !== "anthropic-messages") return CACHE_KEY_ONLY.has(model.api);
  const { compat } = model;
  const threads =
    compat && "supportsMessageThreads" in compat
      ? compat.supportsMessageThreads
      : undefined;
  // Pi's own default for the flag
  return !(threads ?? model.baseUrl.includes("api.anthropic.com"));
}

/** Left out, a model that cannot turn reasoning off would reason at its default, often high. */
function reasoningOf(
  model: Model,
  thinking: ReturnType<ExtensionAPI["getThinkingLevel"]>,
) {
  if (thinking !== "off") return { reasoning: thinking };
  return model.thinkingLevelMap?.off === null
    ? { reasoning: "minimal" as const }
    : {};
}

/** The user's request settings, which Pi adds to the chat's own requests only. */
function requestSettings(settings: ReturnType<ExtensionAPI["getSettings"]>) {
  const ms = (value: number | string | undefined) =>
    value === "disabled" ? 0 : value === undefined ? undefined : Number(value);
  const provider = settings.retry?.provider;
  const idle = ms(settings.httpIdleTimeoutMs) ?? IDLE_TIMEOUT_MS;
  return {
    thinkingBudgets: settings.thinkingBudgets,
    transport: settings.transport,
    websocketConnectTimeoutMs: ms(settings.websocketConnectTimeoutMs),
    timeoutMs: provider?.timeoutMs ?? (idle === 0 ? NO_TIMEOUT_MS : idle),
    maxRetries: provider?.maxRetries,
    maxRetryDelayMs: provider?.maxRetryDelayMs,
  };
}

function textOf(reply: Reply): string {
  return reply.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

function record(pi: ExtensionAPI, kind: string, reply: Reply): void {
  const { provider, model, usage } = reply;
  if (usage.totalTokens <= 0) return;
  try {
    // Absent below Pi 1.8, where the cost goes unrecorded
    pi.appendUsage?.({ kind, provider, model, usage });
  } catch {
    // A reload or session switch during the call leaves no session to record in; the answer
    // still stands
  }
}
