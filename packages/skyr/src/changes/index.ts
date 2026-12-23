/**
 * `/changes`: every file that differs from the session's first saved point, who changed it, and
 * its diff. It reads what rewind saves, and works while the agent does.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PiModule } from "../pi.js";
import { changedSince } from "../rewind/plan.js";
import type { Saving } from "../rewind/saving.js";
import { recordOf, recordsOf } from "../rewind/session.js";
import { canDraw } from "../ui/caps.js";
import { formatClock } from "../ui/format.js";
import { type Changes, openChangesBox } from "./box.js";
import { numbered } from "./patch.js";

/** Why there is nothing to compare with; `off` is why no files are saved, or no more of them. */
const whyNone = (off: string | undefined) =>
  off === undefined
    ? "nothing to compare with yet; it starts at your next message"
    : `no files are saved: ${off}`;

/** `22:10`, with the date in front when that was not today. */
function momentOf(ms: number): string {
  const at = new Date(ms);
  const clock = formatClock(at);
  return at.toDateString() === new Date().toDateString()
    ? clock
    : `${at.toLocaleDateString("en-CA")} ${clock}`;
}

/** Everything that differs from the session's first point; throws, saying why, when it can't tell. */
async function changesOf(
  saving: Saving,
  session: Parameters<typeof recordsOf>[0],
): Promise<Changes> {
  await saving.opened();
  const { current } = saving;
  if (!current)
    throw new Error(
      whyNone(saving.off ?? "still looking at the files for the first time"),
    );
  const { store, recorder } = current;
  const { now, stretches } = await recorder.look();
  // Read right after: work handed over while the look waited its turn is not in `stretches`
  const records = recordsOf(session, store.id);
  const first = records.findIndex(({ type }) => type === "point");
  const point = records[first];
  if (point?.type !== "point") throw new Error(whyNone(saving.off));
  const start = point.snapshot;
  const work = records
    .slice(first)
    .flatMap((r) =>
      r.type === "work" || r.type === "restore" ? [r.stretch] : [],
    );
  const [files, [sizes = []]] = await Promise.all([
    changedSince(store, start, [...work, ...stretches], now),
    store.lines([[start, now]]),
  ]);
  const sizeOf = new Map(
    sizes.map(({ path, added, removed }) => [path, { added, removed }]),
  );
  const { off } = saving;
  return {
    since: momentOf(start.at),
    files: files.map((file) => ({ ...file, ...sizeOf.get(file.path) })),
    diff: async (path) => numbered(await store.patch(start, now, path)),
    ...(off === undefined
      ? {}
      : {
          notice: `Files stopped being saved: ${off}. What changed since then may be under the wrong heading.`,
        }),
  };
}

export function registerChanges(
  pi: ExtensionAPI,
  piModule: PiModule,
  saving: Saving,
): void {
  pi.registerCommand("changes", {
    description: "Show the files changed this session, with their diffs",
    async handler(_args, ctx) {
      const refuse = (why: string) =>
        ctx.ui.notify(`changes: ${why}`, "warning");
      if (!canDraw(ctx)) return refuse("needs the terminal UI");
      const { current, off } = saving;
      const session = ctx.sessionManager;
      const isNone = current
        ? !session.getEntries().some((e) => recordOf(e)?.type === "point")
        : off !== undefined;
      if (isNone) return refuse(whyNone(off));
      await openChangesBox(ctx.ui, pi.getThinkingLevel(), {
        load: () => changesOf(saving, session),
        renderDiff: piModule.renderDiff,
      });
    },
  });
}
