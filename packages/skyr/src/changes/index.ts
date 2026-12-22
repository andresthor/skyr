/**
 * `/changes`: every file that differs from the session's first saved point, who changed it, and
 * its diff. It reads what rewind saves, and works while the agent does.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PiModule } from "../pi.js";
import { changedSince } from "../rewind/plan.js";
import type { Saving } from "../rewind/saving.js";
import { recordsOf } from "../rewind/session.js";
import { canDraw } from "../ui/caps.js";
import { formatClock } from "../ui/format.js";
import { describeCause, oneLine } from "../ui/text.js";
import { openChangesBox } from "./box.js";
import { numbered } from "./patch.js";

/** `22:10`, with the date in front when that was not today. */
function momentOf(ms: number): string {
  const at = new Date(ms);
  const clock = formatClock(at);
  return at.toDateString() === new Date().toDateString()
    ? clock
    : `${at.toLocaleDateString("en-CA")} ${clock}`;
}

export function registerChanges(
  pi: ExtensionAPI,
  piModule: PiModule,
  saving: Saving,
): void {
  pi.registerCommand("changes", {
    description: "Show the files changed this session, with their diffs",
    async handler(_args, ctx) {
      const say = (what: string) =>
        ctx.ui.notify(`changes: ${what}`, "warning");
      if (!canDraw(ctx)) return say("needs the terminal UI");
      await saving.opened();
      const { current } = saving;
      if (!current)
        return say(
          `no files are saved: ${saving.off ?? "still looking at the files for the first time"}`,
        );
      const { store, recorder } = current;
      const records = () => recordsOf(ctx.sessionManager, store.id);
      const first = records().find((record) => record.type === "point");
      if (!first)
        return say("nothing to compare with before your first message");
      const start = first.snapshot;
      const since = momentOf(start.at);
      try {
        const { now, stretches } = await recorder.look();
        // Read only now: work handed over while the look waited its turn is not in `stretches`
        const all = records();
        const work = all
          .slice(all.findIndex((r) => r.type === "point"))
          .flatMap((r) =>
            r.type === "work" || r.type === "restore" ? [r.stretch] : [],
          );
        const changed = await changedSince(
          store,
          start,
          [...work, ...stretches],
          now,
        );
        if (changed.length === 0)
          return ctx.ui.notify(
            `changes: no file is different from ${since}`,
            "info",
          );
        const [sizes = []] = await store.lines([[start, now]]);
        const sizeOf = new Map(sizes.map((size) => [size.path, size]));
        const { off } = saving;
        await openChangesBox(ctx.ui, pi.getThinkingLevel(), {
          since,
          files: changed.map((file) => {
            const size = sizeOf.get(file.path);
            return size
              ? { ...file, added: size.added, removed: size.removed }
              : file;
          }),
          diff: async (path) => numbered(await store.patch(start, now, path)),
          renderDiff: piModule.renderDiff,
          ...(off === undefined
            ? {}
            : {
                notice: `Files stopped being saved: ${off}. What changed since then may be under the wrong heading.`,
              }),
        });
      } catch (error: unknown) {
        say(oneLine(describeCause(error), 200));
      }
    },
  });
}
