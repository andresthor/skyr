/**
 * Snapshots of a repo's files, kept in a git store of skyr's own under the agent dir. The repo's
 * `.git` is only read. Files are stored as raw bytes, whatever line-ending, LFS or other
 * conversion the repo asks git for, so what comes back is what was there.
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { errnoOf } from "../errno.js";

/** How long new sessions join a store, and how long an unused one is kept. */
const STORE_LIFE_MS = 14 * 24 * 60 * 60 * 1000;
const TAKE_LIMIT_MS = 5_000;
/** The first snapshot of a big repo hashes every file; it runs before anyone waits for it. */
const FIRST_LIMIT_MS = 60_000;

export interface Snapshot {
  /** Epoch milliseconds, from before the first file was read. */
  at: number;
  tree: string;
  /** Blob id of the list of paths that were on disk but ignored, or in a repo without a commit. */
  hidden: string;
  /** The repo's HEAD commit and newest stash; empty in a repo with neither. */
  head: string;
  /** Git could not read everything, so any path missing here may have been on disk. */
  partial?: true;
}

/** A file as a snapshot holds it: git's mode (`100644`, `100755`, `120000`, `160000`) and blob id. */
export interface FileState {
  mode: string;
  oid: string;
}

/**
 * What a snapshot says of a path: its file, `null` when nothing was there, or `unseen` when
 * something may have been: the path was ignored, in a nested repo, or git could not read it.
 */
export type Sight = FileState | null | "unseen";

/** `path` is relative to the root, `/`-separated. */
export interface FileChange {
  path: string;
  before: Sight;
  after: Sight;
}

interface FileLines {
  path: string;
  added: number;
  removed: number;
}

export interface SnapshotStore {
  /** Names the store, for `openSnapshots` to find it again. */
  id: string;
  /** The work tree's top folder, symlinks resolved. */
  root: string;
  /**
   * Saves every file git would list: tracked, or untracked and not ignored. Calls run one at a
   * time, in order. Throws when it takes over 5 s or git fails.
   */
  take(): Promise<Snapshot>;
  /** What differs between the two snapshots of each pair, in the order given. */
  changes(pairs: readonly [Snapshot, Snapshot][]): Promise<FileChange[][]>;
  /** Whether something ignored at `from` is gone at `to`: a file new at `to` may be what it was. */
  lostHidden(from: Snapshot, to: Snapshot): Promise<boolean>;
  /** The lines added and removed per path between the snapshots of each pair; 0 for a binary file. */
  lines(pairs: readonly [Snapshot, Snapshot][]): Promise<FileLines[][]>;
  /** Which of `oids` the store does not hold. */
  missing(oids: readonly string[]): Promise<string[]>;
  blob(oid: string): Promise<Buffer>;
}

interface GitCall {
  cwd: string;
  env?: Record<string, string>;
  input?: string | Buffer;
  signal?: AbortSignal;
  /** Exit codes other than 0 that are an answer, not a failure. */
  accept?: readonly number[];
}

function git(args: readonly string[], call: GitCall) {
  // An inherited GIT_DIR or GIT_INDEX_FILE would point these commands at the user's repo
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  return new Promise<{ stdout: Buffer; stderr: string }>((resolve, reject) => {
    const child = execFile(
      "git",
      args,
      {
        cwd: call.cwd,
        env: { ...env, LC_ALL: "C", ...call.env },
        encoding: "buffer",
        maxBuffer: Number.POSITIVE_INFINITY,
        ...(call.signal ? { signal: call.signal } : {}),
      },
      (error, stdout, stderrBytes) => {
        const stderr = stderrBytes.toString().trim();
        const code = error?.code;
        if (!error || (typeof code === "number" && call.accept?.includes(code)))
          return resolve({ stdout, stderr });
        const verb = args.find((arg) => /^[a-z]+(-[a-z]+)*$/.test(arg));
        reject(
          new Error(`git ${verb}: ${stderr || error.message}`, {
            cause: error,
          }),
        );
      },
    );
    // A git that ends before reading its input breaks the pipe; its exit code tells the story
    child.stdin?.on("error", () => {});
    child.stdin?.end(call.input ?? "");
  });
}

const textOf = ({ stdout }: { stdout: Buffer }) => stdout.toString().trim();

/** The records of git's `-z` output. */
const records = (out: Buffer) => out.toString().split("\0").filter(Boolean);

const LIST_IGNORED = [
  ...["ls-files", "--others", "--ignored", "--exclude-standard"],
  ...["--directory", "-z"],
];

const joined = (items: readonly string[]) =>
  items.map((item) => `${item}\0`).join("");

const readOr = async (path: string, fallback: string) => {
  try {
    return await readFile(path, "utf8");
  } catch (error: unknown) {
    if (errnoOf(error) === "ENOENT") return fallback;
    throw error;
  }
};

/** Everything skyr needs to know of the user's repo; undefined outside a git work tree. */
async function readRepo(cwd: string) {
  let lines: string[];
  try {
    const { stdout } = await git(
      [
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-path",
        "info/exclude",
      ],
      { cwd },
    );
    lines = stdout.toString().trimEnd().split("\n");
  } catch (error: unknown) {
    if (/not a git repository|must be run in a work tree/.test(String(error)))
      return undefined;
    throw error;
  }
  const [top = "", exclude = ""] = lines;
  const configured = await git(["config", "--type=path", "core.excludesFile"], {
    cwd,
    accept: [1],
  });
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const global =
    configured.stdout.toString().trimEnd() || join(xdg, "git", "ignore");
  // Later lines win, and git ranks the repo's own exclude file above the global one
  const excludes = [
    isAbsolute(global) ? await readOr(global, "") : "",
    await readOr(exclude, ""),
  ].join("\n");
  const listed = await git(
    [
      "ls-files",
      "--cached",
      "--ignored",
      "--exclude-standard",
      "-z",
      "--full-name",
      ":/",
    ],
    { cwd },
  );
  return {
    root: await realpath(top),
    excludes,
    trackedIgnored: records(listed.stdout),
  };
}

/** Deletes stores nobody used for `STORE_LIFE_MS`; a store's own mtime is its last use. */
async function sweep(base: string): Promise<void> {
  for (const name of await readdir(base)) {
    const dir = join(base, name);
    const used = await stat(dir).catch(() => undefined);
    if (used && Date.now() - used.mtimeMs > STORE_LIFE_MS)
      await rm(dir, { recursive: true, force: true });
  }
}

async function createStore(base: string, id: string): Promise<void> {
  // Built aside and renamed, so another session never opens half a store
  const building = await mkdtemp(join(base, "new-"));
  await git(
    ["init", "-q", "--bare", "--object-format=sha1", "--template=", building],
    { cwd: base, env: { GIT_CONFIG_GLOBAL: "/dev/null" } },
  );
  await mkdir(join(building, "info"), { recursive: true });
  await writeFile(
    join(building, "info", "attributes"),
    "* -text -filter -ident -working-tree-encoding\n",
  );
  await rename(building, join(base, id));
}

/** The store to use: `wanted` if it still exists, else the root's newest young one, else a new one. */
async function findStore(
  base: string,
  root: string,
  wanted: string | undefined,
): Promise<string> {
  const names = await readdir(base);
  const key = createHash("sha256").update(root).digest("hex").slice(0, 16);
  const born = (name: string) => Number(name.slice(key.length + 1));
  const ours = names.filter((name) => name.startsWith(`${key}-`));
  if (wanted !== undefined && ours.includes(wanted)) return wanted;
  const [newest] = ours.sort((a, b) => born(b) - born(a));
  if (newest !== undefined && Date.now() - born(newest) < STORE_LIFE_MS)
    return newest;
  const id = `${key}-${Date.now()}`;
  await createStore(base, id);
  return id;
}

/** Starts this session's index from the store's latest, so unchanged files are not hashed again. */
async function seedIndex(store: string, index: string): Promise<void> {
  let latest: { path: string; mtimeMs: number } | undefined;
  for (const name of await readdir(store)) {
    if (!name.endsWith(".index")) continue;
    const path = join(store, name);
    const { mtimeMs } = await stat(path);
    if (!latest || mtimeMs > latest.mtimeMs) latest = { path, mtimeMs };
  }
  if (!latest) return;
  await copyFile(latest.path, index);
  // Git compares a file by content when it is no older than the index; a fresh mtime on the copy
  // would hide an edit made in the same instant as the original was written
  const seconds = Math.floor(latest.mtimeMs / 1000);
  await utimes(index, seconds, seconds);
}

/**
 * Opens the snapshot store for the repo around `cwd`, under `<agentDir>/skyr/rewind`, and deletes
 * stores nobody used for 14 days. `id` asks for the store an earlier session recorded; when that
 * one is gone, or belongs to another repo or worktree, the returned `id` differs. The first store
 * of a big repo can take up to a minute to open. Undefined outside a git work tree: there, no
 * `.gitignore` says what must not be copied. Throws when git or the agent dir fails.
 */
export async function openSnapshots(
  agentDir: string,
  cwd: string,
  id?: string,
): Promise<SnapshotStore | undefined> {
  const repo = await readRepo(cwd);
  if (!repo) return undefined;
  const { root } = repo;
  const base = join(agentDir, "skyr", "rewind");
  await mkdir(base, { recursive: true, mode: 0o700 });
  await chmod(base, 0o700);
  await sweep(base);
  const storeId = await findStore(base, root, id);
  const store = join(base, storeId);
  await utimes(store, new Date(), new Date());

  const session = randomUUID();
  const index = join(store, `${session}.index`);
  const excludes = join(store, `${session}.exclude`);
  const baseInRoot = relative(root, await realpath(base));
  const ownRule =
    baseInRoot.startsWith("..") || isAbsolute(baseInRoot)
      ? ""
      : `\n/${baseInRoot.split(sep).join("/")}/\n`;
  await writeFile(excludes, repo.excludes + ownRule);
  await seedIndex(store, index);

  const run = (
    args: readonly string[],
    call: Omit<GitCall, "cwd" | "env"> = {},
  ) =>
    git(
      [
        ...["core.bare=false", "core.autocrlf=false", "core.fsmonitor=false"],
        ...["core.compression=1", "gc.auto=0"],
        `core.excludesFile=${excludes}`,
      ]
        .flatMap((setting) => ["-c", setting])
        .concat(args),
      {
        ...call,
        cwd: root,
        env: {
          GIT_DIR: store,
          GIT_WORK_TREE: root,
          GIT_INDEX_FILE: index,
          // Else looking at a submodule rewrites its index, which is in the repo's own .git
          GIT_OPTIONAL_LOCKS: "0",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      },
    );

  // `add --all` skips an ignored file even where the user's repo tracks it
  if (repo.trackedIgnored.length > 0)
    await run(["update-index", "--add", "--remove", "-z", "--stdin"], {
      input: joined(repo.trackedIgnored),
    });

  /**
   * Brings the index up to date with the files. `complete` is whether git could read them all;
   * `unborn` lists nested repos without a commit, which git can't record.
   */
  async function addAll(signal: AbortSignal) {
    const { stderr } = await run(["add", "--all", "--ignore-errors"], {
      signal,
      accept: [1],
    });
    const unborn: string[] = [];
    let complete = true;
    for (const line of stderr.split("\n")) {
      const [, path] =
        /^error: '(.+)\/' does not have a commit checked out$/.exec(line) ?? [];
      if (path !== undefined) unborn.push(path);
      else if (line && !/^(warning: adding embedded|hint:)/.test(line))
        complete = false;
    }
    // Git leaves what it knew of the folder's files as it was, blind to any later change
    if (unborn.length > 0)
      await run(
        ["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ...unborn],
        {
          signal,
        },
      );
    return { complete, unborn };
  }
  await addAll(AbortSignal.timeout(FIRST_LIMIT_MS));

  let hidden: { paths: Buffer; oid: string } | undefined;
  async function take(): Promise<Snapshot> {
    const at = Date.now();
    const signal = AbortSignal.timeout(TAKE_LIMIT_MS);
    try {
      const { complete, unborn } = await addAll(signal);
      const [tree, ignored, head] = await Promise.all([
        run(["write-tree"], { signal }),
        run(LIST_IGNORED, { signal }),
        git(["rev-parse", "--revs-only", "HEAD", "refs/stash"], {
          cwd: root,
          signal,
        }),
      ]);
      const paths = Buffer.concat([
        ignored.stdout,
        Buffer.from(joined(unborn.map((path) => `${path}/`))),
      ]);
      if (!hidden?.paths.equals(paths)) {
        const saved = await run(["hash-object", "-w", "--stdin"], {
          signal,
          input: paths,
        });
        hidden = { paths, oid: textOf(saved) };
      }
      const now = new Date();
      await utimes(store, now, now);
      return {
        at,
        tree: textOf(tree),
        hidden: hidden.oid,
        head: textOf(head).replace("\n", " "),
        ...(complete ? {} : { partial: true as const }),
      };
    } catch (error: unknown) {
      if (!signal.aborted) throw error;
      throw new Error(
        `saving the files of ${root} took over ${TAKE_LIMIT_MS / 1000} s`,
        { cause: error },
      );
    }
  }

  const compare = async (
    format: "--raw" | "--numstat",
    pairs: readonly [Snapshot, Snapshot][],
  ) =>
    (
      await run(["diff-tree", "--stdin", "-r", "-z", "--no-renames", format], {
        input: pairs.map(([a, b]) => `${a.tree} ${b.tree}\n`).join(""),
      })
    ).stdout;

  const blob = async (oid: string) =>
    (await run(["cat-file", "blob", oid])).stdout;

  /** Tells the paths a snapshot lacks but may have been on disk, given the changes to or from it. */
  async function hiddenIn(
    { hidden, partial }: Snapshot,
    changes: readonly FileChange[],
    side: "before" | "after",
  ): Promise<(path: string) => boolean> {
    if (partial) return () => true;
    if (changes.every((change) => change[side] !== null)) return () => false;
    // A nested repo is one entry of its own; where it stays one, its files never show up here
    const nested = changes.filter(({ [side]: at }) => isNested(at));
    const names = new Set([
      ...records(await blob(hidden)),
      ...nested.map(({ path }) => `${path}/`),
    ]);
    return (path) => {
      if (names.has(path)) return true;
      // An ignored folder is listed as itself with a slash, without what is in it
      for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1))
        if (names.has(path.slice(0, i + 1))) return true;
      return false;
    };
  }

  let last: Promise<unknown> = Promise.resolve();
  return {
    id: storeId,
    root,
    take() {
      const mine = last.then(take, take);
      last = mine;
      return mine;
    },
    async changes(pairs) {
      const found = byPair(await compare("--raw", pairs), pairs, readChange);
      return Promise.all(
        found.map(async (changes, i) => {
          const [from, to] = pairs[i] as [Snapshot, Snapshot];
          const hidBefore = await hiddenIn(from, changes, "before");
          const hidAfter = await hiddenIn(to, changes, "after");
          return changes.map(({ path, before, after }) => ({
            path,
            before: before ?? (hidBefore(path) ? "unseen" : null),
            after: after ?? (hidAfter(path) ? "unseen" : null),
          }));
        }),
      );
    },
    async lostHidden(from, to) {
      if (from.hidden === to.hidden) return false;
      const left = new Set(records(await blob(to.hidden)));
      return records(await blob(from.hidden)).some((path) => !left.has(path));
    },
    lines: async (pairs) =>
      byPair(await compare("--numstat", pairs), pairs, (record) => {
        const [added = "", removed = "", ...path] = record.split("\t");
        return {
          path: path.join("\t"),
          added: Number(added) || 0,
          removed: Number(removed) || 0,
        };
      }),
    async missing(oids) {
      const { stdout } = await run(["cat-file", "--batch-check"], {
        input: oids.map((oid) => `${oid}\n`).join(""),
      });
      return stdout
        .toString()
        .split("\n")
        .filter((line) => line.endsWith(" missing"))
        .map((line) => line.slice(0, -" missing".length));
    },
    blob,
  };
}

/** A repo inside the repo, which git stores as a commit id and not as its files. */
export const isNested = (at: Sight): boolean =>
  at !== null && at !== "unseen" && at.mode === "160000";

const stateOf = (mode: string, oid: string): FileState | null =>
  mode === "000000" ? null : { mode, oid };

/** One `--raw` record; its path is the field after it. */
function readChange(record: string, next: () => string): FileChange {
  const [before = "", after = "", oldOid = "", newOid = ""] = record
    .slice(1)
    .split(" ");
  return {
    path: next(),
    before: stateOf(before, oldOid),
    after: stateOf(after, newOid),
  };
}

/**
 * Splits what `diff-tree --stdin -z` prints by pair. `read` is handed each record, and a way to
 * take the field after it.
 */
function byPair<T>(
  out: Buffer,
  pairs: readonly [Snapshot, Snapshot][],
  read: (record: string, next: () => string) => T,
): T[][] {
  const found = new Map<string, T[]>();
  let current: T[] = [];
  const fields = out.toString().split("\0");
  for (let i = 0; i < fields.length; i++) {
    // The line naming a pair ends in a newline, not a NUL, so the next record carries it, along
    // with those of any pairs before it that had no changes
    const lines = (fields[i] ?? "").split("\n");
    const record = lines.pop() ?? "";
    for (const pair of lines) {
      current = [];
      found.set(pair, current);
    }
    if (!record) continue;
    current.push(read(record, () => fields[++i] ?? ""));
  }
  return pairs.map(([a, b]) => found.get(`${a.tree} ${b.tree}`) ?? []);
}
