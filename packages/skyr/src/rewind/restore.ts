/**
 * Puts files back as a snapshot had them, one by one. Each file is checked again right before it
 * is touched, and one that is no longer what the caller saw is left alone.
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, type Stats } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readlink,
  rename,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { errnoOf } from "../errno.js";
import type { FileState, SnapshotStore } from "./snapshots.js";

/** One file to take from `after`, which must be what is on disk, back to `before`. */
export interface FileReturn {
  path: string;
  before: FileState | null;
  after: FileState | null;
  /**
   * For a file to delete: epoch milliseconds before which it can't have existed. One that is
   * older was moved here from where no snapshot looks, so this may be the only copy.
   */
  notBefore?: number;
}

export interface KeptFile {
  path: string;
  /** Completes "kept <path>: ". */
  why: string;
}

/** A reason to leave this file alone and go on with the next. */
class Keep extends Error {}

const statOf = async (path: string): Promise<Stats | undefined> => {
  try {
    return await lstat(path);
  } catch (error: unknown) {
    if (errnoOf(error) === "ENOENT") return undefined;
    throw error;
  }
};

/** What is at `path` now, in a snapshot's terms; "other" for a folder, a socket and the like. */
async function stateAt(path: string): Promise<FileState | null | "other"> {
  const stats = await statOf(path);
  if (!stats) return null;
  const hash = createHash("sha1");
  if (stats.isSymbolicLink()) {
    const target = await readlink(path, { encoding: "buffer" });
    hash.update(`blob ${target.length}\0`).update(target);
    return { mode: "120000", oid: hash.digest("hex") };
  }
  if (!stats.isFile()) return "other";
  hash.update(`blob ${stats.size}\0`);
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  const mode = stats.mode & 0o100 ? "100755" : "100644";
  return { mode, oid: hash.digest("hex") };
}

const same = (a: FileState | null, b: FileState | null) =>
  a?.mode === b?.mode && a?.oid === b?.oid;

/** Throws `Keep` unless every folder above `path` is a real one, or missing with nothing in its place. */
async function checkParents(root: string, path: string): Promise<void> {
  const parts = path.split("/").slice(0, -1);
  let at = root;
  for (const part of parts) {
    at = join(at, part);
    const stats = await statOf(at);
    if (!stats) return;
    // Following a link here could write or delete outside the repo
    if (!stats.isDirectory())
      throw new Keep(`${relative(root, at)} is not a folder any more`);
  }
}

/** Removes the folders above `path` that are empty now, up to the root or one that holds `cwd`. */
async function removeEmptied(
  root: string,
  path: string,
  cwd: string,
): Promise<void> {
  for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) {
    const full = join(root, dir);
    if (`${cwd}${sep}`.startsWith(`${full}${sep}`)) return;
    try {
      await rmdir(full);
    } catch {
      // Not empty, or not ours to remove: either way the folders above stay too
      return;
    }
  }
}

async function put(
  store: SnapshotStore,
  target: string,
  state: FileState,
  check: () => Promise<void>,
): Promise<void> {
  const blob = await store.blob(state.oid);
  await mkdir(dirname(target), { recursive: true });
  const temp = join(dirname(target), `.skyr-rewind-${randomUUID()}`);
  try {
    if (state.mode === "120000") await symlink(blob, temp);
    else {
      const old = await statOf(target);
      await writeFile(temp, blob, {
        flag: "wx",
        mode: state.mode === "100755" ? 0o777 : 0o666,
      });
      if (old?.isFile()) {
        const plain = old.mode & 0o666;
        // Executable for whoever may read it, as git does
        const execute = state.mode === "100755" ? (plain & 0o444) >> 2 : 0;
        await chmod(temp, plain | execute);
      }
    }
    await check();
    await rename(temp, target);
  } catch (error: unknown) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

/**
 * Takes each file back. One that is something else by now, or can't be replaced, is kept with
 * the reason, and the rest go on.
 * Folders this empties are removed, except those holding `cwd` (absolute, links resolved).
 * Throws before touching anything when the store lacks a file's content.
 */
export async function restoreFiles(
  store: SnapshotStore,
  returns: readonly FileReturn[],
  cwd: string,
): Promise<{ restored: string[]; kept: KeptFile[] }> {
  const needed = returns.flatMap(({ before }) => (before ? [before.oid] : []));
  const missing = await store.missing(needed);
  if (missing.length > 0)
    throw new Error(
      `the saved content of ${missing.length} of ${needed.length} files is gone; nothing was changed`,
    );
  const restored: string[] = [];
  const kept: KeptFile[] = [];
  // Deletes first: a file may stand where a folder has to come back, and the other way round
  const ordered = [...returns].sort(
    (a, b) => Number(a.before !== null) - Number(b.before !== null),
  );
  for (const { path, before, after, notBefore } of ordered) {
    const target = join(store.root, path);
    const check = async () => {
      await checkParents(store.root, path);
      const now = await stateAt(target);
      if (now === "other") throw new Keep("something else is in its place");
      if (!same(now, after)) throw new Keep("it changed just now");
    };
    try {
      if (path.includes("\ufffd")) throw new Keep("its name is not UTF-8");
      await check();
      if (before) await put(store, target, before, check);
      else {
        if (notBefore !== undefined) {
          const born = (await statOf(target))?.birthtimeMs ?? 0;
          if (born === 0)
            throw new Keep(
              "its age is unknown, so it may have been moved here",
            );
          if (born < notBefore)
            throw new Keep("it is older than the work, so it was moved here");
        }
        await unlink(target);
        await removeEmptied(store.root, path, cwd);
      }
      restored.push(path);
    } catch (error: unknown) {
      const why =
        error instanceof Keep
          ? error.message
          : `can't change it (${errnoOf(error) ?? String(error)})`;
      kept.push({ path, why });
    }
  }
  return { restored, kept };
}
