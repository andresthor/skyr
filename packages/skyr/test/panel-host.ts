/**
 * Stands in for Pi's `custom()`, which needs the interactive mode: it mounts the component the
 * factory returns, and like Pi disposes it once it has called `done`.
 */
import type {
  ExtensionUIContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type Focusable,
  stripTerminalSequences,
} from "@earendil-works/pi-tui";
import { piTheme } from "./ui.js";
import { keybindings } from "./voice.js";

type Box = Component & Focusable & { dispose(): void };

type Factory = (
  tui: unknown,
  theme: Theme,
  keys: ReturnType<typeof keybindings>,
  done: (result: unknown) => void,
) => Box;

export interface Mounted {
  component: Box;
  press(...keys: string[]): void;
  /** The frame at `width` columns, without colour and trailing spaces. */
  lines(width?: number): string[];
  text(width?: number): string;
  /** Settles once a redraw leaves `text` in the frame. */
  shows(text: string): Promise<void>;
}

export function panelHost(o: { rows?: number; theme?: Theme } = {}) {
  let mount: (mounted: Mounted) => void;
  const opened = new Promise<Mounted>((resolve) => {
    mount = resolve;
  });
  const custom = (factory: Factory) =>
    new Promise((resolve) => {
      let box: Box | undefined;
      let closed = false;
      const redrawn = new Set<() => void>();
      const tui = {
        terminal: { rows: o.rows ?? 40 },
        requestRender() {
          for (const check of redrawn) check();
        },
      };
      box = factory(tui, o.theme ?? piTheme(), keybindings(), (result) => {
        if (closed) return;
        closed = true;
        resolve(result);
        box?.dispose();
      });
      box.focused = true;
      const component = box;
      const lines = (width = 60) =>
        component.render(width).map((l) => stripTerminalSequences(l).trimEnd());
      const text = (width?: number) => lines(width).join("\n");
      mount({
        component,
        press: (...keys) => {
          for (const key of keys) component.handleInput?.(key);
        },
        lines,
        text,
        shows: (wanted) =>
          new Promise<void>((done) => {
            const check = () => {
              if (!text().includes(wanted)) return;
              redrawn.delete(check);
              done();
            };
            redrawn.add(check);
            check();
          }),
      });
    });
  return {
    // Pi's `custom` is generic; its types only see the fake through this cast
    ui: { custom } as unknown as Pick<ExtensionUIContext, "custom">,
    opened,
  };
}
