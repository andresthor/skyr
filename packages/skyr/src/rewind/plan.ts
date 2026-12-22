/**
 * Decides which files a rewind may take back. A file goes back only if every change to it since
 * the agent first touched it was the agent's; whatever is unclear is kept and named.
 */
import { type FileReturn, type KeptFile, NOT_FIRST } from "./restore.js";
import {
  type FileChange,
  type Sight,
  type Snapshot,
  type SnapshotStore,
  sameState,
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
  /**
   * Changed paths whose old or new content can't be vouched for: an edit failed after it may have
   * written, or a command put a file there that is older than the command.
   */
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
  /** What it held before the agent's first change. */
  found?: Sight;
  byCommand?: true;
  /** A command that moved HEAD or the stash changed it. */
  byGit?: true;
  /** Changed by someone else after the agent's first change; why it stays. */
  others?: string;
  /** Why nobody can tell what to go back to. */
  unclear?: string;
  /** Contents it had that are the user's, or that the agent made out of the user's. */
  yours: Set<string>;
  /** Contents the agent's commands left in it; its edits copy nothing. */
  left: Set<string>;
}

/** Many unrelated files are empty, and nothing is lost with one. */
const EMPTY = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
const oidOf = (at: Sight) =>
  at === null || at === "unseen" || at.oid === EMPTY ? undefined : at.oid;

const ELSEWHERE = "it may have come from outside the saved files";
const BY_GIT = "a command that also ran git changed it";
const NOT_SEEN = "it was ignored or unreadable for a while";

/**
 * Plans the way back from `now` to `start`. `stretches` are all the agent's since `start`, on any
 * branch of the conversation, oldest first: going back in the chat undoes nothing on disk.
 * What happened between them, and in any stretch that is missing, counts as the user's.
 */
export async function planRewind(
  store: Pick<SnapshotStore, "changes" | "hides">,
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
  const unsaved = new Set<string>();
  /** Per command: the paths that went away in it, and those it made or changed. */
  const moves: { gone: FileChange[]; made: FileChange[] }[] = [];
  const found = await store.changes(spans.map(({ pair }) => pair));
  for (const [i, { pair, work }] of spans.entries()) {
    const changes = found[i] ?? [];
    for (const { path, before, after } of changes) {
      const track = tracks.get(path) ?? {
        start: before,
        now: after,
        yours: new Set([oidOf(before)].filter((oid) => oid !== undefined)),
        left: new Set(),
      };
      tracks.set(path, track);
      track.now = after;
      const uncertain = work?.unclear?.includes(path) === true;
      const byAgent = work && (isAgents(work, path) || uncertain);
      const oid = oidOf(after);
      if (oid !== undefined) {
        if (byAgent && work.by === "command") track.left.add(oid);
        if (!byAgent || uncertain || track.yours.size > 0) track.yours.add(oid);
      }
      if (byAgent) {
        if (track.found === undefined) track.found = before;
        if (work.by === "command") track.byCommand = true;
        if (uncertain)
          track.unclear ??=
            work.by === "command" ? ELSEWHERE : "an edit of it was cut short";
      } else {
        if (work) track.byGit = true;
        if (track.found !== undefined)
          track.others ??= work ? BY_GIT : "changed since, not by the agent";
      }
      if (
        track.found !== undefined &&
        (before === "unseen" || after === "unseen")
      )
        track.unclear ??= NOT_SEEN;
    }
    if (work?.by === "command")
      moves.push({
        gone: changes.filter(({ after }) => after === null),
        made: changes.filter(({ after }) => after !== null),
      });
    else
      for (const path of work?.by ?? [])
        if (
          !changes.some((change) => change.path === path) &&
          (await store.hides(pair[1], path))
        )
          unsaved.add(path);
  }

  // What was in a file that stays may live on in one the agent made of it, by a copy or a move, so
  // that one stays too, and so on
  const stays = (track: Track | undefined) =>
    track?.others !== undefined || track?.unclear !== undefined;
  const keepFor = (path: string, holders: Iterable<Track | undefined>) => {
    let kept = false;
    for (const track of holders) {
      if (!track || track.found === undefined || stays(track)) continue;
      track.unclear = `it may hold what was in ${path}`;
      kept = true;
    }
    return kept;
  };
  for (let spread = true; spread; ) {
    spread = false;
    for (const [path, file] of tracks) {
      if (!stays(file)) continue;
      const holds = ({ left }: Track) =>
        [...left].some((o) => file.yours.has(o) && o !== oidOf(file.now));
      if (keepFor(path, [...tracks.values()].filter(holds))) spread = true;
    }
    for (const { gone, made } of moves)
      for (const { path, before } of gone) {
        // Moved and changed at once: it could be in any of them
        if (
          stays(tracks.get(path)) &&
          !made.some(({ after }) => sameState(after, before)) &&
          keepFor(
            path,
            made.map((file) => tracks.get(file.path)),
          )
        )
          spread = true;
      }
  }

  const plan: RewindPlan = { back: [], kept: [] };
  for (const [path, { start: first, now: last, ...track }] of tracks) {
    if (track.found === undefined) {
      if (first !== "unseen" && last !== "unseen" && !sameState(first, last))
        plan.kept.push({
          path,
          why: track.byGit ? BY_GIT : "changed, not by the agent",
        });
      continue;
    }
    if (track.found !== "unseen" && sameState(track.found, last)) continue;
    const why = track.others ?? track.unclear;
    if (why !== undefined) plan.kept.push({ path, why });
    else if (track.found !== "unseen" && last !== "unseen")
      plan.back.push({
        path,
        before: track.found,
        after: last,
        byCommand: track.byCommand === true,
      });
  }
  for (const path of unsaved)
    if (!tracks.has(path))
      plan.kept.push({
        path,
        why: "ignored or unreadable, so it was never saved",
      });
  return plan;
}

/**
 * Plans the way back over a restore: each file it wrote returns to what it replaced, unless it
 * changed again by `now`, whoever did that.
 */
export async function planUndo(
  store: Pick<SnapshotStore, "changes">,
  { from, to, by }: Stretch,
  now: Snapshot,
): Promise<RewindPlan> {
  const [undone = [], since = []] = await store.changes([
    [to, from],
    [to, now],
  ]);
  const changed = new Set(since.map(({ path }) => path));
  const plan: RewindPlan = { back: [], kept: [] };
  /** A file that would have come back stays away, so its content may only be under another name. */
  let stuck = false;
  for (const { path, before: left, after: earlier } of undone) {
    if (by === "command" || !by.includes(path)) continue;
    const why = changed.has(path)
      ? "changed since that rewind"
      : left === "unseen" || earlier === "unseen"
        ? NOT_SEEN
        : undefined;
    if (why !== undefined) {
      plan.kept.push({ path, why });
      if (earlier !== null) stuck = true;
    } else if (left !== "unseen" && earlier !== "unseen")
      plan.back.push({ path, before: earlier, after: left, byCommand: false });
  }
  if (!stuck) return plan;
  const deletes = plan.back.filter(({ before }) => before === null);
  return {
    back: plan.back.filter(({ before }) => before !== null),
    kept: [
      ...plan.kept,
      ...deletes.map(({ path }) => ({ path, why: NOT_FIRST })),
    ],
  };
}
