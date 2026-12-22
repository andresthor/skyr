/**
 * `advisor`: the main model asks a stronger model to review the session so far. Off until
 * `skyr.json` names a model; the session goes to that model as a quoted transcript and its
 * advice comes back as the tool result, with the review's usage on it.
 */
import type {
  ExtensionAPI,
  ExtensionContext,
  ModelRegistry,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readSkyrSection } from "../config.js";
import { loadPi } from "../pi.js";
import { glyphsOf, tierOf } from "../ui/caps.js";
import { formatTokens } from "../ui/format.js";
import { styled } from "../ui/palette.js";
import {
  durationFact,
  failedRow,
  plainRow,
  type Row,
  type Settled,
  type ToolView,
  toolRenderers,
} from "../ui/row.js";
import type { Steps } from "../ui/steps.js";
import {
  oneLine,
  quoted,
  sanitize,
  sanitizeBlock,
  stripInvisible,
} from "../ui/text.js";
import { type AdvisorModel, parseAdvisorSection } from "./config.js";
import { adviceTokens, advisorContext } from "./dialogue.js";

type Model = Parameters<ModelRegistry["streamSimple"]>[0];
type Reply = Awaited<
  ReturnType<ReturnType<ModelRegistry["streamSimple"]>["result"]>
>;

// An HTML export hands `renderResult` only `content` and `details`, so the row reads its
// figures here rather than from `usage`.
interface AdvisorDetails {
  model: string;
  /** Every token the review used, cached input included: `usage.totalTokens`. */
  tokens: number;
}

const ERROR_CHARS = 200;

const ADVISOR_STATUS_KEY = "skyr.advisor";

/**
 * The footer row while `skyr.json` names a model Pi cannot run: the warning mark and `adv off`,
 * written at each prompt from the first one on. The glyph carries the state, so a terminal
 * without colour still reads it. Rpc's ui has no theme although the type declares one, so the
 * row goes plain there.
 */
function offSignal(theme: Theme | undefined): string {
  const mode = tierOf(process.env);
  const text = `${glyphsOf(mode).mark.mixed} adv off`;
  return theme
    ? styled({ theme, mode }, text, { fg: theme.colors.warning })
    : text;
}

// A thrown call persists `details: {}`, and a restored session may hold an older shape.
function isAdvice(details: unknown): details is AdvisorDetails {
  return (
    typeof details === "object" &&
    details !== null &&
    "model" in details &&
    typeof details.model === "string" &&
    "tokens" in details &&
    typeof details.tokens === "number"
  );
}

/** What a failure's message ends in, for the model alone: the row shows the message without it. */
const NEXT_STEP = {
  goOn: "; continue without the review",
  tellUser:
    "; continue on your own judgement and tell the user the advisor was unavailable",
  leaveIt: "; do not call advisor again unless the user asks",
} as const;

const forUser = (content: Settled["content"]): Settled["content"] =>
  content.map((c) => {
    const step = Object.values(NEXT_STEP).find((end) => c.text?.endsWith(end));
    return step ? { ...c, text: c.text?.slice(0, -step.length) } : c;
  });

/** The ledger record of a review: whose advice, what it cost, and the advice itself once expanded. */
function adviceRow({
  settled,
  expanded,
}: ToolView<Record<string, never>>): Row {
  const head = { verb: "advise", subject: [""], subjectKind: "text" } as const;
  if (!settled) return { head: { ...head, mark: "running", facts: [] } };
  if (settled.isError)
    return failedRow(
      head,
      { ...settled, content: forUser(settled.content) },
      "advisor",
    );
  const d = settled.details;
  if (!isAdvice(d)) return plainRow(head, settled, "advisor");
  const duration = durationFact(settled);
  const advice = settled.content
    .flatMap((c) => (c.type === "text" && c.text ? [c.text] : []))
    .join("\n");
  return {
    head: {
      ...head,
      mark: "done",
      subject: [sanitize(d.model)],
      facts: [{ text: formatTokens(d.tokens), kind: "measure" }, ...duration],
    },
    rail: expanded
      ? {
          lines: sanitizeBlock(advice).split("\n"),
          collapsed: 0,
          ink: "markdown",
        }
      : undefined,
  };
}

const GUIDELINES = [
  "Call advisor before substantive work (writing, editing, committing to an interpretation or building on an assumption), after any orientation you need first. Call it again when you believe the task is done, once the deliverable is durable (file written, change committed). Also call it when stuck, when errors recur, or before changing approach. Skip it on short reactive tasks where the next step follows from the output you just read.",
  "Call advisor on its own, in a message with no other tool calls: a call made beside it may still be running while the advisor reads the session.",
  "Give the advisor's advice serious weight. Depart from it only when a step fails empirically or you hold direct evidence against a specific claim; a passing self-test is not such evidence.",
  "When your evidence and the advisor's advice disagree, do not silently pick one. Write down what you found and what the advisor said, then call advisor again.",
  "Advice from advisor never authorises an irreversible action the user did not ask for.",
];

/**
 * What the agent gets back from the review: the advice, cleaned of invisible characters, or a
 * tool error naming why there is none. Returned, not thrown: a thrown result drops the usage.
 */
function adviceResult(reply: Reply, spec: string) {
  const { usage } = reply;
  const details: AdvisorDetails = { model: spec, tokens: usage.totalTokens };
  const failed = (text: string) => ({
    content: [{ type: "text" as const, text }],
    details,
    usage,
    isError: true,
  });
  if (reply.stopReason === "error")
    return failed(
      `advisor: ${spec} failed: ${oneLine(reply.errorMessage ?? "no error message", ERROR_CHARS)}. No review was received${NEXT_STEP.tellUser}`,
    );
  if (reply.stopReason === "aborted")
    return failed(
      `advisor: the review was interrupted before it finished, so there is no advice${NEXT_STEP.leaveIt}`,
    );
  const advice = stripInvisible(
    reply.content
      .flatMap((c) => (c.type === "text" && c.text.trim() ? [c.text] : []))
      .join("\n\n")
      .trim(),
  );
  if (!advice)
    return failed(
      reply.stopReason === "length"
        ? `advisor: ${spec} used its whole output limit on reasoning and wrote no advice${NEXT_STEP.goOn}`
        : `advisor: ${spec} returned no advice (stop reason: ${reply.stopReason})${NEXT_STEP.goOn}`,
    );
  const text =
    reply.stopReason === "length"
      ? `${advice}\n\n[advice cut off at the output limit]`
      : advice;
  return { content: [{ type: "text" as const, text }], details, usage };
}

export function registerAdvisor(pi: ExtensionAPI, steps: Steps): void {
  let advisor: AdvisorModel | undefined;
  let credentialsReported = false;

  /** The configured advisor model, or why there is none. */
  function resolve(
    ctx: ExtensionContext,
  ):
    | { model: Model; spec: string }
    | { missing: "unset" }
    | { missing: "unknown" | "credentials"; spec: string } {
    if (!advisor) return { missing: "unset" };
    const spec = `${advisor.provider}/${advisor.id}`;
    const model = ctx.modelRegistry.find(advisor.provider, advisor.id);
    if (!model) return { missing: "unknown", spec };
    if (!ctx.modelRegistry.hasConfiguredAuth(model))
      return { missing: "credentials", spec };
    return { model, spec };
  }

  // Not session_start: removing a tool there drops MCP tools still connecting; and only on
  // change, since a changed set costs a cache miss.
  function sync(ctx: ExtensionContext): void {
    const resolved = resolve(ctx);
    if (
      "missing" in resolved &&
      resolved.missing === "credentials" &&
      !credentialsReported
    ) {
      credentialsReported = true;
      ctx.ui.notify(
        `skyr.json: advisor.model ${quoted(resolved.spec, 80)} has no credentials; advisor off until it has`,
        "warning",
      );
    }
    // The notice above is one toast; this is its durable form, on the footer from the session's
    // first prompt on. Cleared by Pi when the session ui resets, re-armed at the next prompt.
    // Only tui and rpc carry statuses, so they are the only modes written.
    const off = "missing" in resolved && resolved.missing !== "unset";
    if (ctx.mode === "tui" || ctx.mode === "rpc")
      ctx.ui.setStatus(
        ADVISOR_STATUS_KEY,
        off ? offSignal(ctx.ui.theme) : undefined,
      );
    const wanted = "model" in resolved;
    const active = pi.getActiveTools();
    if (wanted === active.includes("advisor")) return;
    pi.setActiveTools(
      wanted ? [...active, "advisor"] : active.filter((t) => t !== "advisor"),
    );
  }

  pi.registerTool({
    name: "advisor",
    label: "Advisor",
    description:
      "Ask a stronger reviewer model for a second opinion on your work. Takes no arguments: the session so far is forwarded as a transcript, with the user's messages, your messages, your tool calls and their results, and your latest reasoning. Returns the reviewer's advice as text.",
    promptSnippet: "Get a stronger model's review of the work so far",
    promptGuidelines: GUIDELINES,
    annotations: { readOnlyHint: true, openWorldHint: true },
    parameters: Type.Object({}),
    exposure: "model-only",
    defaultActive: false,
    async execute(_toolCallId, _params, signal, _onUpdate, ctx) {
      const resolved = resolve(ctx);
      if ("missing" in resolved) {
        const cause =
          resolved.missing === "unset"
            ? "skyr.json: advisor.model is unset"
            : resolved.missing === "unknown"
              ? `${resolved.spec} is not a known model`
              : `${resolved.spec} has no credentials`;
        throw new Error(
          `advisor: no usable advisor model (${cause})${NEXT_STEP.goOn}`,
        );
      }
      const { model, spec } = resolved;
      const context = advisorContext(
        ctx.sessionManager.buildSessionProjection().messages,
        ctx.getSystemPrompt(),
        model,
        await loadPi(),
      );
      if ("needed" in context)
        throw new Error(
          `advisor: the session does not fit ${spec}'s context window even after cutting (about ${context.needed} tokens, ${context.available} available)${NEXT_STEP.goOn}`,
        );
      const reply = await ctx.modelRegistry
        .streamSimple(model, context, {
          reasoning: "high",
          maxTokens: adviceTokens(model),
          sessionId: `${ctx.sessionManager.getSessionId()}:advisor`,
          signal,
        })
        .result();
      return adviceResult(reply, spec);
    },
    ...toolRenderers<Record<string, never>>(adviceRow, undefined, steps),
  });

  pi.on("session_start", async (_event, ctx) => {
    const section = parseAdvisorSection(await readSkyrSection("advisor"));
    advisor = section.model;
    credentialsReported = false;
    const problems = [...section.problems];
    const resolved = resolve(ctx);
    if ("missing" in resolved && resolved.missing === "unknown")
      problems.push(
        `skyr.json: advisor.model ${quoted(resolved.spec, 80)} is not a known model; advisor off`,
      );
    if (problems.length > 0) ctx.ui.notify(problems.join("\n"), "warning");
  });

  pi.on("before_agent_start", (_event, ctx) => sync(ctx));
}
