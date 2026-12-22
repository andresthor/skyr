/**
 * Saves the repo's files as the session goes, so a rewind can bring them back. Terminal sessions
 * only, inside a git repo.
 */
import { realpath } from "node:fs/promises";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import type { PiModule } from "../pi.js";
import { canDraw } from "../ui/caps.js";
import { describeCause, oneLine } from "../ui/text.js";
import { type Choice, openRewindBox } from "./box.js";
import { planRewind, type RewindPlan, sizesOf } from "./plan.js";
import { createRecorder, type Recorder } from "./recorder.js";
import { restoreFiles } from "./restore.js";
import {
  ENTRY,
  type PromptPoint,
  promptsOf,
  recordOf,
  recordsOf,
  type StoredRecord,
} from "./session.js";
import {
  isKept,
  openSnapshots,
  type SnapshotStore,
  TooBigError,
} from "./snapshots.js";
import { type Offer, offersOf, rewindsIn } from "./taken.js";
import { noteOf, type Outcome, summaryOf } from "./words.js";

const NOTE_TYPE = "skyr-rewind-note";
/** How long a prompt waits for the first look at a big repo; after that, rewind starts late. */
const OPEN_WAIT_MS = 5_000;

/** The store this session's latest record is in, so a resumed session goes on with it. */
function recordedStore(ctx: ExtensionContext): string | undefined {
  const records = ctx.sessionManager.getEntries().map(recordOf);
  return records.filter((record) => record !== undefined).at(-1)?.store;
}

/** Why the box has no undo rows although the session has rewinds of files. */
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
  if (!last) return undefined;
  const kept = (await isKept(agentDir, last.store))
    ? " What they took is still saved."
    : "";
  return `Earlier rewinds can't be undone right now: ${why}.${kept}`;
}

/** What a call may write; undefined for one that writes no files, or not as part of the call. */
function writesOf(
  event: ToolCallEvent,
): "command" | { path: string } | undefined {
  if (event.toolName === "bash") return "command";
  if (event.toolName !== "edit" && event.toolName !== "write") return undefined;
  const { path } = event.input as { path?: unknown };
  return typeof path === "string" ? { path } : undefined;
}

export function registerRewind(pi: ExtensionAPI, piModule: PiModule): void {
  let saving: { store: SnapshotStore; recorder: Recorder } | undefined;
  let opening: Promise<void> | undefined;
  /** Why no files are saved, once that is known. */
  let off: string | undefined;
  /** Aborted when the session ends, so no git outlives it. */
  let ending = new AbortController();

  /** Waits for the first look at the files, but not for long. */
  async function opened(): Promise<void> {
    if (saving || !opening) return;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((done) => {
      timer = setTimeout(done, OPEN_WAIT_MS);
    });
    await Promise.race([opening, late]);
    clearTimeout(timer);
  }

  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    const { signal } = ending;
    const failed = (cause: unknown) => {
      if (signal.aborted) return;
      off = oneLine(describeCause(cause), 200);
      try {
        ctx.ui.notify(
          `skyr: rewind saves no files from here on: ${off}`,
          "warning",
        );
      } catch {
        // The session is gone, and nobody is left to tell
      }
    };
    const record = (store: SnapshotStore) =>
      createRecorder(
        store,
        ctx.cwd,
        (data) =>
          pi.appendEntry<StoredRecord>(ENTRY, {
            v: 1,
            store: store.id,
            ...data,
          }),
        failed,
      );
    const mine = openSnapshots(
      piModule.getAgentDir(),
      ctx.cwd,
      recordedStore(ctx),
      signal,
    ).then(
      (store) => {
        if (signal.aborted) return store?.close();
        if (store) saving = { store, recorder: record(store) };
        else off = "this is not a git repo";
      },
      (error: unknown) => {
        if (error instanceof TooBigError && error.known) off = error.message;
        else failed(error);
      },
    );
    opening = mine;
  });

  pi.on("session_shutdown", async () => {
    const was = { opening, store: saving?.store };
    ending.abort();
    ending = new AbortController();
    saving = undefined;
    opening = undefined;
    off = undefined;
    await was.opening;
    await was.store?.close();
  });

  // Fires before the prompt is stored, for one typed while the agent works too
  pi.on("message_start", async (event) => {
    if (event.message.role !== "user") return;
    await opened();
    await saving?.recorder.point();
  });

  pi.on("tool_call", async (event) => {
    const writes = writesOf(event);
    if (!writes) return;
    await saving?.recorder.begin({
      id: event.toolCallId,
      writes,
      nested: event.parentToolCallId !== undefined,
    });
  });
  pi.on("tool_result", (event) =>
    saving?.recorder.end(event.toolCallId, event.isError ? "failed" : "done"),
  );
  // A blocked call ends without a result
  pi.on("tool_execution_end", (event) =>
    saving?.recorder.end(event.toolCallId, "refused"),
  );
  pi.on("turn_end", () => saving?.recorder.flush());
  pi.on("agent_settled", () => saving?.recorder.flush());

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
    if (!plan || !saving) throw new Error("they are no longer saved");
    const { store, recorder } = saving;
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
      await opened();
      await saving?.recorder.flush();
      const store = saving?.store;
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
        : (off ?? "still looking at the files for the first time");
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
