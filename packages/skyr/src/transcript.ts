/**
 * The transcript's blocks, behind `ui.blocks`: tool calls between two things a reader sees as
 * words draw as one block under a head line (`Steps`), every answer starts with the same anchor at
 * the left edge, and the `Thinking...` line Pi draws for hidden thinking is dropped.
 */
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { canDraw, glyphsOf, tierOf } from "./ui/caps.js";
import { Steps } from "./ui/steps.js";
import { readUiSettings } from "./ui-config.js";

/**
 * Markdown that starts with one of these is a block the anchor cannot lead without changing it:
 * indented code (four spaces or a tab), or, after up to three spaces, a numbered list, a fence, a
 * table, a quote, HTML, a link reference definition or a thematic break.
 */
const OPENS_BLOCK =
  /^(?: {4}|\t| {0,3}(?:\d+[.)]\s|```|~~~|\||>|<|\[[^\]]+\]:|([-*_])(?:[ \t]*\1){2,}[ \t]*(?:\n|$)))/;

/**
 * The answer's Markdown with the anchor on its first line. A heading keeps its level and a bullet
 * list's first marker becomes the anchor; a numbered list is left alone, since its later items
 * cannot interrupt the paragraph the anchor would make of its first. An anchor that is itself a
 * list marker (the ASCII tier's `*`) is escaped, or it would make the answer a list.
 */
function anchored(markdown: string, anchor: string): string {
  // Leading blank lines go; leading spaces stay, since four of them make a code block
  const lines = markdown.replace(/^(?:[ \t]*\n)+/, "");
  if (lines.trim() === "" || OPENS_BLOCK.test(lines)) return markdown;
  const text = lines.trimStart();
  const mark = /^[-*+]$/.test(anchor) ? `\\${anchor}` : anchor;
  const heading = /^(#{1,6})\s+/.exec(text);
  if (heading) return `${heading[1]} ${mark} ${text.slice(heading[0].length)}`;
  const bullet = /^[-*+]\s+/.exec(text);
  if (bullet) return `${mark} ${text.slice(bullet[0].length)}`;
  return `${mark} ${text}`;
}

/**
 * Indexes the branch on screen into `steps`. Pi fires `session_tree` before it rebuilds the chat,
 * and `session_start` after it on a switch or a reload; rows join when they paint, so either
 * order leaves every row Pi shows joined.
 */
function indexBranch(steps: Steps, ctx: ExtensionContext): void {
  steps.reset();
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type === "message") steps.note(entry.message);
    else if (
      (entry.type === "custom_message" && entry.display) ||
      entry.type === "branch_summary" ||
      entry.type === "compaction"
    )
      steps.noteBreak();
  }
}

/**
 * Makes the index each tool's renderers paint through, off until `ready` settles. `ready` reads
 * `ui.blocks` and, unless it is false, turns the index on and registers the rest; the caller
 * awaits it before the factory returns, which is before Pi draws a row.
 */
export function registerTranscript(pi: ExtensionAPI): {
  steps: Steps;
  ready: Promise<void>;
} {
  let enabled = false;
  const steps = new Steps(() => enabled);
  const ready = readUiSettings().then(({ blocks }) => {
    if (!blocks) return;
    enabled = true;
    const reindex = (_event: unknown, ctx: ExtensionContext) =>
      indexBranch(steps, ctx);
    pi.on("session_start", (_event, ctx) => {
      indexBranch(steps, ctx);
      // An empty label draws nothing, not even the blank row around it
      if (canDraw(ctx)) ctx.ui.setHiddenThinkingLabel("");
    });
    pi.on("session_tree", reindex);
    pi.on("session_compact", reindex);
    pi.on("message_update", ({ message }) => steps.note(message));
    pi.on("message_end", ({ message }) => steps.note(message));
    pi.registerMarkdownTransformer(
      (markdown) => anchored(markdown, glyphsOf(tierOf(process.env)).anchor),
      { messageTypes: ["assistant"] },
    );
  });
  return { steps, ready };
}
