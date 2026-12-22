/**
 * Finds what a rewind must not take although the agent made it: files that hold what was in a
 * file that stays. How it got there doesn't matter, be it a copy, a rename or a split.
 */
import type { Sight, SnapshotStore } from "./snapshots.js";

interface HeldFile {
  path: string;
  now: Sight;
  /** Blob ids of the contents it had that were the user's, or had the user's work in them. */
  yours: readonly string[];
}

export interface StayingFile extends HeldFile {
  /** Whether the agent changed it too, and so may have moved parts of it. */
  touched: boolean;
  /** The agent took it away, and nobody brought it back. */
  removed: boolean;
}

/** A file that would go back to `found`. */
export interface GoingFile extends HeldFile {
  found: Sight;
}

/** Many unrelated files are empty, and nothing is lost with one. */
const EMPTY = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

export const oidOf = (at: Sight | undefined): string | undefined =>
  !at || at === "unseen" || at.oid === EMPTY ? undefined : at.oid;

/** A line with too little in it, such as a bracket, says nothing about where it came from. */
const TELLING = /[\p{L}\p{N}].*?[\p{L}\p{N}].*?[\p{L}\p{N}]/u;

/**
 * For each file of `goes` that has to stay after all, the file whose lost content it holds. Lost
 * is what no staying file has any more. A removed file that left no trace may have been rewritten
 * into anything, so then every new file stays.
 */
export async function findHolders(
  store: Pick<SnapshotStore, "texts">,
  stays: readonly StayingFile[],
  goes: readonly GoingFile[],
): Promise<Map<string, string>> {
  const holders = new Map<string, string>();
  if (
    goes.length === 0 ||
    !stays.some(({ now, yours }) => yours.some((oid) => oid !== oidOf(now)))
  )
    return holders;

  const ids = [...stays, ...goes].flatMap((f) => [oidOf(f.now), ...f.yours]);
  const texts = await store.texts([
    ...new Set(
      [...ids, ...goes.map(({ found }) => oidOf(found))].filter(
        (oid) => oid !== undefined,
      ),
    ),
  ]);
  const linesOf = (oid: string) =>
    (texts.get(oid) ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => TELLING.test(line));
  /** The blob id, and each telling line where the content is text. */
  const tracesOf = (at: Sight) => {
    const oid = oidOf(at);
    return new Set(oid === undefined ? [] : [oid, ...linesOf(oid)]);
  };

  /** What the staying files hold now, and so is not lost. */
  const present = new Set<string>();
  /** The files that may still go, each with what would go with it. */
  const left = new Map(
    goes.map((file) => {
      const before = tracesOf(file.found);
      const traces = [...tracesOf(file.now)].filter((t) => !before.has(t));
      return [file.path, { file, traces }];
    }),
  );
  let round = stays;
  while (round.length > 0 && left.size > 0) {
    for (const { now } of round)
      for (const trace of tracesOf(now)) present.add(trace);
    /** Each lost trace, and the files it was in. */
    const lost = new Map<string, string[]>();
    const untraced = new Set<string>();
    for (const { path, yours, touched, removed } of round) {
      const lines = touched ? new Set(yours.flatMap(linesOf)) : [];
      const gone = [...new Set([...yours, ...lines])].filter(
        (trace) => !present.has(trace),
      );
      for (const trace of gone)
        lost.set(trace, [...(lost.get(trace) ?? []), path]);
      if (removed && gone.some((t) => !yours.includes(t) || !texts.has(t)))
        untraced.add(path);
    }
    const next: StayingFile[] = [];
    const keep = (file: GoingFile, from: string) => {
      holders.set(file.path, from);
      left.delete(file.path);
      next.push({ ...file, touched: true, removed: file.now === null });
    };
    for (const { file, traces } of [...left.values()]) {
      const from = traces.flatMap((trace) => lost.get(trace) ?? []);
      for (const path of from) untraced.delete(path);
      if (from[0] !== undefined) keep(file, from[0]);
    }
    const [rewritten] = untraced;
    if (rewritten !== undefined)
      for (const { file } of [...left.values()])
        if (file.found === null) keep(file, rewritten);
    round = next;
  }
  return holders;
}
