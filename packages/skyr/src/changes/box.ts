/**
 * The `/changes` box: the files that changed, under who changed them, and one file's diff. It
 * only reads.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ChangedPath } from "../rewind/plan.js";
import { type Glyphs, glyphsOf } from "../ui/caps.js";
import { colourDiff } from "../ui/diff.js";
import { fitToWidth } from "../ui/fit.js";
import { plural } from "../ui/format.js";
import { keyName } from "../ui/hint.js";
import { styled, type Token } from "../ui/palette.js";
import {
  openPanel,
  type Panel,
  type PanelContent,
  type PanelHint,
} from "../ui/panel.js";
import { pickRow } from "../ui/pick-row.js";
import { describeCause, oneLine, sanitize, sanitizeBlock } from "../ui/text.js";

/** Without line counts, or with both 0, for a file that has no lines to compare. */
type ListedFile = ChangedPath & { added?: number; removed?: number };

export interface ChangesSource {
  /** When the session's first point was, as the user reads it. */
  since: string;
  /** Sorted by path. */
  files: readonly ListedFile[];
  /** The file's diff, as `numbered` gives it. */
  diff(path: string): Promise<string[]>;
  /** Shown above the list. */
  notice?: string;
  /** Pi's own colouring. */
  renderDiff: (diff: string) => string;
}

const MAX_LINES = 5_000;
/** Colouring compares a changed line word by word, which a minified file's line would stall. */
const MAX_LINE_CHARS = 1_000;
const ERROR_CHARS = 200;

const GROUPS: readonly {
  by: ChangedPath["by"];
  title: string;
  token: Token;
}[] = [
  {
    by: "both",
    title: "by the agent, and by you, a subagent or a background job",
    token: "warning",
  },
  { by: "agent", title: "by the agent", token: "muted" },
  {
    by: "git",
    title: "by a command of the agent's that also ran git",
    token: "warning",
  },
  {
    by: "others",
    title: "not by the agent: you, a subagent or a background job",
    token: "muted",
  },
];

/** A side the snapshots could not hold, so there is nothing to compare. */
const isUnseen = ({ before, after }: ListedFile) =>
  before === "unseen" || after === "unseen";

const statusOf = ({ before, after }: ListedFile) =>
  before === null ? "new" : after === null ? "deleted" : "";

interface Diff {
  path: string;
  /** Sanitized; absent while git is at work. */
  lines?: string[];
  /** Lines left out after `lines`. */
  more: number;
  failure?: string;
  /** `lines` in the theme's colours, and then cut to a width. */
  coloured?: string[];
  cut?: { width: number; rows: string[] };
}

class ChangesBox implements PanelContent {
  /** The file whose diff is shown; absent for the list. */
  private shown: Diff | undefined;
  /** In the order listed: by group. */
  private readonly files: readonly ListedFile[];
  private readonly statusCols: number;
  private cursor = 0;
  /** First row of the list in view, and how many fit. */
  private top = 0;
  private rows = 1;
  private gone = false;
  private readonly glyphs: Glyphs;

  constructor(
    private readonly panel: Panel,
    private readonly source: ChangesSource,
  ) {
    this.glyphs = glyphsOf(panel.paint.mode);
    this.files = GROUPS.flatMap(({ by }) =>
      source.files.filter((file) => file.by === by),
    );
    this.statusCols = Math.max(0, ...this.files.map((f) => statusOf(f).length));
  }

  body(width: number, rows: number): string[] {
    return this.shown
      ? this.diffRows(this.shown, width)
      : this.listRows(width, rows);
  }

  hints(): PanelHint[] {
    const file = this.files[this.cursor];
    if (this.shown || !file || isUnseen(file)) return [];
    const enter = keyName(this.panel.keys, "tui.select.confirm");
    return [{ text: `${enter} diff`, rank: 3 }];
  }

  escape(): string | undefined {
    return this.shown ? "back" : undefined;
  }

  key(data: string): boolean {
    const { keys } = this.panel;
    // In a diff every other key is the panel's, to scroll with
    if (this.shown) {
      if (!keys.matches(data, "tui.select.cancel")) return false;
      this.shown = undefined;
      return true;
    }
    const move = keys.matches(data, "tui.select.up")
      ? -1
      : keys.matches(data, "tui.select.down")
        ? 1
        : keys.matches(data, "tui.select.pageUp")
          ? -this.rows
          : keys.matches(data, "tui.select.pageDown")
            ? this.rows
            : 0;
    if (move)
      this.cursor = Math.max(
        0,
        Math.min(this.files.length - 1, this.cursor + move),
      );
    else if (keys.matches(data, "tui.select.confirm")) {
      const file = this.files[this.cursor];
      if (file && !isUnseen(file)) this.open(file.path);
    } else return false;
    return true;
  }

  invalidate(): void {
    if (!this.shown) return;
    delete this.shown.coloured;
    delete this.shown.cut;
  }

  closed(): void {
    this.gone = true;
  }

  private open(path: string): void {
    const diff: Diff = { path, more: 0 };
    this.shown = diff;
    this.panel.scrollTo(0);
    void this.load(diff);
  }

  /** Never rejects. What arrives after the diff was left goes nowhere. */
  private async load(diff: Diff): Promise<void> {
    try {
      const lines = await this.source.diff(diff.path);
      diff.lines = lines
        .slice(0, MAX_LINES)
        .map((line) =>
          sanitizeBlock(line.slice(0, MAX_LINE_CHARS)).replaceAll("\t", "  "),
        );
      diff.more = lines.length - diff.lines.length;
    } catch (error: unknown) {
      diff.failure = oneLine(describeCause(error), ERROR_CHARS);
    }
    if (this.shown === diff && !this.gone) this.panel.redraw();
  }

  private listRows(width: number, rows: number): string[] {
    this.rows = rows;
    const { since, notice } = this.source;
    const lines = this.wrapped(`changed since ${since}`, "muted", width);
    if (notice) lines.push(...this.wrapped(sanitize(notice), "warning", width));
    lines.push("");
    /** The cursor's row, and the first of those above it that belong to it. */
    let at = 0;
    let lead = 0;
    let index = 0;
    for (const { by, title, token } of GROUPS) {
      const files = this.files.filter((file) => file.by === by);
      if (files.length === 0) continue;
      const heading = lines.length;
      lines.push(...this.wrapped(`${title} (${files.length})`, token, width));
      for (const [i, file] of files.entries()) {
        const isSelected = index === this.cursor;
        if (isSelected) {
          at = lines.length;
          lead = index === 0 ? 0 : i === 0 ? heading : at;
        }
        lines.push(this.fileRow(file, isSelected, width));
        index++;
      }
    }
    this.top = Math.max(Math.min(this.top, lead), at - rows + 1);
    this.panel.scrollTo(this.top);
    return lines;
  }

  private fileRow(
    file: ListedFile,
    isSelected: boolean,
    width: number,
  ): string {
    const status = this.statusCols
      ? `${statusOf(file).padEnd(this.statusCols)}  `
      : "";
    const { added, removed } = file;
    const size = isUnseen(file)
      ? "not saved at the time"
      : added || removed
        ? `+${added} -${removed}`
        : "";
    return pickRow(
      this.panel.paint,
      `${status}${sanitize(file.path)}`,
      size,
      isSelected,
      width,
    );
  }

  private diffRows(diff: Diff, width: number): string[] {
    const head = [...this.wrapped(sanitize(diff.path), "text", width), ""];
    const say = (text: string, token: Token) => [
      ...head,
      ...this.wrapped(text, token, width),
    ];
    if (diff.failure !== undefined)
      return say(`no diff: ${diff.failure}`, "warning");
    const { lines } = diff;
    if (!lines)
      return say(`looking at the file${this.glyphs.ellipsis}`, "muted");
    diff.coloured ??=
      colourDiff(lines, this.source.renderDiff) ??
      lines.map((line) => this.ink(line, "text"));
    if (diff.cut?.width !== width) {
      const rows = diff.coloured.map((line) => this.cut(` ${line}`, width));
      if (diff.more > 0)
        rows.push(
          ...this.wrapped(plural(diff.more, "more line"), "muted", width),
        );
      diff.cut = { width, rows };
    }
    return [...head, ...diff.cut.rows];
  }

  private wrapped(text: string, token: Token, width: number): string[] {
    return wrapTextWithAnsi(text, Math.max(1, width - 1)).map((line) =>
      this.ink(this.cut(` ${line}`, width), token),
    );
  }

  private cut(text: string, width: number): string {
    return fitToWidth(text, width, this.glyphs.ellipsis);
  }

  private ink(text: string, token: Token): string {
    const { paint } = this.panel;
    return styled(paint, text, { fg: paint.theme.colors[token] });
  }
}

/** Shows the box until it is closed. */
export function openChangesBox(
  ui: Pick<ExtensionContext["ui"], "custom">,
  rule: Parameters<typeof openPanel>[1]["rule"],
  source: ChangesSource,
): Promise<void> {
  return openPanel(
    ui,
    { title: "changes", rule },
    (panel) => new ChangesBox(panel, source),
  );
}
