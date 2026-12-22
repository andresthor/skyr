/**
 * Instructions from folders below the one Pi started in. Pi loads `AGENTS.md` from the working
 * folder and its parents; a folder further down has its file sent the first time the agent reads
 * something under it, once per branch of the session.
 */
import { readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { isRecord } from "./guards.js";
import { isPiTool, targetOf } from "./tools/target.js";
import { sanitize } from "./ui/text.js";

const TYPE = "skyr-folder-context";
/** Pi's own names, in its order: the first one a folder has is its file. */
const NAMES = [
  "AGENTS.override.md",
  "AGENTS.md",
  "AGENTS.MD",
  "CLAUDE.md",
  "CLAUDE.MD",
];
const MAX_CHARS = 32 * 1024;
/** Dependencies and git's own folder are not the project speaking. */
const FOREIGN = new Set([".git", "node_modules"]);

/** The folders under `cwd` that hold `file`, outermost first. */
function foldersBetween(cwd: string, file: string): string[] {
  const path = relative(cwd, dirname(file));
  if (path === "" || isAbsolute(path)) return [];
  const parts = path.split(sep);
  if (parts[0] === ".." || parts.some((part) => FOREIGN.has(part))) return [];
  return parts.map((_, i) => join(cwd, ...parts.slice(0, i + 1)));
}

async function contextFile(
  folder: string,
): Promise<{ path: string; content: string } | undefined> {
  for (const name of NAMES) {
    const path = join(folder, name);
    // Missing, unreadable or not a regular file (a FIFO would never end): try the next name
    const content = await stat(path)
      .then((info) => (info.isFile() ? readFile(path, "utf8") : undefined))
      .catch(() => undefined);
    if (content !== undefined) return { path, content };
  }
  return undefined;
}

/** Whether what the model sees now already holds the file: a resume keeps it, a rewind drops it. */
const inContext = (ctx: ExtensionContext, path: string): boolean =>
  ctx.sessionManager
    .buildContextEntries()
    .some(
      (entry) =>
        entry.type === "custom_message" &&
        entry.customType === TYPE &&
        isRecord(entry.details) &&
        Array.isArray(entry.details.paths) &&
        entry.details.paths.includes(path),
    );

function block(cwd: string, path: string, content: string): string {
  const name = sanitize(relative(cwd, path));
  const body =
    content.length > MAX_CHARS
      ? `${content.slice(0, MAX_CHARS)}\n[cut: read ${name} for the rest]`
      : content;
  return `<folder_instructions path="${name}">\nThese apply to files under ${dirname(name)}/.\n\n${body.trimEnd()}\n</folder_instructions>`;
}

export function registerNestedAgents(pi: ExtensionAPI): void {
  // What this turn's reads brought, by path
  const found = new Map<string, string>();
  // Sent and maybe not in the session yet: a typed message can be delivered first
  const sent = new Set<string>();
  // A file whose text the system prompt already has is not sent again
  let loaded = new Set<string>();
  pi.on("before_agent_start", (event) => {
    const files = event.systemPromptOptions.contextFiles ?? [];
    loaded = new Set(files.map((file) => file.content.trim()));
  });
  // A stopped run drops what was queued
  pi.on("agent_end", () => {
    found.clear();
    sent.clear();
  });
  // A compaction mid-run can drop what was sent
  pi.on("session_compact", () => sent.clear());
  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "read" || event.isError) return;
    const read = targetOf(event.input.path, ctx.cwd);
    if (read === undefined || !ctx.isProjectTrusted() || !isPiTool(pi, "read"))
      return;
    for (const folder of foldersBetween(ctx.cwd, read)) {
      const file = await contextFile(folder);
      if (!file || file.path === read) continue;
      const { path, content } = file;
      if (content.trim() === "" || loaded.has(content.trim())) continue;
      if (!sent.has(path) && !inContext(ctx, path)) found.set(path, content);
    }
  });
  // One message a turn: Pi may deliver queued messages one per turn
  pi.on("turn_end", (_event, ctx) => {
    if (found.size === 0 || ctx.signal?.aborted) return;
    // Parallel reads finish in any order; outer folders go first
    const files = [...found].sort(([a], [b]) => (a < b ? -1 : 1));
    found.clear();
    for (const [path] of files) sent.add(path);
    pi.sendMessage(
      {
        customType: TYPE,
        content: files
          .map(([path, content]) => block(ctx.cwd, path, content))
          .join("\n\n"),
        display: false,
        details: { paths: files.map(([path]) => path) },
      },
      { deliverAs: "steer" },
    );
    const names = files.map(([path]) => sanitize(relative(ctx.cwd, path)));
    ctx.ui.notify(`loaded ${names.join(", ")}`, "info");
  });
}
