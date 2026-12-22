/** One child run, built and driven from a plain-data ChildSpec. Both runners share this body. */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
  ExtensionFactory,
  ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import { loadPi } from "../../pi.js";
import {
  assertLoaded,
  childExtensions,
  startExtensions,
  stopExtensions,
} from "./extensions.js";
import { createInbox } from "./inbox.js";
import { addUsage, zeroUsage } from "./protocol.js";
import type {
  AssistantMessage,
  ChildEvent,
  ChildResult,
  ChildSpec,
  Listen,
} from "./types.js";

/** Provider sources the parent carries; the child's own file-backed runtime then passes none. */
export type Providers = Pick<
  ModelRegistry,
  | "getRegisteredProviderIds"
  | "getRegisteredNativeProvider"
  | "getRegisteredProviderConfig"
>;

export interface ChildRun {
  /** Absent: the child resolves model/auth from the agent dir's auth.json + models.json alone. */
  providers?: Providers;
  /** Pi's tools plus skyr's own: the child's only extension beside those `childExtensions` names. */
  registerTools: ExtensionFactory;
  signal: AbortSignal;
  onEvent: (event: ChildEvent) => void;
  /** The way in for messages sent while the child runs. */
  listen?: Listen;
}

const emptyUsage = () => zeroUsage();

function openResumable(pi: Awaited<ReturnType<typeof loadPi>>, file: string) {
  if (!existsSync(file))
    throw new Error(
      `the saved session ${file} is gone; start a fresh subagent instead`,
    );
  return pi.SessionManager.open(file);
}

/**
 * Runs one child to completion. Throws, having spent nothing, when the model does not resolve
 * or the run cannot start (including a signal aborted beforehand). Every later failure is a
 * `status` on the result, with the usage. `onEvent` is called synchronously inside the child's
 * event dispatch; a throw there fails the run rather than the child.
 */
export async function runChildSession(
  spec: ChildSpec,
  o: ChildRun,
): Promise<ChildResult> {
  const named = childExtensions(process.env);
  const pi = await loadPi();
  const agentDir = pi.getAgentDir();

  const modelRuntime = await pi.ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
  });
  if (o.providers) {
    for (const id of o.providers.getRegisteredProviderIds()) {
      const native = o.providers.getRegisteredNativeProvider(id);
      const config = o.providers.getRegisteredProviderConfig(id);
      if (native) modelRuntime.registerNativeProvider(native);
      else if (config) modelRuntime.registerProvider(id, config);
    }
  }
  const picked = pi.resolveCliModel({ cliModel: spec.model, modelRuntime });
  if (!picked.model)
    throw new Error(
      `model "${spec.model}" is not available to a subagent: ${picked.error ?? "no match"}. ` +
        "Pick a model with stored credentials, or set `model:` on the call or in the agent file.",
    );

  // One instance for loader and session, so both see the same project trust.
  const settingsManager = pi.SettingsManager.create(spec.cwd, agentDir, {
    projectTrusted: spec.trusted,
  });
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd: spec.cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    additionalExtensionPaths: named,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [{ name: "skyr", factory: o.registerTools }],
    // The plain `appendSystemPrompt` reads its input as a file when it names one.
    appendSystemPromptOverride: (base) =>
      spec.systemPrompt ? [...base, spec.systemPrompt] : base,
  });
  await resourceLoader.reload();
  assertLoaded(resourceLoader, named);
  const sessionManager = !spec.session
    ? pi.SessionManager.inMemory(spec.cwd, { id: spec.id })
    : "resume" in spec.session
      ? openResumable(pi, spec.session.resume)
      : pi.SessionManager.create(spec.cwd, spec.session.dir, {
          id: spec.id,
          parentSession: spec.session.parent,
        });
  const { session } = await pi.createAgentSession({
    cwd: spec.cwd,
    agentDir,
    modelRuntime,
    settingsManager,
    resourceLoader,
    sessionManager,
    model: picked.model,
    thinkingLevel: picked.thinkingLevel ?? spec.thinkingLevel,
    tools: spec.tools,
  });

  let usage = emptyUsage();
  let reportError: unknown;
  let extensionError: string | undefined;
  let bound = false;
  const stop = () => void session.abort();
  // Pi calls listeners unguarded inside its dispatch; a throw there would break the child.
  const report = (event: ChildEvent) => {
    if (reportError !== undefined) return;
    try {
      o.onEvent(event);
    } catch (error: unknown) {
      reportError = error;
      stop();
    }
  };
  const inbox = createInbox(
    session,
    (id, state) => report({ type: "heard", id, state }),
    () =>
      !o.signal.aborted &&
      reportError === undefined &&
      extensionError === undefined,
  );
  // The text of its latest reply, when that reply ends the work: some servers end one that calls tools with "stop" too
  let reply: string | undefined;
  // The answer it had finished when the latest message reached it
  let finished: string | undefined;
  const unsubscribe = session.subscribe((event) => {
    inbox.observe(event);
    // Until now there was no run for an earlier stop to abort
    if (
      event.type === "agent_start" &&
      (o.signal.aborted || extensionError !== undefined)
    )
      stop();
    else if (event.type === "tool_execution_start")
      report({ type: "tool", name: event.toolName });
    else if (
      event.type === "message_end" &&
      event.message.role === "assistant"
    ) {
      usage = addUsage(usage, event.message.usage);
      const { content, stopReason } = event.message;
      const ends =
        (stopReason === "stop" || stopReason === "length") &&
        !content.some((part) => part.type === "toolCall");
      const said = content
        .map((part) => (part.type === "text" ? part.text : ""))
        .join("")
        .trim();
      reply = ends && said ? said : undefined;
      report({ type: "turn", usage });
    } else if (event.type === "message_start" && event.message.role === "user")
      finished = reply ?? finished;
  });
  // Listener first: one added after the abort would never fire.
  o.signal.addEventListener("abort", stop, { once: true });
  const lastAnswer = () =>
    session.messages
      .filter(
        (message): message is AssistantMessage => message.role === "assistant",
      )
      .at(-1);
  // Why a message the child took could not be run
  let lost: string | undefined;
  try {
    o.listen?.((message) => inbox.receive(message));
    o.signal.throwIfAborted();
    if (named.length > 0) {
      bound = true;
      await startExtensions(session, o.signal, (why) => {
        // A handler may well fail because of the stop
        if (o.signal.aborted) return;
        extensionError ??= why;
        stop();
      });
    }
    try {
      await session.prompt(spec.task);
    } catch (error: unknown) {
      throw new Error(
        `the child could not start: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    // What arrived too late for the run that ended gets a run of its own
    for (;;) {
      const ended = lastAnswer()?.stopReason;
      if (ended === "error" || ended === "aborted") break;
      const more = await inbox.next();
      if (more === undefined) break;
      // An extension that keeps the prompt from the model leaves no event to set it on
      finished = reply ?? finished;
      try {
        await session.prompt(more, { expandPromptTemplates: false });
      } catch (error: unknown) {
        lost = `a message sent to it could not be run: ${error instanceof Error ? error.message : String(error)}`;
        break;
      }
      if (inbox.swallowed()) {
        lost = "an extension kept a message sent to it from the model";
        break;
      }
    }
    inbox.close();
    const last = lastAnswer();
    const result: ChildResult = {
      status: "done",
      text: session.getLastAssistantText(),
      error: undefined,
      usage,
      sessionFile: session.sessionFile ?? undefined,
    };
    if (reportError !== undefined)
      return {
        ...result,
        status: "failed",
        error: `progress reporting failed: ${reportError instanceof Error ? reportError.message : String(reportError)}`,
      };
    if (extensionError !== undefined)
      return {
        ...result,
        status: "failed",
        error: `an extension every subagent must run with stopped working: ${extensionError}`,
      };
    // Provider failures resolve `prompt()`; only the final assistant message says so
    const failure =
      lost ??
      (last?.stopReason === "error"
        ? (last.errorMessage ?? "no error message")
        : reply === undefined && finished
          ? "it ended without an answer"
          : undefined);
    if (failure !== undefined && !o.signal.aborted)
      return finished
        ? { ...result, text: finished, late: failure }
        : { ...result, status: "failed", error: failure };
    // An abort between tool calls can end the run without a last message that says so
    return {
      ...result,
      status:
        o.signal.aborted || last?.stopReason === "aborted" ? "aborted" : "done",
      error: last?.errorMessage,
    };
  } finally {
    inbox.close();
    o.signal.removeEventListener("abort", stop);
    unsubscribe();
    if (bound) await stopExtensions(session);
    session.dispose();
  }
}
