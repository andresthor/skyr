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
  readdir,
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
import { sameState, TEMP_PREFIX } from "./snapshots.js";

/** One file to take from `after`, which must be what is on disk, back to `before`. */
export interface FileReturn {
  path: string;
  before: FileState | null;
  after: FileState | null;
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

/** `stateAt` for `path` in `root`; also "other" where it can't be reached or read. */
export async function stateIn(
  root: string,
  path: string,
): Promise<FileState | null | "other"> {
  try {
    await checkParents(root, path);
    return await stateAt(join(root, path));
  } catch {
    return "other";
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
  const temp = join(dirname(target), `${TEMP_PREFIX}${randomUUID()}`);
  try {
    if (state.mode === "120000") await symlink(blob, temp);
    else {
      const old = await statOf(target);
      await writeFile(temp, blob, {
        flag: "wx",
        // Never more open than the file it replaces
        mode: (state.mode === "100755" ? 0o777 : 0o666) & (old?.mode ?? 0o777),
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

/** Whether the folder at `dir` holds anything but `files`, or `cwd`, so that it can't go away. */
async function holdsMore(
  dir: string,
  files: ReadonlySet<string>,
  cwd: string,
): Promise<boolean> {
  if (`${cwd}${sep}`.startsWith(`${dir}${sep}`)) return true;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (await holdsMore(path, files, cwd)) return true;
    } else if (!files.has(path)) return true;
  }
  return false;
}

/**
 * Takes each file back. One that is something else by now, or can't be replaced, is kept with
 * the reason. The others still get their content back, but then none is deleted.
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
  const take = async ({ path, before, after }: FileReturn) => {
    const target = join(store.root, path);
    const check = async () => {
      await checkParents(store.root, path);
      const now = await stateAt(target);
      if (now === "other") throw new Keep("something else is in its place");
      if (!sameState(now, after)) throw new Keep("it changed just now");
    };
    try {
      if (path.includes("\ufffd")) throw new Keep("its name is not UTF-8");
      await check();
      if (before) await put(store, target, before, check);
      else {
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
  };

  const deletes = returns.filter(({ before }) => before === null);
  const puts = returns.filter(({ before }) => before !== null);
  // Where a file and a folder traded places, the delete has to make room
  const blocked = ({ path }: FileReturn) =>
    deletes.some(
      ({ path: gone }) =>
        gone.startsWith(`${path}/`) || path.startsWith(`${gone}/`),
    );
  for (const file of puts) if (!blocked(file)) await take(file);
  const going = new Set(deletes.map(({ path }) => join(store.root, path)));
  for (const { path } of puts.filter(blocked)) {
    const target = join(store.root, path);
    const stats = await statOf(target).catch(() => undefined);
    if (stats?.isDirectory() && (await holdsMore(target, going, cwd)))
      kept.push({ path, why: "a folder with other files is in its place" });
  }
  if (kept.length > 0)
    for (const { path } of [...deletes, ...puts.filter(blocked)]) {
      if (!kept.some((file) => file.path === path))
        kept.push({ path, why: "another file could not go back first" });
    }
  else {
    for (const file of deletes) await take(file);
    for (const file of puts) if (blocked(file)) await take(file);
  }
  return { restored, kept };
}
