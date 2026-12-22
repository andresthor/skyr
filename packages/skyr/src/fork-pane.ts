/** `/fork-pane`: a fork of the session in a Rex pane beside this one. */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import type { BackgroundWork } from "./notify.js";
import { loadPi } from "./pi.js";
import { oneLine } from "./ui/text.js";

/**
 * Flags of this `pi` that the fork needs to reach no further and behave the same: Pi's own list for
 * resume commands, which the floor version does not export, and the session folder.
 */
const WITH_PATH = [
  "-e",
  "--extension",
  "--skill",
  "--prompt-template",
  "--theme",
  "--system-prompt",
  "--append-system-prompt",
  "--session-dir",
];
const WITH_VALUE = ["-t", "--tools", "-xt", "--exclude-tools", "--models"];
const ALONE = [
  "-nt",
  "--no-tools",
  "-nbt",
  "--no-builtin-tools",
  "-ne",
  "--no-extensions",
  "--no-mcp",
  "-ns",
  "--no-skills",
  "-np",
  "--no-prompt-templates",
  "--no-themes",
  "-nc",
  "--no-context-files",
  "-a",
  "--approve",
  "-na",
  "--no-approve",
];
/** What a pane's login shell would not have, when this `pi` was started with it. */
const ENV = [
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
  "PI_OFFLINE",
  "SKYR_CHILD_EXTENSIONS",
  // What walls a session off from peers, and names the folders it must not reach
  "CLAUDE_CONFIG_DIR",
  "PRIVATE_CLAUDE_DIR",
  "PRIVATE_STATE_DIR",
];

function carried(argv: readonly string[]): string[] {
  const flags: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i] ?? "";
    if (flag === "--") break;
    if (ALONE.includes(flag)) flags.push(flag);
    const path = WITH_PATH.includes(flag);
    if (!path && !WITH_VALUE.includes(flag)) continue;
    const value = argv[++i];
    if (value === undefined) continue;
    // The pane starts in the session's folder, which need not be where this pi started
    flags.push(flag, path && existsSync(value) ? resolve(value) : value);
  }
  return flags;
}

/** Extensions' own flags, which may limit what they do: `--plan`, `--ssh host`. */
async function extensionFlags(argv: string[]): Promise<string[]> {
  const { parseArgs } = await loadPi();
  return [...parseArgs(argv).unknownFlags].flatMap(([name, value]) => {
    // Pi's own, taken before it parses; PI_CODING_AGENT_DIR carries it, absolute
    if (name === "agent-dir") return [];
    // One word, so a value starting with `-` or `@` stays this flag's
    return value === true ? [`--${name}`] : [`--${name}=${value}`];
  });
}

/** This `pi`, by the files it runs from; a Bun build's script exists only inside its executable. */
function thisPi(): string[] {
  const script = process.argv[1];
  return script !== undefined &&
    !script.startsWith("/$bunfs/") &&
    !script.includes("~BUN") &&
    existsSync(script)
    ? [process.execPath, script]
    : [process.execPath];
}

async function fork(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
): Promise<string | undefined> {
  const block = process.env.REX_BLOCK;
  if (!block)
    return "/fork-pane opens a Rex pane, and this pi is not in one; /fork forks here";
  // A fork taken mid-turn would hold a tool call with no answer
  if (!ctx.isIdle()) return "/fork-pane waits until the agent is done";
  const { sessionManager } = ctx;
  const file = sessionManager.getSessionFile();
  if (!file || !existsSync(file))
    return "/fork-pane has nothing to fork until the session has an answer saved";
  // `--fork` opens the last entry saved, which after `/tree` is not where this session stands
  if (sessionManager.getEntries().at(-1)?.id !== sessionManager.getLeafId())
    return "/fork-pane forks the newest message, not the one /tree left you at; send one first";
  const result = await pi.exec("rex", [
    "split",
    "-b",
    block,
    "--cwd",
    ctx.cwd,
    ...ENV.filter((name) => process.env[name]).flatMap((n) => ["--env", n]),
    "--",
    ...thisPi(),
    ...carried(process.argv.slice(2)),
    ...(await extensionFlags(process.argv.slice(2))),
    "--fork",
    file,
  ]);
  if (result.code === 0) return undefined;
  const why = oneLine(result.stderr, 200) || `exit ${result.code}`;
  return `/fork-pane: rex could not split (${why}); /fork forks here`;
}

export function registerForkPane(
  pi: ExtensionAPI,
  work: Pick<BackgroundWork, "running">,
): void {
  pi.registerCommand("fork-pane", {
    description: "Fork this session into a Rex pane beside it",
    handler: async (_args, ctx) => {
      const problem = await fork(pi, ctx);
      if (problem !== undefined) ctx.ui.notify(problem, "warning");
      // The copied history says they will report; only this session hears
      else if (work.running())
        ctx.ui.notify(
          "/fork-pane: background jobs stay here; the fork is not told when they end",
          "info",
        );
    },
  });
}
