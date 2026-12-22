/**
 * The `/changes` box: the files that changed, under who changed them, and one file's diff. It
 * only reads.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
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
import { wrapped } from "../ui/wrap.js";

/** Without line counts, or with both 0, for a file that has no lines to compare. */
type ListedFile = ChangedPath & { added?: number; removed?: number };

export interface Changes {
  /** When the session's first point was, as the user reads it. */
  since: string;
  /** Sorted by path. */
  files: readonly ListedFile[];
  /** The file's diff, as `numbered` gives it. */
  diff(path: string): Promise<string[]>;
  /** Shown above the list. */
  notice?: string;
}

export interface ChangesSource {
  /** Called once, when the box opens; what it rejects with is shown in the box. */
  load(): Promise<Changes>;
  /** Pi's own colouring. */
  renderDiff: (diff: string) => string;
}

/** What is drawn of one diff, so that wrapping it never holds up the screen for long. */
const MAX_LINES = 5_000;
const MAX_CHARS = 300_000;
const MAX_LINE_CHARS = 1_000;
/**
 * The most that marking the changed words may cost, as the sum of each line's length squared:
 * some 60 ms. Pi compares a changed line word by word with the one it replaced.
 */
const MAX_WORD_COST = 4_000_000;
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

interface List extends Changes {
  /** Those with files, in the order shown. */
  groups: { title: string; token: Token; files: readonly ListedFile[] }[];
  statusCols: number;
}

function listOf(changes: Changes): List {
  const groups = GROUPS.map(({ by, title, token }) => {
    const files = changes.files.filter((file) => file.by === by);
    return { title: `${title} (${files.length})`, token, files };
  }).filter(({ files }) => files.length > 0);
  return {
    ...changes,
    groups,
    files: groups.flatMap(({ files }) => files),
    statusCols: changes.files.reduce(
      (most, file) => Math.max(most, statusOf(file).length),
      0,
    ),
  };
}

/** `line`, colours and all, on rows of at most `cols` columns; code is not broken at its spaces. */
function broken(line: string, cols: number): string[] {
  const width = visibleWidth(line);
  if (width <= cols) return [line];
  const rows: string[] = [];
  for (let at = 0; at < width; ) {
    const row = sliceByColumn(line, at, cols, true);
    rows.push(row);
    // A wide character that did not fit starts the next row
    at += visibleWidth(row) || cols;
  }
  return rows;
}

interface Diff {
  path: string;
  /** Sanitized; absent while git is at work. */
  lines?: string[];
  /** Lines left out after `lines`. */
  more: number;
  failure?: string;
  /** `lines` in the theme's colours, and then wrapped to a width. */
  coloured?: string[];
  drawn?: { width: number; rows: string[] };
}

class ChangesBox implements PanelContent {
  /** Absent while the files are looked at. */
  private list: List | undefined;
  private failure: string | undefined;
  /** The file whose diff is shown; absent for the list. */
  private shown: Diff | undefined;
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
    void this.look();
  }

  body(width: number, rows: number): string[] {
    this.rows = rows;
    if (this.failure !== undefined)
      return this.say(this.failure, "warning", width);
    if (!this.list)
      return this.say(
        `looking at the files${this.glyphs.ellipsis}`,
        "muted",
        width,
      );
    if (this.shown) return this.diffRows(this.shown, width);
    return this.listRows(this.list, width, rows);
  }

  hints(): PanelHint[] {
    const file = this.list?.files[this.cursor];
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
        Math.min((this.list?.files.length ?? 1) - 1, this.cursor + move),
      );
    else if (keys.matches(data, "tui.select.confirm")) {
      const file = this.list?.files[this.cursor];
      if (file && !isUnseen(file)) this.open(file.path);
    } else return false;
    return true;
  }

  invalidate(): void {
    if (!this.shown) return;
    delete this.shown.coloured;
    delete this.shown.drawn;
  }

  closed(): void {
    this.gone = true;
  }

  /** Never rejects. */
  private async look(): Promise<void> {
    try {
      this.list = listOf(await this.source.load());
    } catch (error: unknown) {
      this.failure = oneLine(describeCause(error), ERROR_CHARS);
    }
    if (!this.gone) this.panel.redraw();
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
      const lines = (await this.list?.diff(diff.path)) ?? [];
      diff.lines = [];
      let left = MAX_CHARS;
      for (const line of lines.slice(0, MAX_LINES)) {
        const text = sanitizeBlock(line.slice(0, MAX_LINE_CHARS));
        const cut = line.length > MAX_LINE_CHARS ? this.glyphs.ellipsis : "";
        left -= text.length;
        if (left < 0) break;
        diff.lines.push(`${text.replaceAll("\t", "  ")}${cut}`);
      }
      diff.more = lines.length - diff.lines.length;
    } catch (error: unknown) {
      diff.failure = oneLine(describeCause(error), ERROR_CHARS);
    }
    if (this.shown === diff && !this.gone) this.panel.redraw();
  }

  private listRows(list: List, width: number, rows: number): string[] {
    const { since, notice, groups, statusCols } = list;
    const [first] = groups;
    if (!first)
      return this.say(`no file is different from ${since}`, "muted", width);
    const lines = this.say(`changed since ${since}`, "muted", width);
    if (notice) {
      // Leaves room for the blank line, the first heading and its first file
      const heading = this.say(first.title, first.token, width).length;
      const most = Math.max(1, rows - lines.length - heading - 2);
      lines.push(...this.say(sanitize(notice), "warning", width, most));
    }
    lines.push("");
    /** The cursor's row, and the first of those above it that belong to it. */
    let at = 0;
    let lead = 0;
    let index = 0;
    for (const { title, token, files } of groups) {
      const heading = lines.length;
      lines.push(...this.say(title, token, width));
      for (const [i, file] of files.entries()) {
        const isSelected = index === this.cursor;
        if (isSelected) {
          at = lines.length;
          lead = index === 0 ? 0 : i === 0 ? heading : at;
        }
        lines.push(this.fileRow(file, statusCols, isSelected, width));
        index++;
      }
    }
    this.top = Math.max(Math.min(this.top, lead), at - rows + 1);
    this.panel.scrollTo(this.top);
    return lines;
  }

  private fileRow(
    file: ListedFile,
    statusCols: number,
    isSelected: boolean,
    width: number,
  ): string {
    const status = statusCols ? `${statusOf(file).padEnd(statusCols)}  ` : "";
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
    const head = [...this.say(sanitize(diff.path), "text", width), ""];
    const { failure, lines } = diff;
    if (failure !== undefined)
      return [...head, ...this.say(`no diff: ${failure}`, "warning", width)];
    if (!lines)
      return [
        ...head,
        ...this.say(
          `looking at the file${this.glyphs.ellipsis}`,
          "muted",
          width,
        ),
      ];
    diff.coloured ??= this.coloured(lines);
    if (diff.drawn?.width !== width) {
      const room = Math.max(1, width - 1);
      const rows = diff.coloured
        .flatMap((line) => broken(line, room))
        .map((row) => this.cut(` ${row}`, width));
      if (diff.more > 0)
        rows.push(...this.say(plural(diff.more, "more line"), "muted", width));
      diff.drawn = { width, rows };
    }
    return [...head, ...diff.drawn.rows];
  }

  private coloured(lines: readonly string[]): string[] {
    const cost = lines.reduce((sum, { length }) => sum + length ** 2, 0);
    // A line by itself has no other to be compared with
    const parts = cost > MAX_WORD_COST ? lines.map((line) => [line]) : [lines];
    return parts.flatMap(
      (part) =>
        colourDiff(part, this.source.renderDiff) ??
        part.map((line) => this.ink(line, "text")),
    );
  }

  private say(
    text: string,
    token: Token,
    width: number,
    most?: number,
  ): string[] {
    return wrapped(this.panel.paint, text, token, width, most);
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
