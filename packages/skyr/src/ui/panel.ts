/**
 * A box in place of the input editor: a titled rule, a body that scrolls, and a rule with the
 * keys. It owns the keyboard until closed; what it shows and what else its keys do is the
 * content's.
 */
import type {
  ExtensionContext,
  KeybindingsManager,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type Focusable,
  visibleWidth,
} from "@earendil-works/pi-tui";
import { glyphsOf, tierOf } from "./caps.js";
import { fitToWidth } from "./fit.js";
import { guard } from "./guard.js";
import { keyName } from "./hint.js";
import { type Paint, styled } from "./palette.js";
import { sanitize } from "./text.js";

/** One key hint; `rank` is how long it survives a narrow pane, the highest last. */
export interface PanelHint {
  text: string;
  rank: number;
}

export interface PanelContent {
  /** The body, styled, each line at most `width` columns. `rows` is how many fit: a longer body scrolls. */
  body(width: number, rows: number): string[];
  /** The keys that work now besides scroll and close, in display order. */
  hints(): PanelHint[];
  /** True when it used the key; asked before the panel's own scroll and close keys. */
  key(data: string): boolean;
  /** What the cancel key does now, for its hint, when the content takes it; "close" when absent or undefined. */
  escape?(): string | undefined;
  /** The theme changed: drop anything drawn with its colours. */
  invalidate(): void;
  /** The panel is gone, however it went (closed, reload, session switch). Called once. */
  closed(): void;
}

export interface Panel {
  readonly paint: Paint;
  readonly keys: Pick<KeybindingsManager, "matches" | "getKeys">;
  /** The panel has the keyboard, so an input in the body draws its cursor. */
  readonly focused: boolean;
  redraw(): void;
  /** Closes the box, as the cancel key does; does nothing once it is closed. */
  close(): void;
  /** Puts body row `row` at the top, as far as the body's length allows at each draw; `body` may call it. */
  scrollTo(row: number): void;
  /** A `follow` box is at its end, so it moves with the body; false once scrolled up. */
  readonly following: boolean;
}

interface Frame {
  /** A function is given the columns a title has, to choose what of it to drop. */
  title: string | ((room: number) => string);
  rule: Parameters<Theme["getThinkingBorderColor"]>[0];
  /** Opens at the body's end and stays there as it grows, until scrolled up. */
  follow?: boolean;
}

const MIN_ROWS = 3;
// A scroll hint goes before any of the content's
const SCROLL_RANK = 0;
const CLOSE_RANK = Number.POSITIVE_INFINITY;

let opened = 0;

/**
 * Whether a panel is open. The user opens one beside the agent's work, so unlike Pi's other
 * prompts it is no wait of the agent's on them; Pi's `ui_prompt_start` does not say which it is.
 * A question the agent asks while one is open is missed: Pi reports nested prompts as one.
 */
export const panelOpen = () => opened > 0;

/**
 * Opens a box in the editor slot; settles when it closes, rejects with what a draw or a key
 * threw. `rule` is the thinking level whose colour the rule rows take. A reload or
 * session switch closes it too.
 */
export async function openPanel(
  ui: Pick<ExtensionContext["ui"], "custom">,
  frame: Frame,
  build: (panel: Panel) => PanelContent,
): Promise<void> {
  opened += 1;
  try {
    await show(ui, frame, build);
  } finally {
    opened -= 1;
  }
}

async function show(
  ui: Pick<ExtensionContext["ui"], "custom">,
  frame: Frame,
  build: (panel: Panel) => PanelContent,
): Promise<void> {
  let failure: { cause: unknown } | undefined;
  let release!: () => void;
  const disposed = new Promise<void>((resolve) => {
    release = resolve;
  });
  const shown = ui.custom<void>((tui, theme, keys, done) => {
    const paint: Paint = { theme, mode: tierOf(process.env) };
    const glyphs = glyphsOf(paint.mode);
    const titleAt = (width: number) =>
      sanitize(
        typeof frame.title === "string" ? frame.title : frame.title(width - 4),
      );
    let stuck = frame.follow === true;
    let wanted = 0;
    let top = 0;
    let length = 0;
    let rows = MIN_ROWS;
    let finished = false;
    let gone = false;

    const finish = () => {
      if (finished) return;
      finished = true;
      done();
    };
    const fail = (cause: unknown) => {
      failure ??= { cause };
      finish();
    };

    const ink = (text: string, token: "text" | "muted", bold = false) =>
      styled(paint, text, { fg: paint.theme.colors[token], bold });
    const bareRule = (cols: number) => {
      const line = glyphs.rule.repeat(Math.max(0, cols));
      return paint.mode === "color"
        ? theme.getThinkingBorderColor(frame.rule)(line)
        : line;
    };
    /** A rule row with `label` near its left end; undefined when the label does not fit. */
    const framed = (width: number, label: string) => {
      const used = 4 + visibleWidth(label);
      return used <= width
        ? `${bareRule(2)} ${label} ${bareRule(width - used)}`
        : undefined;
    };

    const bottomRule = (width: number) => {
      const hints: PanelHint[] = [];
      if (length > rows)
        hints.push({
          text: `${keyName(keys, "tui.select.up")}/${keyName(keys, "tui.select.down")} scroll ${top + 1}-${top + rows}/${length}`,
          rank: SCROLL_RANK,
        });
      hints.push(...content.hints(), {
        text: `${keyName(keys, "tui.select.cancel")} ${content.escape?.() ?? "close"}`,
        rank: CLOSE_RANK,
      });
      // The lowest rank goes first, the rightmost of equals
      for (;;) {
        const text = hints.map((h) => h.text).join(glyphs.sep);
        const row = framed(width, ink(text, "muted"));
        if (row !== undefined || hints.length <= 1)
          return row ?? bareRule(width);
        const ranks = hints.map((h) => h.rank);
        hints.splice(ranks.lastIndexOf(Math.min(...ranks)), 1);
      }
    };

    const draw = guard(
      (width) => {
        rows = Math.max(MIN_ROWS, Math.floor(tui.terminal.rows / 2));
        const body = content.body(width, rows);
        length = body.length;
        const end = Math.max(0, length - rows);
        // A body that now fits above the wanted row is at its end again
        stuck ||= frame.follow === true && wanted >= end;
        if (stuck) wanted = end;
        top = Math.min(wanted, end);
        return [
          framed(width, ink(titleAt(width), "text", true)) ?? bareRule(width),
          ...body.slice(top, top + rows),
          bottomRule(width),
        ].map((line) => fitToWidth(line, width, glyphs.ellipsis));
      },
      // Deferred: Pi swaps the editor back on done, which must not happen mid-render
      (cause) => queueMicrotask(() => fail(cause)),
    );

    const scroll = (by: number) => {
      wanted = Math.max(0, Math.min(top + by, length - rows));
      top = wanted;
      stuck = frame.follow === true && wanted >= length - rows;
    };

    const component: Component & Focusable & { dispose(): void } = {
      focused: false,
      render: draw,
      invalidate: () => content.invalidate(),
      handleInput(data) {
        if (finished) return;
        try {
          if (content.key(data)) tui.requestRender();
          else if (keys.matches(data, "tui.select.cancel")) finish();
          else if (keys.matches(data, "tui.select.up")) scroll(-1);
          else if (keys.matches(data, "tui.select.down")) scroll(1);
          else if (keys.matches(data, "tui.select.pageUp")) scroll(-rows);
          else if (keys.matches(data, "tui.select.pageDown")) scroll(rows);
        } catch (cause: unknown) {
          fail(cause);
        }
      },
      // Pi calls this after `done` and, without `done`, on reload and session switch
      dispose() {
        if (gone) return;
        gone = true;
        finished = true;
        release();
        content.closed();
      },
    };

    const content = build({
      paint,
      keys,
      get focused() {
        return component.focused;
      },
      redraw: () => tui.requestRender(),
      close: finish,
      scrollTo: (row) => {
        wanted = Math.max(0, row);
      },
      get following() {
        return stuck;
      },
    });
    return component;
  });
  // Pi's own promise stays pending when a reload disposes the box, and Pi takes no further
  // prompt while a command that awaits it runs
  await Promise.race([shown, disposed]);
  if (failure) throw failure.cause;
}
