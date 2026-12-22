/**
 * What earlier rewinds took off the disk, and how it can come back. Everything here goes by what
 * is on disk now, so a file stays on offer however many rewinds, undos and edits come after.
 */
import { lstat } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path/posix";
import type { BackFile, RewindPlan } from "./plan.js";
import type { RewindRecord, UndoRecord } from "./recorder.js";
import { stateIn } from "./restore.js";
import {
  type FileState,
  type Snapshot,
  type SnapshotStore,
  sameState,
} from "./snapshots.js";

export interface Offer {
  /** When the rewind was, in epoch milliseconds. */
  at: number;
  /** Undoes all of the latest rewind; else it only brings back contents that are nowhere on disk. */
  whole: boolean;
  plan: RewindPlan;
}

export type Rewind = Pick<UndoRecord, "snapshot" | "files">;

/**
 * The rewinds in `records`, both oldest first, each with the files it changed. One that has no
 * record of how it ended was cut off, and may have changed any of them.
 */
export function rewindsIn(records: readonly RewindRecord[]): Rewind[] {
  const rewinds: Rewind[] = [];
  let open = false;
  for (const record of records)
    if (record.type === "undo") {
      rewinds.push({ snapshot: record.snapshot, files: record.files });
      open = true;
    } else if (record.type === "restore" && open) {
      const { by } = record.stretch;
      const last = rewinds.pop();
      if (last)
        rewinds.push({
          ...last,
          files: last.files.filter(({ path }) => by.includes(path)),
        });
      open = false;
    }
  return rewinds;
}

/** A free name for `path` beside whatever has its place, in the nearest folder that is one. */
async function besideOf(
  root: string,
  path: string,
  used: ReadonlySet<string>,
): Promise<string> {
  let dir = dirname(path);
  while (dir !== "." && (await stateIn(root, join(dir, "x"))) === "other")
    dir = dirname(dir);
  const ext = extname(path);
  const stem = join(dir, basename(path, ext));
  for (let n = 1; ; n++) {
    const name = `${stem}.rewound${n > 1 ? `-${n}` : ""}${ext}`;
    const taken = await lstat(join(root, name)).catch(() => undefined);
    if (!taken && !used.has(name)) return name;
  }
}

/**
 * The rewinds that still have something to bring back, newest first. `rewinds` are oldest first,
 * `now` is a fresh snapshot. No plan overwrites a file that is not as the rewind left it: what was
 * taken comes back beside it.
 */
export async function offersOf(
  store: Pick<SnapshotStore, "root" | "contents" | "missing">,
  rewinds: readonly Rewind[],
  now: Snapshot,
): Promise<Offer[]> {
  const files = rewinds.flatMap((rewind) => rewind.files);
  if (files.length === 0) return [];
  const states = new Map<string, FileState | null | "other">();
  for (const { path } of files)
    if (!states.has(path)) states.set(path, await stateIn(store.root, path));
  const onDisk = await store.contents(now);
  // An ignored file is on disk too, but in no snapshot
  for (const state of states.values())
    if (state && state !== "other") onDisk.add(state.oid);
  const wanted = files.flatMap(({ after }) => (after ? [after.oid] : []));
  const expired = new Set(await store.missing([...new Set(wanted)]));

  const offers: Offer[] = [];
  const offered = new Set<string>();
  for (const { snapshot, files } of [...rewinds].reverse()) {
    const whole = offers.length === 0;
    const plan: RewindPlan = { back: [], kept: [] };
    const bring = (file: Omit<BackFile, "byCommand">) =>
      plan.back.push({ ...file, byCommand: false });
    const names = new Set(files.map(({ path }) => path));
    /** Contents this plan takes away itself, so one that is also wanted elsewhere is no copy. */
    const leaving = new Set(
      files.flatMap(({ path, before: left, after: taken }) => {
        const at = states.get(path);
        return whole && at && at !== "other" && sameState(at, left)
          ? sameState(at, taken)
            ? []
            : [at.oid]
          : [];
      }),
    );
    for (const { path, before: left, after: taken } of files) {
      const at = states.get(path) ?? null;
      const free =
        at !== "other" && (sameState(at, left) || (at === null && taken));
      if (at !== "other" && sameState(at, taken)) continue;
      const lost =
        taken !== null && (!onDisk.has(taken.oid) || leaving.has(taken.oid));
      const key = `${path}\0${taken?.oid}`;
      if (!whole && (!lost || offered.has(key))) continue;
      if (taken && expired.has(taken.oid))
        plan.kept.push({ path, why: "its saved copy is gone" });
      else if (free) bring({ path, before: taken, after: at });
      else if (lost) {
        const beside = await besideOf(store.root, path, names);
        names.add(beside);
        bring({ path: beside, before: taken, after: null, beside: path });
      } else plan.kept.push({ path, why: "changed since that rewind" });
      if (lost) offered.add(key);
    }
    if (plan.back.length > 0) offers.push({ at: snapshot.at, whole, plan });
  }
  return offers;
}
