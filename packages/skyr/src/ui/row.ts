/**
 * A tool's transcript row as a ledger record (`renderShell: "self"`). Pi stacks two components
 * for a row, the call's and the result's, and draws no frame for a `"self"` tool; the record is
 * one line, so it is drawn once. The call component draws it, at paint time, from the result
 * the result renderer stored in `context.state` in the same update; the result component then
 * draws nothing. It draws the whole row itself only when the call component never drew a
 * settled one: in an HTML export, which draws the call before any result exists, or when
 * `renderCall` threw and Pi drew its own text.
 *
 * An HTML export draws `renderCall` with `isPartial: true` before any result, so every finished
 * skyr row there has its running head above it. Only its no-op `invalidate` tells it from a live
 * call (`isExport`), which keeps an exported row out of the live blocks.
 *
 * Nothing here ticks. A running row is static, because a line that changes above the viewport
 * makes Pi's regular renderer clear the terminal's scrollback; it changes only when a tool that
 * streams hands it a partial result, as Pi's own `bash` row does.
 */
import type { Theme, ToolRenderers } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Markdown,
  type MarkdownTheme,
  stripTerminalSequences,
} from "@earendil-works/pi-tui";
import { drawBlockHead } from "./block.js";
import { glyphsOf, tierOf } from "./caps.js";
import { fitToWidth } from "./fit.js";
import { formatDuration, plural } from "./format.js";
import { type Paint, styled } from "./palette.js";
import {
  drawRail,
  drawRecord,
  type Fact,
  type RecordSpec,
  railRoom,
} from "./record.js";
import type { Member, Steps } from "./steps.js";
import { describeCause, sanitize, sanitizeBlock } from "./text.js";

export interface Row {
  readonly head: RecordSpec;
  /** Child records under the head (a lane tree). */
  readonly children?: readonly RecordSpec[];
  /**
   * Lines under the record, sanitized when drawn. Until the row is expanded only the first
   * `collapsed` show (the last, with `tail`), with a muted note of how many are hidden; expanded
   * shows up to `RAIL_CAP`, with the same note for the rest. With `markdown` ink the lines are
   * markdown source, drawn with Pi's markdown colours in the colour tier and as plain text in the
   * others; the count is of the lines it comes to at the width. With `styled` and `diff` ink the
   * lines carry their own colour, so the caller has sanitized them, and they are only cut; `diff`
   * also lays an added or removed line on its background.
   */
  readonly rail?: {
    readonly lines: readonly string[];
    readonly collapsed: number;
    /** Collapsed, keep the last lines instead of the first, the note above them. */
    readonly tail?: true;
    /** Drawn after the rest whatever the cap or the collapse, for what must stay in reach: a log path. */
    readonly foot?: readonly string[];
    /** `diff` is coloured diff lines, drawn on the background of what each line does. */
    readonly ink: "muted" | "text" | "markdown" | "styled" | "diff";
  };
}

/** A final result as Pi hands it to `renderResult`. */
export interface Settled {
  readonly content: readonly { type: string; text?: string }[];
  readonly details: unknown;
  readonly isError: boolean;
  /** Pi's measure of the call; absent for a result saved before Pi recorded it, and in an export. */
  readonly durationMs?: number;
}

export interface ToolView<Args> {
  /** Streaming arguments are partial: any field can be missing. */
  readonly args: Readonly<Partial<Args>>;
  readonly settled?: Settled;
  /** The content of the latest partial result of a running call, for a tool that streams. */
  readonly partial?: Settled["content"];
  /** Pi's per-row state, shared with the host's renderers: read it, never write it. */
  readonly state: object;
  /** What this row's component keeps between paints; Pi builds a new component when the theme changes. */
  readonly memo: Memo;
  readonly expanded: boolean;
}

/** The host's own components for a row, kept so the host is handed back what it returned last. */
interface HostScratch {
  call?: Component;
  result?: Component;
}

/** Keyed by a symbol so it cannot meet a key the host's renderers keep in the same object. */
const ROW: unique symbol = Symbol("skyr.row");

/** What `renderCall` and `renderResult` share through Pi's `context.state`. */
interface RowState {
  settled?: Settled;
  partial?: Settled["content"];
  /** Whether the call component drew the settled record at its last paint. */
  drew?: boolean;
  host?: HostScratch;
}

const rowOf = (state: object): RowState =>
  ((state as { [ROW]?: RowState })[ROW] ??= {});

type Context = Parameters<NonNullable<ToolRenderers["renderCall"]>>[2];

const paintOf = (theme: Theme): Paint => ({
  theme,
  mode: tierOf(process.env),
});

/** Pi's markdown colours, read from the theme a renderer is handed, as `getMarkdownTheme` reads the global. */
const markdownThemeOf = (theme: Theme): MarkdownTheme => ({
  heading: (text) => theme.fg("mdHeading", text),
  link: (text) => theme.fg("mdLink", text),
  linkUrl: (text) => theme.fg("mdLinkUrl", text),
  code: (text) => theme.fg("mdCode", text),
  codeBlock: (text) => theme.fg("mdCodeBlock", text),
  codeBlockBorder: (text) => theme.fg("mdCodeBlockBorder", text),
  quote: (text) => theme.fg("mdQuote", text),
  quoteBorder: (text) => theme.fg("mdQuoteBorder", text),
  hr: (text) => theme.fg("mdHr", text),
  listBullet: (text) => theme.fg("mdListBullet", text),
  bold: (text) => theme.bold(text),
  italic: (text) => theme.italic(text),
  underline: (text) => theme.underline(text),
  strikethrough: (text) => theme.strikethrough(text),
});

const isDrawn = (line: string) => stripTerminalSequences(line).trim() !== "";

/** What a drawn component keeps between paints: markdown caches its parse by text and width. */
export interface Memo {
  markdown?: Markdown;
  source?: string;
  /** A diff's colouring, which depends on the theme the component was built with. */
  coloured?: { diff: string; lines: string[] };
}

/** The most lines an expanded rail draws; a result can hold thousands. */
const RAIL_CAP = 400;

/** The note a rail or a message leaves for the lines it does not show. */
const moreLines = (ellipsis: string, hidden: number) =>
  `${ellipsis} ${plural(hidden, "more line")}`;

function markdownLines(
  theme: Theme,
  memo: Memo,
  source: string,
  width: number,
): string[] {
  if (!memo.markdown)
    memo.markdown = new Markdown(source, 0, 0, markdownThemeOf(theme));
  else if (memo.source !== source) memo.markdown.setText(source);
  memo.source = source;
  // Markdown pads each line out to the width
  const lines = memo.markdown.render(width).map((line) => line.trimEnd());
  while (lines.length > 0 && !isDrawn(lines.at(-1) ?? "")) lines.pop();
  return lines;
}

function linesOf(
  theme: Theme,
  memo: Memo,
  row: Row,
  expanded: boolean,
  width: number,
  pad: number,
): string[] {
  const paint = paintOf(theme);
  const { ellipsis } = glyphsOf(paint.mode);
  const out = [drawRecord(paint, row.head, width, pad)];
  for (const child of row.children ?? [])
    out.push(drawRecord(paint, child, width, pad));
  const { rail } = row;
  if (!rail) return out;
  // A styled line carries its own escapes, so only the caller can have made it safe
  const source =
    rail.ink === "styled" || rail.ink === "diff"
      ? rail.lines
      : rail.lines.map(sanitizeBlock);
  const wantsMarkdown = rail.ink === "markdown";
  // Markdown draws 24-bit colour, hyperlinks and Unicode rules, which NO_COLOR and TERM=dumb forbid
  const markdown = wantsMarkdown && paint.mode === "color";
  const rendered = markdown
    ? markdownLines(theme, memo, source.join("\n"), railRoom(paint, width, pad))
    : source;
  // A preview of markdown spends its lines on text, not on the blank lines between blocks
  const lines =
    wantsMarkdown && !expanded ? rendered.filter(isDrawn) : rendered;
  let shown = expanded
    ? lines.slice(0, RAIL_CAP)
    : rail.tail
      ? lines.slice(Math.max(0, lines.length - rail.collapsed))
      : lines.slice(0, rail.collapsed);
  // The note that hides one line would cost that line its row, so draw the line
  if (lines.length - shown.length === 1) shown = lines.slice(0);
  const ink = markdown ? "styled" : wantsMarkdown ? "text" : rail.ink;
  const hidden = lines.length - shown.length;
  const note =
    hidden > 0
      ? drawRail(paint, [moreLines(ellipsis, hidden)], "muted", width, pad)
      : [];
  const body = drawRail(paint, shown, ink, width, pad);
  out.push(
    ...(rail.tail && !expanded ? [...note, ...body] : [...body, ...note]),
  );
  if (rail.foot?.length)
    out.push(
      ...drawRail(paint, rail.foot.map(sanitizeBlock), "muted", width, pad),
    );
  return out;
}

/** The one line a row that threw draws in its place, naming the cause; the caller cuts it to width. */
const failedToDraw = (cause: unknown): string =>
  `${glyphsOf(tierOf(process.env)).mark.failed} row failed to draw: ${sanitize(describeCause(cause))}`;

/**
 * A component that draws at paint time, outside any handler Pi guards: a throw while drawing
 * becomes one line naming the cause, and every line is cut to the width.
 */
function drawn(render: (width: number) => string[]): Component {
  return {
    invalidate() {},
    render(width) {
      if (width <= 0) return [];
      try {
        return render(width).map((line) => fitToWidth(line, width, ""));
      } catch (cause) {
        return [fitToWidth(failedToDraw(cause), width, "")];
      }
    },
  };
}

const argsOf = <Args>(args: unknown): Partial<Args> =>
  typeof args === "object" && args !== null ? args : {};

/** How far a block's records sit in from its head line. */
const BLOCK_INDENT = 2;

/**
 * The terminal rows a block may take: half of them, since Pi draws its editor, a draft, queued
 * messages, widgets and its footer below the transcript, and a head line that changes above the
 * viewport makes Pi clear the scrollback.
 */
const blockBudget = (rows: number | undefined): number =>
  Math.max(4, Math.floor((rows ?? 24) / 2));

/**
 * Pi's HTML export hands renderers a context whose `invalidate` does nothing; a live row's asks
 * Pi to redraw. The export draws outside any frame, so a claim it made would hide a live row.
 */
const isExport = (context: Context): boolean =>
  String(context.invalidate).replace(/\s/g, "") === "()=>{}";

/** A member's lines, or one failure line naming the cause: one row that throws costs only itself. */
function guarded(member: Member, width: number): string[] {
  try {
    return member.draw(width);
  } catch (cause) {
    return [failedToDraw(cause)];
  }
}

/**
 * A block: its head line, then the lead's record and the rows after it, indented under it, as
 * many as fit the budget. A row that stands alone (`Member.standsAlone`) is never drawn inside a
 * block: such a lead draws alone, and one after the lead ends the block.
 */
function blockLines(
  theme: Theme,
  lead: Member,
  after: readonly { member: Member; claim(): void }[],
  width: number,
  pad: number,
): string[] {
  const inner = Math.max(0, width - BLOCK_INDENT);
  const first = guarded(lead, inner);
  if (lead.standsAlone()) return guarded(lead, width);
  const budget = blockBudget(process.stdout.rows);
  const body = [first];
  const heads = [lead.head()];
  let used = 1 + first.length;
  for (const { member, claim } of after) {
    const lines = guarded(member, inner);
    if (member.standsAlone() || used + lines.length > budget) break;
    claim();
    body.push(lines);
    heads.push(member.head());
    used += lines.length;
  }
  const indent = " ".repeat(BLOCK_INDENT);
  return [
    drawBlockHead(paintOf(theme), heads, width, pad),
    ...body.flat().map((line) => indent + line),
  ];
}

/** The renderers `toolRenderers` makes: a self-framed ledger row. */
export interface LedgerRenderers {
  readonly renderShell: "self";
  renderCall(args: unknown, theme: Theme, context: Context): Component;
  renderResult(
    result: Pick<Settled, "content" | "details">,
    options: { expanded: boolean; isPartial: boolean },
    theme: Theme,
    context: Context,
  ): Component;
}

/**
 * The host's components drawn as text, indented by the pad Pi leaves a self-framed row to apply.
 * They are the host's own content, so they carry whatever colour the host gave them: Pi's edit
 * box keeps its background, while its other rows are text.
 */
const hostLines = (component: Component, width: number, pad: number) =>
  component
    .render(Math.max(0, width - 2 * pad))
    .map((line) => `${" ".repeat(pad)}${line}`);

/**
 * The `renderCall` and `renderResult` of a ledger row. `view` is pure and total: it is handed
 * partial arguments while they stream, no result while the call runs, and details of any shape
 * a saved session may hold. It runs at paint time, so a throw in it or in drawing becomes one
 * line carrying the cause instead of leaving Pi's renderer.
 *
 * With a `host`, which is the renderers Pi would have used, `view` may also return undefined
 * for a shape it does not know, and a throw in `view` or in drawing is no failure line: the row
 * draws the host's own components instead, call and result alike, as text without the card.
 * They are kept in a scratch in `context.state` and handed back as `lastComponent`, never
 * skyr's own, which the host's renderers would throw on. The host's `renderResult` is called
 * only for a final result, because a partial one may start timers the host cleans up only when
 * the result is final.
 *
 * With `steps`, the row joins its block of tool calls: the block's first row draws a head line and
 * every member's record under it, and the rest draw nothing, so the block has no blank rows inside.
 */
export function toolRenderers<Args>(
  view: (v: ToolView<Args>) => Row,
  host?: undefined,
  steps?: Steps,
): LedgerRenderers;
export function toolRenderers<Args>(
  view: (v: ToolView<Args>) => Row | undefined,
  host: ToolRenderers,
  steps?: Steps,
): LedgerRenderers;
export function toolRenderers<Args>(
  view: (v: ToolView<Args>) => Row | undefined,
  host?: ToolRenderers,
  steps?: Steps,
): LedgerRenderers {
  /** The record and its lines, or undefined where the host should draw: a shape `view` does not know, or a throw with a host. */
  const record = (
    input: ToolView<Args>,
    theme: Theme,
    memo: Memo,
    width: number,
    pad: number,
  ): { row: Row; lines: string[] } | undefined => {
    try {
      const row = view(input);
      return (
        row && {
          row,
          lines: linesOf(theme, memo, row, input.expanded, width, pad),
        }
      );
    } catch (cause) {
      if (!host) throw cause;
      // The host's own row is the answer; the cause has no surface to be shown on
      return undefined;
    }
  };
  const scratchOf = (state: RowState): HostScratch => (state.host ??= {});
  return {
    renderShell: "self" as const,
    renderCall(args: unknown, theme: Theme, context: Context): Component {
      const state = rowOf(context.state);
      const { expanded, outputPad } = context;
      const memo: Memo = {};
      let hosted: Component | undefined;
      let head: RecordSpec | undefined;
      let wasHosted = false;
      const alone = (width: number): string[] => {
        // Without a host a failure line is this component's whole answer, so the result adds none
        state.drew = state.settled !== undefined;
        const out = record(
          {
            args: argsOf<Args>(args),
            settled: state.settled,
            partial: state.partial,
            state: context.state,
            memo,
            expanded,
          },
          theme,
          memo,
          width,
          outputPad,
        );
        head = out?.row.head;
        wasHosted = out === undefined;
        if (out) return out.lines;
        state.drew = false;
        const scratch = scratchOf(state);
        hosted ??= scratch.call = host?.renderCall?.(args, theme, {
          ...context,
          lastComponent: scratch.call,
        });
        return hosted ? hostLines(hosted, width, outputPad) : [];
      };
      const { toolCallId } = context;
      const member: Member = {
        draw: alone,
        head: () => head,
        standsAlone: () =>
          wasHosted ||
          (state.settled?.content.some((part) => part.type === "image") ??
            false),
      };
      // An export draws each call once, outside any frame, so its rows never take part in blocks
      const live = steps && !isExport(context) ? steps : undefined;
      live?.renew(toolCallId, member);
      return drawn((width) => {
        const block = live?.paint(toolCallId, member);
        if (block === undefined) return alone(width);
        // A lead drew this row, result and all, so neither of its components draws again
        if (block === "claimed") {
          state.drew = true;
          return [];
        }
        if (block.joined) context.invalidate();
        return blockLines(theme, member, block.after, width, outputPad);
      });
    },
    renderResult(
      result: Pick<Settled, "content" | "details">,
      options: { expanded: boolean; isPartial: boolean },
      theme: Theme,
      context: Context,
    ): Component {
      const state = rowOf(context.state);
      if (options.isPartial) state.partial = result.content;
      else
        state.settled = {
          content: result.content,
          details: result.details,
          isError: context.isError,
          durationMs: context.durationMs,
        };
      const { expanded } = options;
      const memo: Memo = {};
      let hosted: Component | undefined;
      return drawn((width) => {
        if (state.drew || state.settled === undefined) return [];
        const lines = record(
          {
            args: argsOf<Args>(context.args),
            settled: state.settled,
            state: context.state,
            memo,
            expanded,
          },
          theme,
          memo,
          width,
          context.outputPad,
        )?.lines;
        if (lines) return lines;
        const scratch = scratchOf(state);
        // Pi's own object, typed by what a ledger row reads of it
        hosted ??= scratch.result = host?.renderResult?.(
          result as Parameters<NonNullable<ToolRenderers["renderResult"]>>[0],
          { expanded, isPartial: false },
          theme,
          { ...context, lastComponent: scratch.result },
        );
        return hosted ? hostLines(hosted, width, context.outputPad) : [];
      });
    },
  };
}

/**
 * The first line of a result's text, sanitized, with a leading `<tool>: ` removed: a record
 * already says which tool failed, and the model-facing message names it.
 */
export function reasonOf(content: Settled["content"], tool: string): string {
  const text = content.find((c) => c.type === "text")?.text ?? "";
  const first = sanitize(text.split("\n")[0] ?? "").trim();
  return first.startsWith(`${tool}: `) ? first.slice(tool.length + 2) : first;
}

/** The lines of a result's text after the first, sanitized, blank ones dropped: a failure's rail. */
export function restOf(content: Settled["content"]): string[] {
  const text = content.find((c) => c.type === "text")?.text ?? "";
  return text
    .split("\n")
    .slice(1)
    .map((line) => sanitize(line).trim())
    .filter((line) => line !== "");
}

/** Pi's measure of the call as a fact; none without one. */
export function durationFact(settled: Settled | undefined): Fact[] {
  return settled?.durationMs === undefined
    ? []
    : [{ text: formatDuration(settled.durationMs), kind: "measure" }];
}

/**
 * A custom message as ledger records, or as its text where `records` finds none or throws.
 * Returning undefined or throwing would hand the message to Pi's purple box, which draws a
 * model's or a process's text as markdown with its escape sequences intact, so this does
 * neither. Collapsed, the text shows `previewLines` of its lines.
 */
export function messageComponent(
  theme: Theme,
  message: { content: string | readonly { type: string; text?: string }[] },
  options: { expanded: boolean; outputPad: number },
  previewLines: number,
  records: (text: string, expanded: boolean) => readonly Row[] | undefined,
): Component {
  const { expanded, outputPad } = options;
  const text =
    typeof message.content === "string"
      ? message.content
      : message.content.map((c) => (c.type === "text" ? c.text : "")).join("");
  const asText = (before: string[] = []) =>
    drawn((width) => {
      const paint = paintOf(theme);
      const lines = [...before, ...text.split("\n").map(sanitize)];
      const shown = expanded ? lines : lines.slice(0, previewLines);
      const hidden = lines.length - shown.length;
      return [
        ...shown,
        ...(hidden > 0
          ? [moreLines(glyphsOf(paint.mode).ellipsis, hidden)]
          : []),
      ].map(
        (line) =>
          `${" ".repeat(outputPad)}${styled(paint, fitToWidth(line, Math.max(0, width - 2 * outputPad), glyphsOf(paint.mode).ellipsis), { fg: paint.theme.colors.muted })}`,
      );
    });
  try {
    const rows = records(text, expanded);
    if (!rows) return asText();
    const memos = rows.map((): Memo => ({}));
    return drawn((width) =>
      rows.flatMap((row, i) =>
        linesOf(theme, memos[i] ?? {}, row, expanded, width, outputPad),
      ),
    );
  } catch (cause) {
    const mark = glyphsOf(tierOf(process.env)).mark.failed;
    const why = sanitize(describeCause(cause));
    return asText([`${mark} could not draw this message: ${why}`]);
  }
}

/** A record without its mark and facts, which the row decides once it knows how the call ended. */
export type Head = Omit<RecordSpec, "mark" | "facts">;

/** A failed call: its reason as the explaining fact, and the rest of its message on a rail. */
export function failedRow(head: Head, settled: Settled, tool: string): Row {
  return {
    head: {
      ...head,
      mark: "failed",
      facts: [
        { text: reasonOf(settled.content, tool), kind: "explain" },
        ...durationFact(settled),
      ],
    },
    rail: { lines: restOf(settled.content), collapsed: 3, ink: "muted" },
  };
}

/** A result whose details this build does not know: done, with the result's first line. */
export function plainRow(head: Head, settled: Settled, tool: string): Row {
  return {
    head: {
      ...head,
      mark: "done",
      facts: [
        { text: reasonOf(settled.content, tool), kind: "measure" },
        ...durationFact(settled),
      ],
    },
  };
}
