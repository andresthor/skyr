/**
 * What the next request is made of, estimated part by part from the session's own projection.
 * Every character lands in one part, and the counting is Pi's: four characters a token.
 */
import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PiModule } from "../pi.js";
import { sanitize } from "../ui/text.js";

type Message = ReturnType<
  ExtensionContext["sessionManager"]["buildSessionProjection"]
>["messages"][number];
type System = Extract<Message, { role: "system" }>;
type Tool = Pick<
  NonNullable<System["toolsAdded"]>[number],
  "name" | "description" | "parameters"
>;

/** A share of the context. `name` is sanitized; `items` break `tokens` down and add up to it. */
export interface Part {
  name: string;
  tokens: number;
  /** The name is a path, so its end says the most. */
  path?: boolean;
  items?: Part[];
}

export interface Measured {
  /** The parts that hold something, in the order they are shown. */
  parts: Part[];
  /** Whether the session holds a request or a reply, so that Pi's total is about something. */
  sent: boolean;
}

export interface Sources {
  messages: readonly Message[];
  /** What stands in while the session has no system message: nothing has been sent yet. */
  unsent: { prompt: string; tools: readonly Tool[] };
  cwd: string;
  estimateTokens: PiModule["estimateTokens"];
}

const CONTEXT_FILE =
  /<project_instructions path="([^\n]*)">\n[\s\S]*?\n<\/project_instructions>/g;
const SKILLS =
  /<skills>\n[^<]*<available_skills>[\s\S]*?<\/available_skills>\n<\/skills>/g;

/** The prompt and tools as the session's system messages leave them: a later one patches. */
function replay(messages: readonly Message[]) {
  const content: string[] = [];
  const sections = new Map<string, string>();
  const tools = new Map<string, Tool>();
  let found = false;
  for (const message of messages) {
    if (message.role !== "system") continue;
    found = true;
    if (typeof message.content === "string") content.push(message.content);
    else content.push(...message.content.map((c) => c.text));
    for (const [name, text] of Object.entries(message.sections ?? {}))
      if (text === null) sections.delete(name);
      else sections.set(name, text);
    for (const { name } of message.toolsRemoved ?? []) tools.delete(name);
    for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
  }
  if (!found) return undefined;
  return {
    chunks: [...content, ...sections.values()],
    tools: [...tools.values()],
  };
}

/** `path` as short as it stays unambiguous: under the cwd, else under `~`. */
function shortPath(path: string, cwd: string): string {
  const under = (dir: string) => {
    const rest = relative(dir, path);
    return rest === ".." || rest.startsWith(`..${sep}`) || isAbsolute(rest)
      ? undefined
      : rest;
  };
  const home = under(homedir());
  return under(cwd) ?? (home === undefined ? path : `~${sep}${home}`);
}

const largestFirst = (parts: Map<string, number>): Part[] =>
  [...parts]
    .map(([name, tokens]) => ({ name, tokens }))
    .sort((a, b) => b.tokens - a.tokens);

const sum = (parts: readonly Part[]) =>
  parts.reduce((total, part) => total + part.tokens, 0);

/** The system prompt, tools, context files and skills: what every request starts with. */
function headParts(
  chunks: readonly string[],
  tools: readonly Tool[],
  cwd: string,
): Part[] {
  let prompt = 0;
  let skills = 0;
  const files: { path: string; chars: number }[] = [];
  for (const chunk of chunks) {
    prompt += chunk.length;
    // Files go first: one may quote a skills block
    const rest = chunk.replace(CONTEXT_FILE, (block, path: string) => {
      files.push({ path, chars: block.length });
      return "";
    });
    for (const [block] of rest.matchAll(SKILLS)) skills += block.length;
  }
  const inFiles = files.reduce((total, file) => total + file.chars, 0);
  // Rounded on the running total, so these add up to Pi's estimate of the whole system message
  let chars = 0;
  let counted = 0;
  const take = (more: number) => {
    chars += more;
    const before = counted;
    counted = Math.ceil(chars / 4);
    return counted - before;
  };
  const system = take(prompt - inFiles - skills);
  const declared = tools.length > 0 ? take(JSON.stringify(tools).length) : 0;
  const items = files
    .map((file) => ({
      name: sanitize(shortPath(file.path, cwd)),
      tokens: take(file.chars),
      path: true,
    }))
    .sort((a, b) => b.tokens - a.tokens);
  return [
    { name: "system prompt", tokens: system },
    { name: "tools", tokens: declared },
    { name: "context files", tokens: sum(items), items },
    { name: "skills", tokens: take(skills) },
  ];
}

/** Everything after the system prompt, by who wrote it. */
function messageParts(
  messages: readonly Message[],
  estimateTokens: PiModule["estimateTokens"],
): Part[] {
  let yours = 0;
  let extensions = 0;
  let answers = 0;
  let images = 0;
  let compaction = 0;
  let branch = 0;
  const results = new Map<string, number>();
  /** The message's tokens without its images, which go to their own part. */
  const textOf = (
    message: Extract<Message, { role: "user" | "toolResult" | "custom" }>,
  ) => {
    const { content } = message;
    const pictures =
      typeof content === "string"
        ? 0
        : estimateTokens({
            role: "user",
            content: content.filter((c) => c.type === "image"),
            timestamp: 0,
          });
    images += pictures;
    return estimateTokens(message) - pictures;
  };
  for (const message of messages) {
    switch (message.role) {
      case "system":
        break;
      case "user":
        yours += textOf(message);
        break;
      case "bashExecution":
        yours += estimateTokens(message);
        break;
      case "custom":
        extensions += textOf(message);
        break;
      case "assistant":
        // Pi leaves a failed or stopped answer out of every request
        if (message.stopReason !== "error" && message.stopReason !== "aborted")
          answers += estimateTokens(message);
        break;
      case "toolResult": {
        const name = sanitize(message.toolName);
        results.set(name, (results.get(name) ?? 0) + textOf(message));
        break;
      }
      case "compactionSummary":
        compaction += estimateTokens(message);
        break;
      case "branchSummary":
        branch += estimateTokens(message);
        break;
    }
  }
  const items = largestFirst(results);
  return [
    { name: "your messages", tokens: yours },
    { name: "extension messages", tokens: extensions },
    { name: "answers", tokens: answers },
    { name: "tool results", tokens: sum(items), items },
    { name: "images", tokens: images },
    { name: "compaction summary", tokens: compaction },
    { name: "branch summary", tokens: branch },
  ];
}

export function measure(from: Sources): Measured {
  const current = replay(from.messages);
  return {
    parts: [
      ...headParts(
        current?.chunks ?? [from.unsent.prompt],
        current?.tools ?? from.unsent.tools,
        from.cwd,
      ),
      ...messageParts(from.messages, from.estimateTokens),
    ].filter((part) => part.tokens > 0),
    sent:
      current !== undefined ||
      from.messages.some((m) => m.role === "assistant"),
  };
}
