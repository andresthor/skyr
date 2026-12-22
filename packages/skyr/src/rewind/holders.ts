/**
 * Finds what a rewind must not take although the agent made it: files that hold something of the
 * user's that would be in no file afterwards. How it got there doesn't matter, be it a copy, a
 * rename or a split.
 */
import type { Sight, SnapshotStore } from "./snapshots.js";

export interface ChangedFile {
  path: string;
  now: Sight;
  /** What it would go back to; undefined for a file that stays. */
  back?: Sight;
  /** Blob ids of the contents it had that were the user's, or had the user's work in them. */
  yours: readonly string[];
  /** The agent took it away, and nobody brought it back. */
  removed: boolean;
  /** When the agent, and when anyone else, last changed it; -1 for never. */
  agentAt: number;
  othersAt: number;
}

/** Many unrelated files are empty, and nothing is lost with one. */
const EMPTY = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";

export const oidOf = (at: Sight | undefined): string | undefined =>
  !at || at === "unseen" || at.oid === EMPTY ? undefined : at.oid;

/** A lone bracket or digit says nothing about where it came from. */
const TELLING = /[\p{L}\p{N}].*?[\p{L}\p{N}]/u;

export const tellingLines = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => TELLING.test(line));

/**
 * For each file that has to stay after all, the file whose content it holds or may hold. `files`
 * are all that changed. Where contents can't be compared, or a file the agent removed is not all
 * found again, it could be in any new file the agent changed since someone else last wrote to it,
 * so all of those stay.
 */
export async function findHolders(
  store: Pick<SnapshotStore, "texts">,
  files: readonly ChangedFile[],
): Promise<Map<string, string>> {
  const holders = new Map<string, string>();
  const goes = (file: ChangedFile) =>
    file.back !== undefined && !holders.has(file.path);
  /** The blob it leaves on disk after the rewind. */
  const leaves = (file: ChangedFile) =>
    oidOf(goes(file) ? file.back : file.now);
  const loses = (file: ChangedFile) =>
    file.yours.some((oid) => oid !== leaves(file));
  if (!files.some(goes) || !files.some(loses)) return holders;

  const oids = files.flatMap((f) => [oidOf(f.now), oidOf(f.back), ...f.yours]);
  const texts = await store.texts([
    ...new Set(oids.filter((oid) => oid !== undefined)),
  ]);
  const known = new Map<string, readonly string[]>();
  /** The blob id, and each telling line where the content is text. */
  const tracesOf = (oid: string | undefined): readonly string[] => {
    if (oid === undefined) return [];
    const traces = known.get(oid) ?? [
      oid,
      ...tellingLines(texts.get(oid) ?? ""),
    ];
    known.set(oid, traces);
    return traces;
  };

  for (let more = true; more; ) {
    more = false;
    const present = new Set(files.flatMap((file) => tracesOf(leaves(file))));
    const goneFrom = (oids: readonly (string | undefined)[]) =>
      new Set(oids.flatMap(tracesOf).filter((trace) => !present.has(trace)));
    /** Each trace of the user's that would be gone, and the files it was in. */
    const lost = new Map<string, string[]>();
    const losers = files.filter(loses);
    for (const { path, yours } of losers)
      for (const trace of goneFrom(yours))
        lost.set(trace, [...(lost.get(trace) ?? []), path]);
    /** The files whose lost contents it holds; what it held itself was the user's to replace. */
    const heldIn = ({ path, now }: ChangedFile) => {
      const oid = oidOf(now);
      const from =
        oid !== undefined && !texts.has(oid)
          ? losers.map((file) => file.path)
          : tracesOf(oid).flatMap((trace) => lost.get(trace) ?? []);
      return from.filter((other) => other !== path);
    };
    const holding = files
      .filter(goes)
      .map((file) => ({ file, most: heldIn(file).length }))
      .filter(({ most }) => most > 0)
      .sort((a, b) => b.most - a.most);
    // One file is enough for each trace, so a shared import line doesn't keep them all
    for (const { file } of holding) {
      const [other] = heldIn(file);
      if (other === undefined) continue;
      holders.set(file.path, other);
      for (const trace of tracesOf(oidOf(file.now))) lost.delete(trace);
      more = true;
    }
    if (more) continue;
    for (const { path, yours, removed, othersAt, ...file } of losers) {
      const last = yours.at(-1);
      // The id alone says little of a text: its lines may all be elsewhere
      const isGone = [...goneFrom([last])].some(
        (t) => t !== last || !texts.get(t),
      );
      const unknown = yours.some((oid) => !texts.has(oid) && !present.has(oid));
      const stays = file.back === undefined || holders.has(path);
      if (!(stays && removed && isGone) && !unknown) continue;
      for (const other of files.filter(goes))
        if (
          other.back === null &&
          other.path !== path &&
          other.agentAt > othersAt
        ) {
          holders.set(other.path, path);
          more = true;
        }
    }
  }
  return holders;
}
