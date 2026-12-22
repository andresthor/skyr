/**
 * Records what the agent does to the files: a snapshot before each prompt, and one on either side
 * of every call that writes. What is not recorded counts as the user's, so when in doubt this
 * records nothing.
 */
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Stretch } from "./plan.js";
import type { Snapshot, SnapshotStore } from "./snapshots.js";

export type RewindRecord =
  | { type: "point"; snapshot: Snapshot }
  /** `restore` is a rewind's own writing: as much the agent's as its work, but not a prompt's. */
  | { type: "work" | "restore"; stretch: Stretch };

interface WritingCall {
  id: string;
  /** What the call may change: anything, or the path its tool was given. */
  writes: "command" | { path: string };
  /** Another tool made this call, so its siblings may be running already. */
  nested: boolean;
}

/** `refused` is a call that never ran, whether a person, an extension or an Esc stopped it. */
type Ending = "done" | "failed" | "refused";

export interface Recorder {
  /** Call before the user's prompt is stored: saves the files as that prompt finds them. */
  point(): Promise<void>;
  /** Call right before a writing tool runs, and wait for it. */
  begin(call: WritingCall): Promise<void>;
  /** Call once a tool has ended, however it did. Unknown ids, and a second call, are ignored. */
  end(id: string, how: Ending): Promise<void>;
  /** Hands over the work recorded so far; between turns, so no entry lands among tool results. */
  flush(): Promise<void>;
  /**
   * Runs `restore` and records it, so a later rewind knows these changes were not the user's.
   * Throws what `restore` throws, and runs it even when nothing can be recorded any more.
   */
  during<T extends { restored: string[] }>(
    restore: () => Promise<T>,
  ): Promise<T>;
}

/** `path`, as a tool was given it, relative to `root` with links resolved; undefined outside it. */
async function inRoot(
  path: string,
  cwd: string,
  root: string,
): Promise<string | undefined> {
  const plain = path.replace(/^@/, "").replace(/^~(?=\/|$)/, homedir());
  const real = await realpath(resolve(cwd, plain)).catch(() => undefined);
  if (real === undefined) return undefined;
  const inside = relative(root, real);
  if (inside.startsWith(`..${sep}`) || isAbsolute(inside)) return undefined;
  return inside.split(sep).join("/");
}

/**
 * No method throws: the first failure goes to `failed`, and nothing is recorded after it. Calls
 * are handled in the order they come in.
 */
export function createRecorder(
  store: SnapshotStore,
  cwd: string,
  save: (record: RewindRecord) => void,
  failed: (cause: unknown) => void,
): Recorder {
  const open = new Map<string, WritingCall>();
  /** The latest snapshot, and what the agent has finished doing since. */
  let last: Snapshot | undefined;
  let wrote: string[] = [];
  /** Paths of edits that failed, perhaps only after writing. */
  let unclear: string[] = [];
  let commandRan = false;
  let pending: Stretch[] = [];
  let dead = false;

  let queue: Promise<void> = Promise.resolve();
  const inTurn = (step: () => Promise<void>) => {
    queue = queue.then(async () => {
      if (dead) return;
      try {
        await step();
      } catch (error: unknown) {
        dead = true;
        failed(error);
      }
    });
    return queue;
  };

  const editsOpen = () =>
    [...open.values()].some(({ writes }) => writes !== "command");

  /** `running`: whether the open calls may be at work, and not still waiting to start. */
  async function mark(running: boolean): Promise<void> {
    const from = last;
    const command =
      commandRan ||
      (running && [...open.values()].some((c) => c.writes === "command"));
    const by = command ? "command" : wrote;
    const failed = unclear;
    wrote = [];
    unclear = [];
    commandRan = false;
    const to = await store.take();
    last = to;
    if (from && by.length + failed.length > 0 && from.tree !== to.tree)
      pending.push({
        from,
        to,
        by,
        ...(failed.length > 0 ? { unclear: failed } : {}),
      });
  }

  const handOver = () => {
    const stretches = pending;
    pending = [];
    for (const stretch of stretches) save({ type: "work", stretch });
  };

  return {
    point: () =>
      inTurn(async () => {
        handOver();
        save({ type: "point", snapshot: await store.take() });
      }),
    begin: (call) =>
      inTurn(async () => {
        // Calls of one message all begin before any runs, so each may move the mark up to itself:
        // what the user saved while an earlier one waited stays theirs
        if (!(call.nested && editsOpen())) await mark(call.nested);
        open.set(call.id, call);
      }),
    end: (id, how) =>
      inTurn(async () => {
        const call = open.get(id);
        if (!call) return;
        open.delete(id);
        // Refused while its siblings still wait to start, so nobody but the user wrote anything
        if (how === "refused") {
          if (!(call.nested && editsOpen())) await mark(call.nested);
          return;
        }
        if (call.writes === "command") commandRan = true;
        else {
          const path = await inRoot(call.writes.path, cwd, store.root);
          if (path !== undefined) (how === "done" ? wrote : unclear).push(path);
        }
        // An edit still running may have written already; its own end closes the stretch
        if (!editsOpen()) await mark(true);
      }),
    flush: () => inTurn(async () => handOver()),
    async during(restore) {
      let result: ReturnType<typeof restore> | undefined;
      await inTurn(async () => {
        handOver();
        const from = await store.take();
        result = restore();
        // A failure is the caller's, not the recorder's
        const done = await result.catch(() => undefined);
        if (!done) return;
        const stretch = { from, to: await store.take(), by: done.restored };
        save({ type: "restore", stretch });
      });
      return result ?? restore();
    },
  };
}
