/**
 * Decides which files a rewind may take back, and says who changed each file. A file goes back
 * only if every change to it since the agent first touched it was the agent's; whatever is
 * unclear is kept and named.
 */
import { findHolders, oidOf } from "./holders.js";
import type { FileReturn, KeptFile } from "./restore.js";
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
  /** `path` is a new name, since something else has this one. */
  beside?: string;
}

export interface RewindPlan {
  back: BackFile[];
  kept: KeptFile[];
}

export interface ChangedPath {
  path: string;
  /** As the chosen point found it. */
  before: Sight;
  /** As it is now. */
  after: Sight;
  /** `git` is a command of the agent's that also moved HEAD or the stash; `others` is not it. */
  by: "agent" | "both" | "git" | "others";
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
  /** These four as in `ChangedFile`. */
  yours: string[];
  removed: boolean;
  agentAt: number;
  othersAt: number;
}

/** What changed over one of the agent's stretches, or over the time between two. */
interface Span {
  /** The stretch's end, or the next one's start. */
  end: Snapshot;
  /** Absent between stretches. */
  work?: Stretch;
  changes: readonly FileChange[];
}

/** The time from `start` to `now`, cut at the ends of `stretches`, which are oldest first. */
async function spansOf(
  store: Pick<SnapshotStore, "changes">,
  start: Snapshot,
  stretches: readonly Stretch[],
  now: Snapshot,
): Promise<Span[]> {
  const spans: { pair: [Snapshot, Snapshot]; work?: Stretch }[] = [];
  let reached = start;
  for (const work of stretches) {
    spans.push({ pair: [reached, work.from] });
    spans.push({ pair: [work.from, work.to], work });
    reached = work.to;
  }
  spans.push({ pair: [reached, now] });
  const found = await store.changes(spans.map(({ pair }) => pair));
  return spans.map(({ pair, work }, i) => ({
    end: pair[1],
    ...(work ? { work } : {}),
    changes: found[i] ?? [],
  }));
}

type Who = "agent" | "git" | "others";

/** For a list: unlike a rewind, it need not doubt where the agent's command got a file from. */
function whoIn(work: Stretch | undefined, path: string): Who {
  if (!work) return "others";
  if (work.by === "command")
    return work.from.head === work.to.head ? "agent" : "git";
  return work.by.includes(path) || work.unclear?.includes(path)
    ? "agent"
    : "others";
}

/** Every path that differs between `start` and `now`, and who changed it since; sorted by path. */
export async function changedSince(
  store: Pick<SnapshotStore, "changes">,
  start: Snapshot,
  stretches: readonly Stretch[],
  now: Snapshot,
): Promise<ChangedPath[]> {
  /** Every state a path has been in, and who had changed it by then. */
  const seen = new Map<string, { state: Sight; by: readonly Who[] }[]>();
  for (const { work, changes } of await spansOf(store, start, stretches, now))
    for (const { path, before, after } of changes) {
      const states = seen.get(path) ?? [{ state: before, by: [] }];
      seen.set(path, states);
      // Back as it was, by a rewind or by hand: nothing done to it since then is left
      const earlier = states.find(
        ({ state }) => state !== "unseen" && sameState(state, after),
      );
      states.push({
        state: after,
        by: earlier?.by ?? [
          ...new Set([...(states.at(-1)?.by ?? []), whoIn(work, path)]),
        ],
      });
    }
  // Not from the states on the way: a path may have been ignored at the time of the first or last
  const [found = []] = await store.changes([[start, now]]);
  return found
    .map(({ path, before, after }): ChangedPath => {
      const who = new Set(seen.get(path)?.at(-1)?.by);
      const others = who.size > 1 ? "both" : "others";
      const agents = who.has("agent") ? "agent" : "git";
      return { path, before, after, by: who.has("others") ? others : agents };
    })
    .sort((a, b) => (a.path < b.path ? -1 : 1));
}

const ELSEWHERE = "it may have come from outside the saved files";
const BY_GIT = "a command that also ran git changed it";
const NOT_SEEN = "it was ignored or unreadable for a while";

/**
 * Plans the way back from `now` to `start`. `stretches` are all the agent's since `start`, on any
 * branch of the conversation, oldest first: going back in the chat undoes nothing on disk.
 * What happened between them, and in any stretch that is missing, counts as the user's.
 */
export async function planRewind(
  store: Pick<SnapshotStore, "changes" | "hides" | "texts">,
  start: Snapshot,
  stretches: readonly Stretch[],
  now: Snapshot,
): Promise<RewindPlan> {
  const tracks = new Map<string, Track>();
  const unsaved = new Set<string>();
  const spans = await spansOf(store, start, stretches, now);
  for (const [i, { end, work, changes }] of spans.entries()) {
    for (const { path, before, after } of changes) {
      const track = tracks.get(path) ?? {
        start: before,
        now: after,
        yours: [oidOf(before)].filter((oid) => oid !== undefined),
        removed: false,
        agentAt: -1,
        othersAt: -1,
      };
      tracks.set(path, track);
      track.now = after;
      const uncertain = work?.unclear?.includes(path) === true;
      const byAgent = work && (isAgents(work, path) || uncertain);
      track.removed = byAgent === true && after === null;
      // What the agent made of the user's work counts too, as it was when it went away
      const held =
        !byAgent || uncertain
          ? oidOf(after)
          : track.removed && (track.others ?? track.unclear) !== undefined
            ? oidOf(before)
            : undefined;
      if (held !== undefined) track.yours.push(held);
      if (byAgent) track.agentAt = i;
      if (!byAgent || uncertain) track.othersAt = i;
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
    if (work && work.by !== "command")
      for (const path of work.by)
        if (
          !changes.some((change) => change.path === path) &&
          (await store.hides(end, path))
        )
          unsaved.add(path);
  }

  const files = [...tracks].map(([path, { found: agents, ...track }]) => {
    const stays =
      agents === undefined || track.others !== undefined || track.unclear;
    return { path, ...track, ...(stays ? {} : { back: agents }) };
  });
  for (const [path, from] of await findHolders(store, files)) {
    const track = tracks.get(path);
    if (track) track.unclear = `it may hold what was in ${from}`;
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
