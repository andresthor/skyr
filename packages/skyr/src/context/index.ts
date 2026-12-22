/**
 * `/context`: what fills the context window, in a box in place of the editor. It reads the
 * session as it is when asked and calls no model.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadPi } from "../pi.js";
import { canDraw } from "../ui/caps.js";
import { openPanel } from "../ui/panel.js";
import { measure } from "./measure.js";
import { contextLines } from "./view.js";

export function registerContext(pi: ExtensionAPI): void {
  pi.registerCommand("context", {
    description: "Show what fills the context window",
    async handler(_args, ctx) {
      if (!canDraw(ctx)) {
        ctx.ui.notify(
          "context: needs the terminal UI; run it in interactive pi",
          "warning",
        );
        return;
      }
      const usage = ctx.getContextUsage();
      if (!usage) {
        ctx.ui.notify(
          "context: no model with a known context window; pick one with /model",
          "warning",
        );
        return;
      }
      const { estimateTokens } = await loadPi();
      const active = new Set(pi.getActiveTools());
      const measured = measure({
        messages: ctx.sessionManager.buildSessionProjection().messages,
        unsent: {
          prompt: ctx.getSystemPrompt(),
          tools: pi
            .getAllTools()
            .filter((tool) => active.has(tool.name))
            .map(({ name, description, parameters }) => ({
              name,
              description,
              parameters,
            })),
        },
        cwd: ctx.cwd,
        estimateTokens,
      });
      await openPanel(
        ctx.ui,
        { title: "context", rule: pi.getThinkingLevel() },
        (panel) => ({
          body: (width) => contextLines(measured, usage, panel.paint, width),
          hints: () => [],
          key: () => false,
          invalidate: () => {},
          closed: () => {},
        }),
      );
    },
  });
}
