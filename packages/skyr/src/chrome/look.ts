/**
 * The box an opened bar row shows: its name and state over lines that follow their end. Scrolled
 * up, the lines hold as they were, so output arriving meanwhile cannot move them under the reader.
 */
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { glyphsOf, tierOf } from "../ui/caps.js";
import { everySecond } from "../ui/clock.js";
import { fitToWidth } from "../ui/fit.js";
import { openPanel } from "../ui/panel.js";
import type { Look } from "./bar.js";

/** `name · state`, the name cut first: how it ended matters more than the end of its name. */
function titleOf(look: Look, room: number): string {
  const { sep, ellipsis } = glyphsOf(tierOf(process.env));
  const state = `${sep}${look.state()}`;
  const name = fitToWidth(look.name, room - visibleWidth(state), ellipsis);
  return name ? `${name}${state}` : fitToWidth(look.state(), room, ellipsis);
}

/**
 * Settles when the box closes, on Esc or Enter; rejects with what a draw or a key threw.
 * `failed` gets a throw from the once-a-second redraw, which then stops.
 */
export function openLook(
  ui: Pick<ExtensionContext["ui"], "custom">,
  look: Look,
  rule: Parameters<Theme["getThinkingBorderColor"]>[0],
  failed: (cause: unknown) => void,
): Promise<void> {
  return openPanel(
    ui,
    { title: (room) => titleOf(look, room), rule, follow: true },
    (panel) => {
      let shown: { width: number; lines: string[] } | undefined;
      // Pi draws far more often than a row changes: the lines are asked for once a second
      let due = true;
      let stop = () => {};
      if (look.running())
        stop = everySecond(() => {
          due = true;
          panel.redraw();
          if (!look.running()) stop();
        }, failed);
      return {
        body(width) {
          if ((due && panel.following) || shown?.width !== width) {
            shown = { width, lines: look.lines(width, panel.paint) };
            due = false;
          }
          return shown.lines;
        },
        hints: () => [],
        key(data) {
          const { keys } = panel;
          if (
            !keys.matches(data, "tui.select.confirm") &&
            !keys.matches(data, "tui.input.submit")
          )
            return false;
          panel.close();
          return true;
        },
        invalidate() {
          shown = undefined;
        },
        closed: () => stop(),
      };
    },
  );
}
