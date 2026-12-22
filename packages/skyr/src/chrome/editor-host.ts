/**
 * Installs skyr's input editor once per terminal session and answers whether Pi still has it.
 * The class is built per mount, innermost first: Pi's `CustomEditor`, the bar's keys, a feature's
 * extension, the working line; a feature never installs an editor of its own, so Pi swaps editors
 * (and discards what a swap discards) once.
 */
import type {
  CustomEditor,
  ExtensionContext,
  ExtensionUIContext,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { loadPi } from "../pi.js";
import { olderPrompts, textOfContent } from "../prompt-history.js";
import { type Tier, tierOf } from "../ui/caps.js";
import type { Paint } from "../ui/palette.js";
import type { BarKeys } from "./bar.js";
import { withBarKeys } from "./bar-keys.js";
import { withWorkingLine } from "./editor.js";
import type { Working } from "./working.js";

type PiEditorClass = typeof CustomEditor;

export interface EditorHost {
  /** Registers how a feature extends the editor class; called once at registration. The class it returns sits over the bar's keys and under the working line. */
  extend(extension: (Base: PiEditorClass, paint: Paint) => PiEditorClass): void;
  /** Installs the editor for a terminal session, once; leaves the slot alone when another extension holds it. */
  mount(
    ctx: Pick<ExtensionContext, "ui" | "sessionManager" | "isIdle">,
    reason: SessionStartEvent["reason"],
  ): Promise<void>;
  /** Whether Pi still has the host's own factory installed. */
  owns(ui: { getEditorComponent(): unknown }): boolean;
  /** Whether skyr's installed editor lacks focus, as under a dialog. False when it is not Pi's. */
  covered(ui: { getEditorComponent(): unknown }): boolean;
  /** A session ended: a mount still waiting for Pi's module installs nothing. */
  stop(): void;
}

/** The session's user prompts, oldest first, as Pi reads them back into an editor's history. */
function promptsOf(
  sessionManager: Pick<
    ExtensionContext["sessionManager"],
    "buildContextEntries"
  >,
): string[] {
  const prompts: string[] = [];
  for (const entry of sessionManager.buildContextEntries()) {
    if (entry.type !== "message" || entry.message.role !== "user") continue;
    const text = textOfContent(entry.message.content);
    if (text !== undefined) prompts.push(text);
  }
  return prompts;
}

export function createEditorHost(deps: {
  working: Working;
  bar: BarKeys;
  /** The exact frames the chrome last gave Pi's loader, which is how the working line knows its indicator. */
  ownFrames: () => readonly string[];
  /** Whether a draft is parked, for the mark on the editor's rule. */
  parked: () => boolean;
  /** Test seam; the terminal's own tier when not given. */
  mode?: Tier;
}): EditorHost {
  const mode = deps.mode ?? tierOf(process.env);
  let extension: Parameters<EditorHost["extend"]>[0] | undefined;
  let factory: Parameters<ExtensionUIContext["setEditorComponent"]>[0];
  let built: CustomEditor | undefined;
  // Bumped by every mount and by stop(), so a mount that lost the race to either installs nothing
  let generation = 0;
  const owns: EditorHost["owns"] = (ui) =>
    factory !== undefined && ui.getEditorComponent() === factory;
  return {
    extend(next) {
      extension = next;
    },
    async mount(ctx, reason) {
      const mine = ++generation;
      const installed = ctx.ui.getEditorComponent();
      // A foreign editor wins; Pi's own loader then shows
      if (installed && installed !== factory) return;
      // At startup Pi fills the editor after the bind; otherwise it filled the editor this one replaces
      let unfilled = reason === "startup";
      const [{ CustomEditor }, older] = await Promise.all([
        loadPi(),
        olderPrompts(ctx.sessionManager),
      ]);
      if (mine !== generation) return;
      // Pi's theme handle is one live proxy, so /theme reaches the editor
      const paint: Paint = { theme: ctx.ui.theme, mode };
      const notify: ExtensionUIContext["notify"] = (message, type) =>
        ctx.ui.notify(message, type);
      const Base = withBarKeys(CustomEditor, {
        bar: deps.bar,
        notify,
        // This mount's own ctx, which goes stale when its session ends; a stale one reads as busy, so Esc stays Pi's
        idle: () => {
          try {
            return ctx.isIdle();
          } catch {
            return false;
          }
        },
      });
      const Editor = withWorkingLine(
        extension ? extension(Base, paint) : Base,
        {
          paint,
          working: deps.working,
          ownFrames: deps.ownFrames,
          parked: deps.parked,
          notify,
        },
      );
      factory = (tui, theme, keys) => {
        // Pi does not copy this constructor-only flag; without it Pi draws its loader in a row of its own
        const editor = new Editor(tui, theme, keys, {
          embedWorkingStatus: true,
        });
        // Read per build: Pi builds again after prompts the first build never saw
        const current = promptsOf(ctx.sessionManager);
        const own = new Set(current.map((prompt) => prompt.trim()));
        // Earlier sessions first, so ↑ reaches this session's prompts before theirs
        for (const prompt of older)
          if (!own.has(prompt)) editor.addToHistory(prompt);
        if (!unfilled)
          for (const prompt of current) editor.addToHistory(prompt);
        unfilled = false;
        built = editor;
        return editor;
      };
      ctx.ui.setEditorComponent(factory);
    },
    owns,
    // An editor another extension replaced never has focus again
    covered: (ui) => owns(ui) && built !== undefined && !built.focused,
    stop() {
      generation += 1;
    },
  };
}
