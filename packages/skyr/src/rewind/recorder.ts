/**
 * Records what the agent does to the files: a snapshot before each prompt, and one on either side
 * of every call that writes. What is not recorded counts as the user's, so when in doubt this
 * records nothing.
 */
import { lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { oidOf, tellingLines } from "./holders.js";
import type { Stretch } from "./plan.js";
import type { FileReturn } from "./restore.js";
import {
  type FileChange,
  type Sight,
  type Snapshot,
  type SnapshotStore,
  sameState,
} from "./snapshots.js";

/** What a rewind is about to change, from right before it. */
export interface UndoRecord {
  type: "undo";
  snapshot: Snapshot;
  files: readonly FileReturn[];
}

export type RewindRecord =
  | { type: "point"; snapshot: Snapshot }
  | UndoRecord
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
   * A snapshot of now, with the agent's work not handed over yet; what open calls have changed so
   * far counts as its work. Records nothing. Read the work handed over right after awaiting this:
   * until then none of `stretches` is among it. Throws when the snapshot fails.
   */
  look(): Promise<{ now: Snapshot; stretches: Stretch[] }>;
  /**
   * Runs `restore`, which is about to take `files` back. First it saves them as they are and
   * records that, so the restore can be undone even if Pi dies halfway; throws without running
   * `restore` when that fails. Throws what `restore` throws.
   */
  during<T extends { restored: string[] }>(
    files: readonly FileReturn[],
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

/** The files of `changes` that hold, or may, something of a stash that they did not before. */
async function outOfStash(
  store: SnapshotStore,
  changes: readonly FileChange[],
  { inner }: Snapshot,
): Promise<string[]> {
  const stashed = await store.stashed(inner).catch(() => undefined);
  if (!stashed) return changes.map(({ path }) => path);
  if (stashed.length === 0) return [];
  const oids = changes.flatMap((c) => [oidOf(c.before), oidOf(c.after)]);
  const texts = await store.texts(oids.filter((oid) => oid !== undefined));
  const linesOf = (at: Sight) => tellingLines(texts.get(oidOf(at) ?? "") ?? "");
  return changes
    .filter(({ path, before, after }) => {
      const had = new Set(linesOf(before));
      const added = new Set(linesOf(after).filter((line) => !had.has(line)));
      return stashed.some(
        (file) =>
          file.oid === oidOf(after) ||
          // Merged into a newer version, or changed again by the same command
          (file.path === path &&
            tellingLines(file.text ?? "").some((line) => added.has(line))),
      );
    })
    .map(({ path }) => path);
}

/**
 * The files of `changes` that git may have brought in from a repo inside the root, as its HEAD or
 * stash moved or it is gone: those in its folder, and new ones elsewhere, moved on from there.
 */
function outOfInner(
  changes: readonly FileChange[],
  { inner = {} }: Snapshot,
  to: Snapshot,
): FileChange[] {
  const moved = Object.keys(inner).filter(
    (folder) => to.inner?.[folder] !== inner[folder],
  );
  if (moved.length === 0) return [];
  return changes.filter(
    ({ path, before, after }) =>
      after !== null &&
      (before === null ||
        moved.some((folder) => path.startsWith(`${folder}/`))),
  );
}

/**
 * The files a command left that hold what it did not write itself: moved in from an ignored
 * folder or from outside the repo, or taken out of a stash or of a repo inside this one. A rename
 * within the saved files is not one.
 */
async function notItsOwn(
  store: SnapshotStore,
  from: Snapshot,
  to: Snapshot,
): Promise<string[]> {
  const [changes = []] = await store.changes([[from, to]]);
  const gone = changes.filter(({ after }) => after === null);
  const brought = outOfInner(changes, from, to);
  const left = changes.filter(
    (change) =>
      // No rename: what went may have been the agent's copy of it
      brought.includes(change) ||
      (change.after !== null &&
        !gone.some(({ before }) => sameState(before, change.after))),
  );
  if (left.length === 0) return [];
  if (await store.lostHidden(from, to)) return left.map(({ path }) => path);
  const found = await outOfStash(store, left, to);
  for (const { path } of brought) if (!found.includes(path)) found.push(path);
  for (const { path, before } of left) {
    const stats = await lstat(join(store.root, path)).catch(() => undefined);
    // A move keeps both times; an edit in place keeps only the birth time, 0 where unknown
    const older =
      !stats ||
      stats.mtimeMs < from.at ||
      (before === null && stats.birthtimeMs > 0 && stats.birthtimeMs < from.at);
    if (older && !found.includes(path)) found.push(path);
  }
  return found;
}

/**
 * Only `look` and `during` throw. The first failure to record goes to `failed`, and nothing is
 * recorded after it. Calls are handled in the order they come in.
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
  /** Like `inTurn`, but for a step whose failure is the caller's and stops nothing. */
  const queued = <T>(step: () => Promise<T>): Promise<T> => {
    const run = queue.then(step);
    queue = run.then(
      () => {},
      () => {},
    );
    return run;
  };

  const editsOpen = () =>
    [...open.values()].some(({ writes }) => writes !== "command");

  /** `running`: whether the open calls may be at work, and not still waiting to start. */
  const commandSoFar = (running: boolean) =>
    commandRan ||
    (running && [...open.values()].some((c) => c.writes === "command"));

  /** The agent's work from `from` to `to`; undefined where none of it shows. */
  async function stretchOf(
    from: Snapshot,
    to: Snapshot,
    by: Stretch["by"],
    cutShort: string[],
  ): Promise<Stretch | undefined> {
    if (from.tree === to.tree) {
      // Only an edit of an ignored file changes something no snapshot shows
      const hidden = await Promise.all(
        wroteOf(by).map((p) => store.hides(to, p)),
      );
      return hidden.includes(true) ? { from, to, by } : undefined;
    }
    const doubtful =
      by === "command" ? await notItsOwn(store, from, to) : cutShort;
    if (by.length + doubtful.length === 0) return undefined;
    return {
      from,
      to,
      by,
      ...(doubtful.length > 0 ? { unclear: doubtful } : {}),
    };
  }

  async function mark(running: boolean): Promise<void> {
    const from = last;
    const by = commandSoFar(running) ? "command" : wrote;
    const cutShort = unclear;
    wrote = [];
    unclear = [];
    commandRan = false;
    const to = await store.take();
    last = to;
    const stretch = from && (await stretchOf(from, to, by, cutShort));
    if (stretch) pending.push(stretch);
  }

  /** The work since the last mark, as a mark made now would record it, but keeping the mark. */
  async function unmarked(to: Snapshot): Promise<Stretch | undefined> {
    const busy = open.size + wrote.length + unclear.length > 0 || commandRan;
    // A dead recorder no longer learns what ends, so its open calls say nothing
    if (dead || !last || !busy) return undefined;
    if (commandSoFar(true)) return stretchOf(last, to, "command", []);
    const writing = [];
    for (const { writes } of open.values()) {
      if (writes === "command") continue;
      const path = await inRoot(writes.path, cwd, store.root);
      if (path !== undefined) writing.push(path);
    }
    return stretchOf(last, to, [...wrote, ...writing], [...unclear]);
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
    look: () =>
      queued(async () => {
        const now = await store.peek();
        const stretch = await unmarked(now);
        return { now, stretches: [...pending, ...(stretch ? [stretch] : [])] };
      }),
    during: (files, restore) =>
      queued(async () => {
        if (!dead) handOver();
        const from = await store.take();
        const replaced = files.flatMap(({ after }) =>
          after ? [after.oid] : [],
        );
        if ((await store.missing(replaced)).length > 0)
          throw new Error("the files as they are now could not be saved");
        save({
          type: "undo",
          snapshot: from,
          files: files.map(({ path, before, after }) => ({
            path,
            before,
            after,
          })),
        });
        const done = await restore();
        // Without this record a later rewind takes these changes for the user's, and keeps them
        await store
          .take()
          .then((to) =>
            save({ type: "restore", stretch: { from, to, by: done.restored } }),
          )
          .catch(stop);
        return done;
      }),
  };
}
