/**
 * Decides which files a rewind may take back. A file goes back only if every change to it since
 * the agent first touched it was the agent's; whatever is unclear is kept and named.
 */
import type { FileReturn, KeptFile } from "./restore.js";
import {
  type FileChange,
  isNested,
  type Sight,
  type Snapshot,
  type SnapshotStore,
} from "./snapshots.js";

/** Work of the agent's own, with a snapshot from right before and right after it. */
export interface Stretch {
  from: Snapshot;
  to: Snapshot;
  /**
   * `command` when a shell command ran, which may have changed anything; else the paths the
   * agent's edits wrote, relative to the root with links resolved.
   */
  by: "command" | readonly string[];
  /** Paths of edits that failed, and may have written before they did. */
  unclear?: readonly string[];
}

/** A file to take back. */
export interface BackFile extends FileReturn {
  /** Changed while a command ran, so an edit the user saved meanwhile would go with it. */
  byCommand: boolean;
}

export interface RewindPlan {
  back: BackFile[];
  kept: KeptFile[];
}

/**
 * Whether the change of `path` in a stretch is the agent's own. None is where HEAD or the stash
 * moved: git brought those files in from elsewhere.
 */
const isAgents = ({ from, to, by }: Stretch, path: string): boolean =>
  from.head === to.head && (by === "command" || by.includes(path));

export interface WorkSize {
  files: number;
  added: number;
  removed: number;
}

/** How much the agent changed in each group of stretches; a line changed twice counts twice. */
export async function sizesOf(
  store: Pick<SnapshotStore, "lines">,
  groups: readonly (readonly Stretch[])[],
): Promise<WorkSize[]> {
  const all = groups.flat();
  const lines = await store.lines(all.map(({ from, to }) => [from, to]));
  let next = 0;
  return groups.map((group) => {
    const own = group.flatMap((stretch) =>
      (lines[next++] ?? []).filter(({ path }) => isAgents(stretch, path)),
    );
    return {
      files: new Set(own.map(({ path }) => path)).size,
      added: own.reduce((sum, { added }) => sum + added, 0),
      removed: own.reduce((sum, { removed }) => sum + removed, 0),
    };
  });
}

interface Track {
  /** What the path held before the first change since the chosen point, whoever made it. */
  start: Sight;
  now: Sight;
  /** From the agent's first change on. */
  agent?: { found: Sight; notBefore?: number };
  /** Why nobody can tell what to go back to. */
  unclear?: string;
  byCommand?: true;
  /** Changed by someone else after the agent's first change. */
  others?: true;
}

const same = (a: Sight, b: Sight) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a !== "unseen" &&
    b !== "unseen" &&
    a.mode === b.mode &&
    a.oid === b.oid);

/**
 * Whether a file that appears in `changes` is one that went missing in them under another name:
 * git and `mv` keep a file's birth time, so a plain rename looks older than the work.
 */
function isRename(changes: readonly FileChange[], made: Sight): boolean {
  return changes.some(
    ({ before, after }) =>
      after === null && made !== null && same(before, made),
  );
}

/**
 * Plans the way back from `now` to `start`. `stretches` are all the agent's since `start`, on any
 * branch of the conversation, oldest first: going back in the chat undoes nothing on disk.
 * What happened between them, and in any stretch that is missing, counts as the user's.
 */
export async function planRewind(
  store: Pick<SnapshotStore, "changes" | "lostHidden">,
  start: Snapshot,
  stretches: readonly Stretch[],
  now: Snapshot,
): Promise<RewindPlan> {
  const spans: { pair: [Snapshot, Snapshot]; work?: Stretch }[] = [];
  let reached = start;
  for (const work of stretches) {
    spans.push({ pair: [reached, work.from] });
    spans.push({ pair: [work.from, work.to], work });
    reached = work.to;
  }
  spans.push({ pair: [reached, now] });

  const tracks = new Map<string, Track>();
  const found = await store.changes(spans.map(({ pair }) => pair));
  for (const [i, { pair, work }] of spans.entries()) {
    const changes = found[i] ?? [];
    const command = work?.by === "command";
    const lostHidden =
      command &&
      changes.some(({ before }) => before === null) &&
      (await store.lostHidden(...pair));
    for (const { path, before, after } of changes) {
      const track = tracks.get(path) ?? { start: before, now: after };
      tracks.set(path, track);
      track.now = after;
      const cutShort = work?.unclear?.includes(path) === true;
      const agents = work !== undefined && (isAgents(work, path) || cutShort);
      if (agents && command) track.byCommand = true;
      if (agents && !track.agent)
        track.agent = {
          found: before,
          ...(isRename(changes, after) ? {} : { notBefore: pair[0].at }),
        };
      else if (!agents && track.agent) track.others = true;
      if (!track.agent) continue;
      if (cutShort) track.unclear ??= "an edit of it was cut short";
      if (isNested(before) || isNested(after))
        track.unclear ??= "it is a repo of its own";
      if (before === "unseen" || after === "unseen")
        track.unclear ??= "it was ignored or unreadable for a while";
      if (before === null && lostHidden && !isRename(changes, after))
        track.unclear ??=
          "an ignored file went away as it came, so it may be that one";
    }
  }

  const plan: RewindPlan = { back: [], kept: [] };
  for (const [path, track] of tracks) {
    const { agent, start: first, now: last } = track;
    if (!agent) {
      if (first !== "unseen" && last !== "unseen" && !same(first, last))
        plan.kept.push({ path, why: "changed, not by the agent" });
      continue;
    }
    const { found: before, notBefore } = agent;
    if (before !== "unseen" && same(before, last)) continue;
    if (track.others)
      plan.kept.push({ path, why: "changed since, not by the agent" });
    else if (track.unclear !== undefined)
      plan.kept.push({ path, why: track.unclear });
    else if (before !== "unseen" && last !== "unseen")
      plan.back.push({
        path,
        before,
        after: last,
        ...(notBefore === undefined ? {} : { notBefore }),
        byCommand: track.byCommand === true,
      });
  }
  return plan;
}
