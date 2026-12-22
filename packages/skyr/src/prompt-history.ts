/**
 * The prompts typed in this folder's earlier sessions, for the editor's ↑ history. Read from the
 * session files, newest first, until there are as many as an editor keeps.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./guards.js";
import { loadPi, type PiModule } from "./pi.js";
import { sanitizeBlock } from "./ui/text.js";

/** Pi's editor keeps this many. */
const MAX_PROMPTS = 100;
/** Files past these are left out, so a long history cannot hold up the start of a session. */
const MAX_FILES = 50;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

type HistorySource = Pick<
  ExtensionContext["sessionManager"],
  "getSessionDir" | "getSessionFile" | "getCwd"
>;

/**
 * A user message's content as Pi reads it into history. Undefined for none at all, which old or
 * hand-edited files hold.
 */
export function textOfContent(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content
    .map((part) =>
      isRecord(part) && part.type === "text" && typeof part.text === "string"
        ? part.text
        : "",
    )
    .join("");
}

type ParseSkill = PiModule["parseSkillBlock"];

/** What was typed for a user message, or undefined for any other line. */
function promptOf(line: string, parseSkill: ParseSkill): string | undefined {
  // Cheap test first: most lines of a session are tool results and answers
  if (!line.includes('"role":"user"')) return undefined;
  const entry: unknown = parse(line);
  if (!isRecord(entry) || entry.type !== "message") return undefined;
  const { message } = entry;
  if (!isRecord(message) || message.role !== "user") return undefined;
  const saved = textOfContent(message.content) ?? "";
  // A skill's expansion is stored in place of the command that was typed
  const skill = parseSkill(saved);
  const typed = skill
    ? `/skill:${skill.name} ${skill.userMessage ?? ""}`
    : saved;
  // Headless runs save whatever they were given, and the editor draws it as it is
  const text = sanitizeBlock(
    typed.replace(/\r\n?/g, "\n").replaceAll("\t", "    "),
  ).trim();
  return text === "" ? undefined : text;
}

function parse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined; // A line cut short by a crash
  }
}

/** The folder's saved sessions except `current`, last written first. */
async function sessionFiles(
  dir: string,
  current: string | undefined,
): Promise<{ path: string; size: number }[]> {
  const names = (await readdir(dir)).filter((n) => n.endsWith(".jsonl"));
  const files = await Promise.all(
    names.map(async (name) => {
      const path = join(dir, name);
      // Gone since the listing, or a dangling link: leave that one out
      const info = await stat(path).catch(() => undefined);
      // A pipe by this name would never end, and session start waits for this
      if (!info?.isFile()) return undefined;
      return { path, size: info.size, mtimeMs: info.mtimeMs };
    }),
  );
  return files
    .filter((f) => f !== undefined)
    .filter((f) => f.path !== current && f.size <= MAX_FILE_BYTES)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_FILES);
}

/** Oldest first, each text once. Empty when there is nothing to read or reading fails. */
export async function olderPrompts(source: HistorySource): Promise<string[]> {
  const found = new Set<string>();
  try {
    const { parseSkillBlock } = await loadPi();
    const cwd = source.getCwd();
    const files = await sessionFiles(
      source.getSessionDir(),
      source.getSessionFile(),
    );
    let bytes = 0;
    for (const { path, size } of files) {
      bytes += size;
      if (found.size >= MAX_PROMPTS || bytes > MAX_TOTAL_BYTES) break;
      const saved = await readFile(path, "utf8").catch(() => "");
      const lines = saved.split("\n");
      // A session dir set by hand can hold other folders' sessions
      const header = parse(lines[0] ?? "");
      if (!isRecord(header) || header.cwd !== cwd) continue;
      for (let i = lines.length - 1; i > 0; i--) {
        if (found.size >= MAX_PROMPTS) break;
        const prompt = promptOf(lines[i] ?? "", parseSkillBlock);
        if (prompt !== undefined) found.add(prompt);
      }
    }
  } catch {
    // History is a convenience: without it the editor has this session's prompts
  }
  return [...found].reverse();
}
