/**
 * Records what the agent does to the files: a snapshot before each prompt, and one on either side
 * of every call that writes. What is not recorded counts as the user's, so when in doubt this
 * records nothing.
 */
import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { oidOf } from "./holders.js";
import type { Stretch } from "./plan.js";
import { type Snapshot, type SnapshotStore, sameState } from "./snapshots.js";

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

const wroteOf = (by: Stretch["by"]) => (by === "command" ? [] : by);

/**
 * The files a command left that hold what it did not write itself: moved in from an ignored
 * folder or from outside the repo, or taken out of a stash. A rename within the saved files is
 * not one.
 */
async function notItsOwn(
  store: SnapshotStore,
  from: Snapshot,
  to: Snapshot,
): Promise<string[]> {
  const [changes = []] = await store.changes([[from, to]]);
  const gone = changes.filter(({ after }) => after === null);
  const left = changes.filter(
    ({ after }) =>
      after !== null && !gone.some(({ before }) => sameState(before, after)),
  );
  if (left.length === 0) return [];
  if (await store.lostHidden(from, to)) return left.map(({ path }) => path);
  const stashed = await store.stashed();
  const found: string[] = [];
  for (const { path, before, after } of left) {
    const stats = await lstat(join(store.root, path)).catch(() => undefined);
    // A move keeps both times; an edit in place keeps only the birth time, 0 where unknown
    const older =
      !stats ||
      stats.mtimeMs < from.at ||
      (before === null && stats.birthtimeMs > 0 && stats.birthtimeMs < from.at);
    if (older || stashed.has(oidOf(after) ?? "")) found.push(path);
  }
  return found;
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
  const stop = (cause: unknown) => {
    if (dead) return;
    dead = true;
    failed(cause);
  };
  const inTurn = (step: () => Promise<void>) => {
    queue = queue.then(() => (dead ? undefined : step().catch(stop)));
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
    const cutShort = unclear;
    wrote = [];
    unclear = [];
    commandRan = false;
    const to = await store.take();
    last = to;
    if (!from) return;
    if (from.tree === to.tree) {
      // Only an edit of an ignored file changes something no snapshot shows
      const hidden = await Promise.all(
        wroteOf(by).map((p) => store.hides(to, p)),
      );
      if (hidden.includes(true)) pending.push({ from, to, by });
      return;
    }
    const doubtful =
      by === "command" ? await notItsOwn(store, from, to) : cutShort;
    if (by.length + doubtful.length > 0)
      pending.push({
        from,
        to,
        by,
        ...(doubtful.length > 0 ? { unclear: doubtful } : {}),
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
    during(restore) {
      const run = queue.then(async () => {
        try {
          if (!dead) handOver();
        } catch (error: unknown) {
          stop(error);
        }
        // Also after a failure: without its record this rewind could not be undone
        const from = await store.take().catch(stop);
        const done = await restore();
        if (from && done.restored.length > 0)
          await store
            .take()
            .then((to) =>
              save({
                type: "restore",
                stretch: { from, to, by: done.restored },
              }),
            )
            .catch(stop);
        return done;
      });
      queue = run.then(
        () => {},
        () => {},
      );
      return run;
    },
  };
}
