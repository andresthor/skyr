import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, vi } from "vitest";
import {
  type FileChange,
  openSnapshots,
  type Snapshot,
  type SnapshotStore,
} from "../src/rewind/snapshots.js";

// Not session.ts's helpers of the same names: that file loads all of Pi, which none of this needs

/** A temp directory with its links resolved, removed when the test ends. */
export function scratchDir(name: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `skyr-test-${name}`)));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    "git",
    [
      ...["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com"],
      ...args,
    ],
    { encoding: "utf8" },
  );

/** Makes `dir`, which holds `files` and maybe more, a repo with everything committed. */
export function commitAll(dir: string, files: Record<string, string>): void {
  put(dir, files);
  git(dir, "init", "-q");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "x");
}

/** A temp repo holding `seed.txt`, committed. */
export function gitRepo(name: string): string {
  const dir = scratchDir(name);
  commitAll(dir, { "seed.txt": "seed\n" });
  return dir;
}

/** Writes `files` under `root`, making folders as needed. */
export function put(root: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

export async function opened(
  agentDir: string,
  cwd: string,
  id?: string,
): Promise<SnapshotStore> {
  const store = await openSnapshots(agentDir, cwd, id);
  if (!store) throw new Error(`no store for ${cwd}`);
  return store;
}

export async function changesBetween(
  store: SnapshotStore,
  from: Snapshot,
  to: Snapshot,
): Promise<FileChange[]> {
  const [changes] = await store.changes([[from, to]]);
  expect(changes).toBeDefined();
  return changes ?? [];
}

/** The changed paths, sorted, each marked `+` new, `-` gone or `~` different. */
export async function diff(
  store: SnapshotStore,
  from: Snapshot,
  to: Snapshot,
): Promise<string[]> {
  return (await changesBetween(store, from, to))
    .map(({ path, before, after }) =>
      before ? (after ? `~${path}` : `-${path}`) : `+${path}`,
    )
    .sort();
}

/** Puts a `git` first on the PATH whose `add` hangs until it is stopped, or fails on `release`. */
export function hangingGit() {
  const bin = scratchDir("rewind-bin-");
  const pid = join(bin, "pid");
  const go = join(bin, "go");
  const real = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
case " $* " in
*" add --all "*)
  echo $$ > '${pid}'
  while [ ! -e '${go}' ]; do sleep 0.05; done
  echo 'fatal: no luck' >&2
  exit 128;;
esac
exec '${real}' "$@"
`,
  );
  chmodSync(join(bin, "git"), 0o755);
  vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
  onTestFinished(() => void vi.unstubAllEnvs());
  return {
    /** The process id of an `add` at work. */
    async started() {
      await vi.waitFor(() => expect(readFileSync(pid, "utf8")).toMatch(/\n/));
      return Number(readFileSync(pid, "utf8"));
    },
    release: () => writeFileSync(go, ""),
  };
}

export const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
