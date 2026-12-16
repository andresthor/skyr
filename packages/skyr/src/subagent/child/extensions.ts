/** Extra extensions for child sessions, such as one that checks each tool call. Off unless named. */
import { delimiter, isAbsolute, normalize } from "node:path";
import type {
  AgentSession,
  ResourceLoader,
} from "@earendil-works/pi-coding-agent";

const VARIABLE = "SKYR_CHILD_EXTENSIONS";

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

/** Throws unless each of `paths` loaded: Pi reports a broken one and goes on without it. */
export function assertLoaded(loader: ResourceLoader, paths: string[]): void {
  const { extensions, errors } = loader.getExtensions();
  for (const path of paths) {
    if (extensions.some((e) => e.resolvedPath === path)) continue;
    const error = errors.find((e) => e.path === path)?.error;
    refuse(error ?? `${path} is not an extension file`);
  }
}

/** Starts the extensions as a Pi run would. Throws when one fails at it, as it may then do nothing. */
export async function startExtensions(session: AgentSession): Promise<void> {
  let failure: string | undefined;
  await session.bindExtensions({
    onError: ({ extensionPath, error }) => {
      failure ??= `${extensionPath} failed: ${error}`;
    },
  });
  if (failure !== undefined) refuse(failure);
}

/** Lets them clean up, which a disposed session alone never asks for. */
export const stopExtensions = (session: AgentSession): Promise<unknown> =>
  session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
