/**
 * The `/rewind` box: first the prompts to go back to, then what to take back, with every file
 * that would change or stay. It changes nothing; it closes with what was chosen.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type Glyphs, glyphsOf } from "../ui/caps.js";
import { fitToWidth } from "../ui/fit.js";
import { plural } from "../ui/format.js";
import { keyName } from "../ui/hint.js";
import { selected, styled, type Token } from "../ui/palette.js";
import {
  openPanel,
  type Panel,
  type PanelContent,
  type PanelHint,
} from "../ui/panel.js";
import { describeCause, oneLine, sanitize } from "../ui/text.js";
import type { RewindPlan, WorkSize } from "./plan.js";
import type { PromptPoint } from "./session.js";

/** `chat` leaves the files as they are. */
type Scope = "both" | "files" | "chat";

export interface Choice {
  /** Absent to undo the last rewind; `scope` is `files` then. */
  prompt?: PromptPoint;
  scope: Scope;
  /** Absent when the files could not be looked at; `scope` is `chat` then. */
  plan?: RewindPlan;
}

export interface BoxSource {
  /** Newest first; none only where there is a rewind to undo. */
  prompts: readonly PromptPoint[];
  /** Why no files can be taken back at all, when that is so. */
  noFiles?: string;
  /** The agent's work for each prompt, in their order; undefined where none was saved. */
  sizes(): Promise<(WorkSize | undefined)[]>;
  plan(prompt: PromptPoint): Promise<RewindPlan>;
  /** Plans the way back over the last rewind; absent when there is none to undo. */
  undo?(): Promise<RewindPlan>;
}

const ERROR_CHARS = 200;

/** Lines about one kind of file, under a heading. */
interface Group {
  title: string;
  token: Token;
  files: { path: string; note?: string }[];
}

type Step =
  | { name: "prompts" }
  | {
      name: "scope";
      /** Absent for undoing the last rewind. */
      prompt?: PromptPoint;
      plan?: RewindPlan;
      failure?: string;
      picked: number;
      /** Every file, in place of the choices. */
      all: boolean;
    };

const LABELS: Record<Scope, string> = {
  both: "files and chat",
  files: "files only",
  chat: "chat only",
};

const groupsOf = ({ back, kept }: RewindPlan): Group[] =>
  [
    {
      title: "goes back",
      token: "muted" as const,
      files: back.filter((f) => !f.byCommand),
    },
    {
      title: "goes back, with anything else written to it while a command ran",
      token: "warning" as const,
      files: back.filter((f) => f.byCommand),
    },
  ]
    .map(({ files, ...group }) => ({
      ...group,
      files: files.map(({ path, before }) => ({
        path,
        ...(before === null ? { note: "removed" } : {}),
      })),
    }))
    .concat({
      title: "stays as it is",
      token: "warning" as const,
      files: kept.map(({ path, why }) => ({ path, note: why })),
    })
    .filter(({ files }) => files.length > 0);

class RewindBox implements PanelContent {
  private step: Step = { name: "prompts" };
  /** The rows of the first step; undefined is the one that undoes the last rewind. */
  private readonly targets: readonly (PromptPoint | undefined)[];
  private cursor: number;
  /** First row in view of the prompt list, and how many fit. */
  private top = 0;
  private rows = 1;
  private sizes: (WorkSize | undefined)[] | undefined;
  private sizesFailed = false;
  private truncated = false;
  private readonly glyphs: Glyphs;

  constructor(
    private readonly panel: Panel,
    private readonly source: BoxSource,
    private readonly choose: (choice: Choice) => void,
  ) {
    this.glyphs = glyphsOf(panel.paint.mode);
    this.targets = [...(source.undo ? [undefined] : []), ...source.prompts];
    this.cursor = source.undo && source.prompts.length > 0 ? 1 : 0;
    if (source.noFiles === undefined) void this.measure();
  }

  body(width: number, rows: number): string[] {
    const { step } = this;
    if (step.name === "prompts") return this.promptRows(width, rows);
    const groups = step.plan ? groupsOf(step.plan) : [];
    if (step.all) return this.fileRows(groups, Number.POSITIVE_INFINITY, width);

    const lines = this.scopes(step).map((scope, i) =>
      this.item(`${i + 1}  ${LABELS[scope]}`, "", i === step.picked, width),
    );
    const say = (text: string, token: Token) =>
      lines.push(
        "",
        ...wrapTextWithAnsi(text, Math.max(1, width - 1)).map((line) =>
          this.ink(` ${line}`, token),
        ),
      );
    const reason = this.source.noFiles ?? step.failure;
    if (reason) say(`files stay as they are: ${reason}`, "warning");
    else if (!step.plan)
      say(`looking at the files${this.glyphs.ellipsis}`, "muted");
    else if (step.plan.back.length === 0)
      say(
        step.prompt
          ? "no file changes of the agent's to take back"
          : "no file can go back to before the last rewind",
        "muted",
      );
    if (groups.length > 0) {
      lines.push("");
      const room = Math.max(0, rows - lines.length);
      const files = this.fileRows(groups, room, width);
      this.truncated =
        files.length <
        this.fileRows(groups, Number.POSITIVE_INFINITY, width).length;
      lines.push(...files);
    }
    return lines;
  }

  hints(): PanelHint[] {
    const { step } = this;
    const enter = keyName(this.panel.keys, "tui.select.confirm");
    if (step.name === "prompts") return [{ text: `${enter} choose`, rank: 3 }];
    if (step.all) return [];
    const ready = this.ready(step);
    return [
      ...(this.scopes(step).length > 1
        ? [{ text: `1-${this.scopes(step).length} pick`, rank: 2 }]
        : []),
      ...(ready && this.scopes(step).length > 0
        ? [{ text: `${enter} ${step.prompt ? "go back" : "undo"}`, rank: 4 }]
        : []),
      ...(this.truncated ? [{ text: "a all files", rank: 3 }] : []),
    ];
  }

  escape(): string | undefined {
    return this.step.name === "prompts" ? undefined : "back";
  }

  key(data: string): boolean {
    const { step } = this;
    const { keys } = this.panel;
    const move = keys.matches(data, "tui.select.up")
      ? -1
      : keys.matches(data, "tui.select.down")
        ? 1
        : 0;
    const page = keys.matches(data, "tui.select.pageUp")
      ? -this.rows
      : keys.matches(data, "tui.select.pageDown")
        ? this.rows
        : 0;
    const confirm = keys.matches(data, "tui.select.confirm");
    if (step.name === "prompts") {
      const last = this.targets.length - 1;
      if (move || page)
        this.cursor = Math.max(0, Math.min(last, this.cursor + move + page));
      else if (confirm) this.open(this.cursor);
      else return false;
      return true;
    }
    if (keys.matches(data, "tui.select.cancel")) {
      if (step.all) step.all = false;
      else this.step = { name: "prompts" };
      this.panel.scrollTo(0);
      return true;
    }
    if (step.all) return false;
    const scopes = this.scopes(step);
    const scope = scopes[step.picked];
    const digit = /^[1-9]$/.test(data) ? Number(data) - 1 : -1;
    if (move)
      step.picked = Math.max(
        0,
        Math.min(scopes.length - 1, step.picked + move),
      );
    else if (digit >= 0 && digit < scopes.length) step.picked = digit;
    else if (data === "a" && this.truncated) step.all = true;
    else if (confirm && scope && this.ready(step)) {
      const { prompt, plan } = step;
      this.choose({
        ...(prompt ? { prompt } : {}),
        scope,
        ...(plan ? { plan } : {}),
      });
      this.panel.close();
    } else return false;
    return true;
  }

  invalidate(): void {}
  closed(): void {}

  private open(index: number): void {
    const prompt = this.targets[index];
    const step: Step = {
      name: "scope",
      ...(prompt ? { prompt } : {}),
      picked: 0,
      all: false,
    };
    this.step = step;
    this.truncated = false;
    this.panel.scrollTo(0);
    if (this.source.noFiles !== undefined) return;
    if (prompt && !prompt.files) {
      step.failure = "they were not saved for this prompt";
      return;
    }
    const planning = prompt ? this.source.plan(prompt) : this.source.undo?.();
    planning
      ?.then(
        (plan) => {
          step.plan = plan;
        },
        (error: unknown) => {
          step.failure = oneLine(describeCause(error), ERROR_CHARS);
        },
      )
      .finally(() => {
        // With fewer choices left, the number picked meanwhile could mean another one
        if (this.scopes(step).length === 1) step.picked = 0;
        this.panel.redraw();
      });
  }

  /** Never rejects: without the sizes the list still works. */
  private async measure(): Promise<void> {
    try {
      this.sizes = await this.source.sizes();
    } catch {
      this.sizesFailed = true;
    }
    this.panel.redraw();
  }

  private scopes(step: Step & { name: "scope" }): Scope[] {
    const files = step.plan ? step.plan.back.length > 0 : !this.ready(step);
    if (!step.prompt) return files ? ["files"] : [];
    return files ? ["both", "files", "chat"] : ["chat"];
  }

  /** The files have been looked at, or can't be. */
  private ready(step: Step & { name: "scope" }): boolean {
    return (
      step.plan !== undefined ||
      step.failure !== undefined ||
      this.source.noFiles !== undefined
    );
  }

  private promptRows(width: number, rows: number): string[] {
    this.rows = rows;
    this.top = Math.max(
      Math.min(this.top, this.cursor),
      this.cursor - rows + 1,
    );
    this.panel.scrollTo(this.top);
    return this.targets.map((prompt, i) =>
      this.item(
        prompt
          ? sanitize(prompt.text).trim() || "(empty)"
          : "undo the last rewind of the files",
        prompt ? this.sizeOf(i - (this.source.undo ? 1 : 0)) : "",
        i === this.cursor,
        width,
      ),
    );
  }

  private sizeOf(index: number): string {
    if (this.source.noFiles !== undefined || this.sizesFailed) return "";
    if (!this.sizes) return this.glyphs.ellipsis;
    const size = this.sizes[index];
    if (!size) return "files not saved";
    if (size.files === 0) return "";
    return `${plural(size.files, "file")} +${size.added} -${size.removed}`;
  }

  /** One selectable row: `text`, cut to leave room for `end` at the right edge. */
  private item(
    text: string,
    end: string,
    isSelected: boolean,
    width: number,
  ): string {
    const tail = end ? `  ${end} ` : " ";
    const room = Math.max(0, width - 3 - visibleWidth(tail));
    const label = fitToWidth(text, room, this.glyphs.ellipsis);
    const gap = " ".repeat(Math.max(0, room - visibleWidth(label)));
    const row = (lead: string) =>
      fitToWidth(` ${lead} ${label}${gap}${tail}`, width, this.glyphs.ellipsis);
    if (!isSelected) return this.ink(row(" "), "muted");
    const line = row(this.glyphs.now);
    return selected(this.panel.paint, line, line);
  }

  /** The groups in at most `room` lines, each cut group saying how many files it leaves out. */
  private fileRows(
    groups: readonly Group[],
    room: number,
    width: number,
  ): string[] {
    // One file at a time to each group in turn, so a long one never hides another
    const shown = groups.map(() => 0);
    let left = room - groups.length;
    for (let gave = true; gave && left > 0; ) {
      gave = false;
      groups.forEach(({ files }, i) => {
        if (left <= 0 || (shown[i] ?? 0) >= files.length) return;
        shown[i] = (shown[i] ?? 0) + 1;
        left--;
        gave = true;
      });
    }
    return groups
      .flatMap(({ title, token, files }, i) => {
        const cut = files.length - (shown[i] ?? 0);
        const count =
          cut > 0 ? `${files.length}, ${cut} not shown` : files.length;
        return [
          this.ink(this.cut(` ${title} (${count})`, width), token),
          ...files.slice(0, shown[i]).map((file) => this.fileRow(file, width)),
        ];
      })
      .slice(0, Math.max(0, room));
  }

  private fileRow(
    { path, note }: { path: string; note?: string },
    width: number,
  ): string {
    const name = `   ${sanitize(path)}`;
    if (!note) return this.ink(this.cut(name, width), "text");
    const left = Math.max(0, width - visibleWidth(name) - 2);
    return `${this.ink(this.cut(name, width), "text")}${left > 3 ? `  ${this.ink(this.cut(sanitize(note), left), "muted")}` : ""}`;
  }

  private cut(text: string, width: number): string {
    return fitToWidth(text, width, this.glyphs.ellipsis);
  }

  private ink(text: string, token: Token): string {
    const { paint } = this.panel;
    return styled(paint, text, { fg: paint.theme.colors[token] });
  }
}

/** Shows the box; resolves to the choice, or undefined when it was closed without one. */
export async function openRewindBox(
  ui: Pick<ExtensionContext["ui"], "custom">,
  rule: Parameters<typeof openPanel>[1]["rule"],
  source: BoxSource,
): Promise<Choice | undefined> {
  let choice: Choice | undefined;
  await openPanel(
    ui,
    { title: "rewind", rule },
    (panel) =>
      new RewindBox(panel, source, (chosen) => {
        choice = chosen;
      }),
  );
  return choice;
}
