/** The `/rewind` command: shows the box over the saved files and does what was chosen. */
import { realpath } from "node:fs/promises";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { PiModule } from "../pi.js";
import { canDraw } from "../ui/caps.js";
import { describeCause, oneLine } from "../ui/text.js";
import { type Choice, openRewindBox } from "./box.js";
import { planRewind, type RewindPlan, sizesOf } from "./plan.js";
import { restoreFiles } from "./restore.js";
import type { Saving } from "./saving.js";
import { type PromptPoint, promptsOf, recordOf, recordsOf } from "./session.js";
import { isKept, type SnapshotStore } from "./snapshots.js";
import { type Offer, offersOf, rewindsIn } from "./taken.js";
import { noteOf, type Outcome, summaryOf } from "./words.js";

const NOTE_TYPE = "skyr-rewind-note";

/** Why the box has no undo rows although a rewind of this session took files. */
async function noUndo(
  agentDir: string,
  ctx: ExtensionContext,
  why: string,
): Promise<string | undefined> {
  const last = ctx.sessionManager
    .getEntries()
    .map(recordOf)
    .filter((record) => record?.type === "undo")
    .at(-1);
  if (!last || !(await isKept(agentDir, last.store))) return undefined;
  const rewinds = rewindsIn(recordsOf(ctx.sessionManager, last.store));
  if (rewinds.every(({ files }) => files.length === 0)) return undefined;
  return `Earlier rewinds can't be undone right now: ${why}. What they took is still saved.`;
}

export function registerRewind(
  pi: ExtensionAPI,
  piModule: PiModule,
  saving: Saving,
): void {
  /** `found`, once the store still holds all it needs. */
  async function checked(
    store: SnapshotStore,
    found: RewindPlan,
  ): Promise<RewindPlan> {
    const lost = await store.missing(
      found.back.flatMap(({ before }) => (before ? [before.oid] : [])),
    );
    if (lost.length > 0) throw new Error("their saved content is gone");
    return found;
  }

  async function plan(store: SnapshotStore, { files }: PromptPoint) {
    if (!files) throw new Error("they were not saved for this prompt");
    const now = await store.take();
    return checked(
      store,
      await planRewind(store, files.snapshot, files.since, now),
    );
  }

  /** Takes the planned files back; what could not go joins those the plan keeps. */
  async function restore(plan: RewindPlan | undefined, cwd: string) {
    const { current } = saving;
    if (!plan || !current) throw new Error("they are no longer saved");
    const { store, recorder } = current;
    if (plan.back.length === 0) return { restored: [], kept: plan.kept };
    const done = await recorder.during(plan.back, () =>
      restoreFiles(store, plan.back, cwd),
    );
    return { restored: done.restored, kept: [...plan.kept, ...done.kept] };
  }

  async function goBack(
    ctx: ExtensionCommandContext,
    { prompt, offer, scope, plan }: Choice,
  ): Promise<void> {
    // A background answer can have started a run while the box was open. One that starts from
    // here on waits: its first writing call queues behind the restore
    if (!ctx.isIdle())
      throw new Error("the agent started working meanwhile; nothing changed");
    const cwd = await realpath(ctx.cwd);
    // The chat first: another extension may refuse it, and then nothing has changed
    if (prompt && scope !== "files") {
      const { cancelled } = await ctx.navigateTree(prompt.id);
      if (cancelled) {
        ctx.ui.notify(
          "rewind: another extension refused; nothing changed",
          "warning",
        );
        return;
      }
    }
    let outcome: Outcome = {
      scope: "chat",
      changed: plan?.back.map(({ path }) => path),
      kept: plan?.kept ?? [],
    };
    let failure = "";
    if (!prompt) {
      const done = await restore(plan, cwd);
      outcome = { scope: offer?.whole ? "undo" : "earlier", ...done };
    } else if (scope !== "chat")
      try {
        const done = await restore(plan, cwd);
        outcome = { scope, prompt: prompt.text, ...done };
      } catch (error: unknown) {
        if (scope === "files") throw error;
        failure = `, because the files could not be taken back: ${oneLine(describeCause(error), 200)}`;
      }
    const note = noteOf(outcome);
    if (note)
      pi.sendMessage(
        { customType: NOTE_TYPE, content: note, display: false },
        { triggerTurn: false },
      );
    ctx.ui.notify(
      summaryOf(outcome) + failure,
      failure || (outcome.scope !== "chat" && outcome.kept.length > 0)
        ? "warning"
        : "info",
    );
  }

  pi.registerCommand("rewind", {
    description: "Go back to an earlier prompt: the files, the chat or both",
    async handler(_args, ctx) {
      const refuse = (why: string) =>
        ctx.ui.notify(`rewind: ${why}`, "warning");
      if (!canDraw(ctx)) return refuse("needs the terminal UI");
      if (!ctx.isIdle())
        return refuse("the agent is working; stop it or let it finish first");
      await saving.opened();
      await saving.current?.recorder.flush();
      const store = saving.current?.store;
      const prompts = promptsOf(ctx.sessionManager, store?.id);
      let offers: Offer[] = [];
      let failure: string | undefined;
      try {
        const rewinds = store
          ? rewindsIn(recordsOf(ctx.sessionManager, store.id))
          : [];
        if (store && rewinds.length > 0)
          offers = await offersOf(store, rewinds, await store.take());
      } catch (error: unknown) {
        failure = oneLine(describeCause(error), 200);
      }
      const noFiles = store
        ? failure
        : (saving.off ?? "still looking at the files for the first time");
      const notice =
        noFiles === undefined
          ? undefined
          : await noUndo(piModule.getAgentDir(), ctx, noFiles);
      if (prompts.length === 0 && offers.length === 0)
        return refuse(notice ?? failure ?? "no prompt to go back to yet");
      const choice = await openRewindBox(ctx.ui, pi.getThinkingLevel(), {
        prompts,
        offers,
        ...(noFiles === undefined ? {} : { noFiles }),
        ...(notice === undefined ? {} : { notice }),
        async sizes() {
          if (!store) return [];
          const sizes = await sizesOf(
            store,
            prompts.map(({ files }) => files?.own ?? []),
          );
          return sizes.map((size, i) => (prompts[i]?.files ? size : undefined));
        },
        plan: (prompt) =>
          store ? plan(store, prompt) : Promise.reject(new Error("not saved")),
      });
      if (!choice) return;
      try {
        await goBack(ctx, choice);
      } catch (error: unknown) {
        refuse(oneLine(describeCause(error), 200));
      }
    },
  });
}
