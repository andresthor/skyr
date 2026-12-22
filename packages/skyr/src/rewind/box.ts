/**
 * The `/rewind` box: first the prompts to go back to, then what to take back, with every file
 * that would change or stay. It changes nothing; it closes with what was chosen.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { type Glyphs, glyphsOf } from "../ui/caps.js";
import { fitToWidth } from "../ui/fit.js";
import { formatClock, plural } from "../ui/format.js";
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
import type { Offer } from "./taken.js";

/** `chat` leaves the files as they are. */
type Scope = "both" | "files" | "chat";

export interface Choice {
  /** Absent to bring back what a rewind took; `scope` is `files` then. */
  prompt?: PromptPoint;
  offer?: Offer;
  scope: Scope;
  /** Absent when the files could not be looked at; `scope` is `chat` then. */
  plan?: RewindPlan;
}

export interface BoxSource {
  /** Newest first; none only where there is an offer. */
  prompts: readonly PromptPoint[];
  /** Why no files can be taken back at all, when that is so. */
  noFiles?: string;
  /** The agent's work for each prompt, in their order; undefined where none was saved. */
  sizes(): Promise<(WorkSize | undefined)[]>;
  plan(prompt: PromptPoint): Promise<RewindPlan>;
  /** What earlier rewinds took and can bring back. */
  offers: readonly Offer[];
  /** Shown above the list. */
  notice?: string;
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
      /** Absent for an offer. */
      prompt?: PromptPoint;
      offer?: Offer;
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

const labelOf = ({ whole, at, plan }: Offer): string =>
  whole
    ? "undo the last rewind of the files"
    : `bring back ${plural(plan.back.length, "file")} the rewind at ${formatClock(new Date(at))} took`;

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
      files: files.map(({ path, before, beside }) => ({
        path,
        ...(before === null
          ? { note: "removed" }
          : beside === undefined
            ? {}
            : { note: `was ${beside}, which is something else now` }),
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
  /** The rows of the first step: undoing the last rewind, the prompts, then older rewinds. */
  private readonly targets: readonly (
    | { prompt: PromptPoint; index: number }
    | { offer: Offer }
  )[];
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
    const offers = source.offers.map((offer) => ({ offer }));
    this.targets = [
      ...offers.filter(({ offer }) => offer.whole),
      ...source.prompts.map((prompt, index) => ({ prompt, index })),
      ...offers.filter(({ offer }) => !offer.whole),
    ];
    this.cursor = Math.max(
      0,
      this.targets.findIndex((target) => "prompt" in target),
    );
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
      lines.push("", ...this.wrapped(text, token, width));
    const reason = this.source.noFiles ?? step.failure;
    if (reason) say(`files stay as they are: ${reason}`, "warning");
    else if (!step.plan)
      say(`looking at the files${this.glyphs.ellipsis}`, "muted");
    else if (step.plan.back.length === 0)
      say("no file changes of the agent's to take back", "muted");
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
        ? [
            {
              text: `${enter} ${step.prompt ? "go back" : "bring back"}`,
              rank: 4,
            },
          ]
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
      const { prompt, offer, plan } = step;
      this.choose({
        ...(prompt ? { prompt } : {}),
        ...(offer ? { offer } : {}),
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
    const target = this.targets[index];
    if (!target) return;
    const step: Step & { name: "scope" } = {
      name: "scope",
      ...("prompt" in target
        ? { prompt: target.prompt }
        : { offer: target.offer, plan: target.offer.plan }),
      picked: 0,
      all: false,
    };
    this.step = step;
    this.truncated = false;
    this.panel.scrollTo(0);
    const { prompt } = step;
    if (this.source.noFiles !== undefined || !prompt) return;
    if (!prompt.files) {
      step.failure = "they were not saved for this prompt";
      return;
    }
    this.source
      .plan(prompt)
      .then(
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
    const { notice } = this.source;
    // Room for the blank line and the cursor's row, so neither pushes the notice's start out
    const most = Math.max(1, rows - 2);
    const head = notice
      ? [...this.wrapped(notice, "warning", width, most), ""]
      : [];
    const at = head.length + this.cursor;
    // On the first row the notice above it is in view too
    const highest = this.cursor === 0 ? 0 : at;
    this.top = Math.max(Math.min(this.top, highest), at - rows + 1);
    this.panel.scrollTo(this.top);
    const list = this.targets.map((target, i) =>
      this.item(
        "prompt" in target
          ? sanitize(target.prompt.text).trim() || "(empty)"
          : labelOf(target.offer),
        "prompt" in target ? this.sizeOf(target.index) : "",
        i === this.cursor,
        width,
      ),
    );
    return [...head, ...list];
  }

  /** `text` on at most `most` lines; a cut one ends in an ellipsis. */
  private wrapped(
    text: string,
    token: Token,
    width: number,
    most = Number.POSITIVE_INFINITY,
  ): string[] {
    const room = Math.max(1, width - 1);
    const lines = wrapTextWithAnsi(text, room);
    if (lines.length > most)
      lines.splice(
        most - 1,
        lines.length,
        this.cut(`${lines[most - 1]}${this.glyphs.ellipsis}`, room),
      );
    return lines.map((line) => this.ink(` ${line}`, token));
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
