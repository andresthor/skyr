/** Saves the repo's files as the session goes. Terminal sessions only, inside a git repo. */
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import type { PiModule } from "../pi.js";
import { describeCause, oneLine } from "../ui/text.js";
import { createRecorder, type Recorder } from "./recorder.js";
import { ENTRY, recordOf, type StoredRecord } from "./session.js";
import { openSnapshots, type SnapshotStore, TooBigError } from "./snapshots.js";

/** How long a prompt waits for the first look at a big repo; after that, rewind starts late. */
const OPEN_WAIT_MS = 5_000;

/** The store this session's latest record is in, so a resumed session goes on with it. */
function recordedStore(ctx: ExtensionContext): string | undefined {
  const records = ctx.sessionManager.getEntries().map(recordOf);
  return records.filter((record) => record !== undefined).at(-1)?.store;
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

export interface Saving {
  /** Waits for the first look at the files, but not for long. */
  opened(): Promise<void>;
  /** Undefined until the first look is done, and where no files are saved. */
  readonly current: { store: SnapshotStore; recorder: Recorder } | undefined;
  /** Why no files are saved, or no more of them, once that is known. */
  readonly off: string | undefined;
}

export function registerSaving(pi: ExtensionAPI, piModule: PiModule): Saving {
  let saving: { store: SnapshotStore; recorder: Recorder } | undefined;
  let opening: Promise<void> | undefined;
  let off: string | undefined;
  /** Aborted when the session ends, so no git outlives it. */
  let ending = new AbortController();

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

  return {
    opened,
    get current() {
      return saving;
    },
    get off() {
      return off;
    },
  };
}
