/** Extra extensions for child sessions, such as one that checks each tool call. Off unless named. */
import { realpathSync } from "node:fs";
import { delimiter, isAbsolute, normalize } from "node:path";
import type {
  AgentSession,
  ResourceLoader,
} from "@earendil-works/pi-coding-agent";

const VARIABLE = "SKYR_CHILD_EXTENSIONS";
/** Events that come once the answer is there: a failure in one leaves nothing unchecked. */
const AFTER_RUN = new Set(["agent_end", "agent_settled"]);
/** What an extension gets to clean up before its session is disposed regardless. */
const STOP_MS = 2_000;

const refuse = (why: string): never => {
  throw new Error(
    `no subagent can start: ${why}. ${VARIABLE} names extensions every subagent must run with; ` +
      "do the work without one, and tell the user",
  );
};

/**
 * The extension files `SKYR_CHILD_EXTENSIONS` names: absolute paths, separated as in `PATH`.
 * Throws on any other entry, as Pi would take it for a package to install.
 */
export function childExtensions(
  env: Readonly<Record<string, string | undefined>>,
): string[] {
  return (env[VARIABLE] ?? "")
    .split(delimiter)
    .filter((entry) => entry.trim() !== "")
    .map((entry) =>
      isAbsolute(entry)
        ? normalize(entry)
        : refuse(`"${entry}" is not an absolute path`),
    );
}

/** A path as the file it names, so a file and a link to it compare equal, as Pi loads them once. */
const fileOf = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** Throws unless each of `paths` loaded: Pi reports a broken one and goes on without it. */
export function assertLoaded(loader: ResourceLoader, paths: string[]): void {
  const { extensions, errors } = loader.getExtensions();
  const loaded = new Set(extensions.map((e) => fileOf(e.resolvedPath)));
  for (const path of paths) {
    if (loaded.has(fileOf(path))) continue;
    const error = errors.find((e) => e.path === path)?.error;
    refuse(error ?? `${path} is not an extension file`);
  }
}

/**
 * Starts the extensions as a Pi run would. Throws when one fails at it, as it may then do nothing,
 * or when `signal` aborts first. A later failure goes to `onFailure`: Pi itself only reports it.
 */
export async function startExtensions(
  session: AgentSession,
  signal: AbortSignal,
  onFailure: (why: string) => void,
): Promise<void> {
  let failure: string | undefined;
  let started = false;
  const start = session.bindExtensions({
    onError: ({ extensionPath, event, error }) => {
      const why = `${extensionPath} failed: ${error}`;
      if (!started) failure ??= why;
      else if (!AFTER_RUN.has(event)) onFailure(why);
    },
  });
  await untilAborted(start, signal);
  started = true;
  if (failure !== undefined) refuse(failure);
}

/** Lets them clean up, which a disposed session alone never asks for, but not for long. */
export async function stopExtensions(session: AgentSession): Promise<void> {
  const stop = session.extensionRunner.emit({
    type: "session_shutdown",
    reason: "quit",
  });
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    stop.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, STOP_MS);
    }),
  ]);
  clearTimeout(timer);
}

/** `work`, or a rejection as soon as `signal` aborts: a handler that hangs must not hold a stop. */
async function untilAborted(
  work: Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  signal.throwIfAborted();
}
