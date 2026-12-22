/**
 * `/btw`: a side question to the session's model, answered in a box in place of the editor.
 * Neither question nor answer enters the conversation, and the agent's run goes on meanwhile.
 */
import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
  decodePrintableKey,
  Input,
  Markdown,
  matchesKey,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { loadPi, type PiModule } from "../pi.js";
import { sideCall } from "../side-call.js";
import { canDraw, type Glyphs, glyphsOf } from "../ui/caps.js";
import { keyName } from "../ui/hint.js";
import { styled, type Token } from "../ui/palette.js";
import {
  openPanel,
  type Panel,
  type PanelContent,
  type PanelHint,
} from "../ui/panel.js";
import { describeCause, oneLine, sanitize, sanitizeBlock } from "../ui/text.js";
import { type CallOutput, trackCalls } from "./calls.js";
import { type Exchange, sideMessages } from "./context.js";

const ERROR_CHARS = 300;

/** A question the box shows, and what has come of it. */
interface Asked {
  question: string;
  /** Sanitized; grows while the answer streams. */
  answer: string;
  /** `answer` as markdown, built at the first draw after it changes. */
  markdown?: Markdown;
  /** Set once answered in full; what follow-up questions are sent. */
  reply?: Exchange["reply"];
  failure?: string;
}

/** The box's questions, its input line and the one call it has in flight. */
class Btw implements PanelContent {
  private readonly asked: Asked[] = [];
  private readonly glyphs: Glyphs;
  private running: AbortController | undefined;
  private input: Input | undefined;
  /** The question to bring to the top at the next draw. */
  private jump: Asked | undefined;
  private copied = false;
  // Taken at open: a stale `ctx` throws, and a copy can fail after the session has gone
  private readonly ui: ExtensionCommandContext["ui"];

  constructor(
    private readonly pi: ExtensionAPI,
    private readonly ctx: ExtensionCommandContext,
    private readonly piModule: PiModule,
    private readonly calls: ReadonlyMap<string, CallOutput>,
    private readonly panel: Panel,
    question: string,
  ) {
    this.ui = ctx.ui;
    this.glyphs = glyphsOf(panel.paint.mode);
    if (question) this.ask(question);
    else this.openInput();
  }

  body(width: number): string[] {
    const lines: string[] = [];
    const wrap = (text: string, token: Token, bold = false) =>
      wrapTextWithAnsi(text, Math.max(1, width - 1)).map(
        (line) => ` ${this.ink(line, token, bold)}`,
      );
    for (const asked of this.asked) {
      if (lines.length > 0) lines.push("");
      if (asked === this.jump) {
        this.jump = undefined;
        this.panel.scrollTo(lines.length);
      }
      lines.push(...wrap(sanitize(asked.question), "text", true), "");
      if (asked.answer) lines.push(...this.answerLines(asked, width));
      else if (!asked.failure)
        lines.push(...wrap(`answering${this.glyphs.ellipsis}`, "muted"));
      if (asked.failure) lines.push(...wrap(asked.failure, "error"));
    }
    if (this.input) {
      if (lines.length > 0) lines.push("");
      this.input.focused = this.panel.focused;
      const field = this.input.render(Math.max(1, width - 3))[0] ?? "";
      lines.push(` ${this.ink(this.glyphs.now, "accent")} ${field}`);
    }
    lines.push("");
    return lines;
  }

  hints(): PanelHint[] {
    if (this.input)
      return [
        {
          text: `${keyName(this.panel.keys, "tui.input.submit")} ask`,
          rank: 3,
        },
      ];
    const hints: PanelHint[] = [];
    if (!this.running)
      hints.push({
        text: this.asked.length > 0 ? "f follow up" : "f ask",
        rank: 3,
      });
    if (this.latest())
      hints.push({ text: this.copied ? "copied" : "c copy", rank: 2 });
    return hints;
  }

  escape(): string | undefined {
    return this.input ? "back" : undefined;
  }

  key(data: string): boolean {
    const { keys } = this.panel;
    if (this.input) {
      const scrolls = (
        [
          "tui.select.up",
          "tui.select.down",
          "tui.select.pageUp",
          "tui.select.pageDown",
        ] as const
      ).some((id) => keys.matches(data, id));
      // A scroll key rebound to a character is typing here
      const typed = /^\P{Cc}/u.test(decodePrintableKey(data) ?? data);
      if (scrolls && !typed) return false;
      // Its own bindings submit and leave, through `onSubmit` and `onEscape`
      this.input.handleInput(data);
      return true;
    }
    if (matchesKey(data, "f") && !this.running) {
      this.openInput();
      return true;
    }
    if (matchesKey(data, "c") && this.latest()) {
      void this.copy();
      return true;
    }
    return false;
  }

  invalidate(): void {
    for (const asked of this.asked) asked.markdown = undefined;
  }

  closed(): void {
    this.running?.abort();
  }

  private ink(text: string, token: Token, bold = false): string {
    const { paint } = this.panel;
    return styled(paint, text, { fg: paint.theme.colors[token], bold });
  }

  private answerLines(asked: Asked, width: number): string[] {
    if (this.panel.paint.mode !== "color")
      return wrapTextWithAnsi(
        asked.answer.replaceAll("\t", "   "),
        Math.max(1, width - 1),
      ).map((line) => ` ${line}`);
    asked.markdown ??= new Markdown(
      asked.answer,
      1,
      0,
      this.piModule.getMarkdownTheme(),
    );
    return [...asked.markdown.render(width)];
  }

  private latest(): Asked | undefined {
    return [...this.asked].reverse().find((a) => a.reply);
  }

  private openInput(): void {
    const { paint } = this.panel;
    const input = new Input({
      prompt: "",
      placeholder: "ask a side question",
      placeholderStyle: (t) => styled(paint, t, { fg: paint.theme.colors.dim }),
    });
    input.onSubmit = (value) => {
      const question = value.trim();
      if (question) this.ask(question);
    };
    input.onEscape = () => {
      this.input = undefined;
    };
    this.input = input;
    // The input is the body's end; the panel clamps this to the last screenful
    this.panel.scrollTo(Number.MAX_SAFE_INTEGER);
  }

  private ask(question: string): void {
    const earlier = this.asked.flatMap(({ question, reply }) =>
      reply ? [{ question, reply }] : [],
    );
    const asked: Asked = { question, answer: "" };
    this.asked.push(asked);
    this.jump = asked;
    this.input = undefined;
    this.copied = false;
    this.running = new AbortController();
    void this.answer(asked, earlier, this.running.signal);
  }

  /** Never rejects: a failure becomes the question's text. */
  private async answer(
    asked: Asked,
    earlier: Exchange[],
    signal: AbortSignal,
  ): Promise<void> {
    const show = (text: string) => {
      asked.answer = sanitizeBlock(text);
      asked.markdown = undefined;
      this.panel.redraw();
    };
    try {
      const { reply, text } = await sideCall(this.pi, this.ctx, {
        kind: "btw",
        messages: sideMessages(
          this.ctx,
          this.piModule,
          this.pi.getSettings().images?.blockImages === true,
          this.calls,
          earlier,
          asked.question,
        ),
        // The chat's level: another would change the cached prefix
        thinking: this.pi.getThinkingLevel(),
        signal,
        onText: show,
      });
      asked.reply = reply;
      show(text);
    } catch (error: unknown) {
      asked.failure = oneLine(describeCause(error), ERROR_CHARS);
    } finally {
      this.running = undefined;
      this.panel.redraw();
    }
  }

  private async copy(): Promise<void> {
    const latest = this.latest();
    if (!latest) return;
    try {
      await this.piModule.copyToClipboard(latest.answer);
      this.copied = true;
      this.panel.redraw();
    } catch (error: unknown) {
      this.ui.notify(
        `btw: could not copy: ${oneLine(describeCause(error), ERROR_CHARS)}`,
        "warning",
      );
    }
  }
}

export function registerBtw(pi: ExtensionAPI): void {
  const calls = trackCalls(pi);
  pi.registerCommand("btw", {
    description: "Ask a side question that stays out of the conversation",
    async handler(args, ctx) {
      if (!canDraw(ctx)) {
        ctx.ui.notify(
          "btw: needs the terminal UI; ask in the chat instead",
          "warning",
        );
        return;
      }
      if (!ctx.model) {
        ctx.ui.notify(
          "btw: no model selected; pick one with /model",
          "warning",
        );
        return;
      }
      const piModule = await loadPi();
      await openPanel(
        ctx.ui,
        { title: "btw", rule: pi.getThinkingLevel() },
        (panel) => new Btw(pi, ctx, piModule, calls, panel, args.trim()),
      );
    },
  });
}
