/**
 * Snapshots of a repo's files, kept in a git store of skyr's own under the agent dir. The repo's
 * `.git` is only read. Files are stored as raw bytes, whatever line-ending, LFS or other
 * conversion the repo asks git for, so what comes back is what was there.
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  appendFile,
  chmod,
  copyFile,
  lstat,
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
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { errnoOf } from "../errno.js";

/** Starts the name of a file that is still being put back. */
export const TEMP_PREFIX = ".skyr-rewind-";

/** How long new sessions join a store, and how long an unused one is kept. */
const STORE_LIFE_MS = 14 * 24 * 60 * 60 * 1000;
const TAKE_LIMIT_MS = 5_000;
const TEXT_LIMIT = 4 * 1024 * 1024;
const UNFINISHED_AGE_MS = 60 * 60 * 1000;
/** How long a repo whose first look took too long is left alone. */
const SLOW_RETRY_MS = 24 * 60 * 60 * 1000;
/** The first snapshot of a big repo hashes every file; it runs before anyone waits for it. */
const FIRST_LIMIT_MS = 60_000;

export interface Snapshot {
  /** Epoch milliseconds, from before the first file was read. */
  at: number;
  tree: string;
  /** Blob id of the list of paths that were on disk but ignored, or in a repo without a commit. */
  hidden: string;
  /** The repo's HEAD commit and every stash; empty in a repo with neither. */
  head: string;
  /** Like `head`, of each folder that became a repo once files in it were saved; absent without any. */
  inner?: Record<string, string>;
  /** Git could not read everything, so any path missing here may have been on disk. */
  partial?: true;
}

/** A file as a snapshot holds it: git's mode (`100644`, `100755`, `120000`) and blob id. */
export interface FileState {
  mode: string;
  oid: string;
}

/**
 * What a snapshot says of a path: its file, `null` when nothing was there, or `unseen` when
 * something may have been: the path was ignored, in a nested repo, or git could not read it.
 */
export type Sight = FileState | null | "unseen";

export const sameState = (a: Sight, b: Sight): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a !== "unseen" &&
    b !== "unseen" &&
    a.mode === b.mode &&
    a.oid === b.oid);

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
  /**
   * A snapshot like `take`'s that later ones know nothing of. What `take` sees for a moment can
   * last: it stops saving a tracked file that is ignored and gone just then, and a folder that is
   * a repo just then.
   */
  peek(): Promise<Snapshot>;
  /** What differs between the two snapshots of each pair, in the order given. */
  changes(pairs: readonly [Snapshot, Snapshot][]): Promise<FileChange[][]>;
  /**
   * Whether something ignored at `from` is neither ignored at `to` nor on disk: what a file holds
   * at `to` may be what that was.
   */
  lostHidden(from: Snapshot, to: Snapshot): Promise<boolean>;
  /** The lines added and removed per path between the snapshots of each pair; 0 for a binary file. */
  lines(pairs: readonly [Snapshot, Snapshot][]): Promise<FileLines[][]>;
  /**
   * Git's unified diff of the file at `path`, taken literally, with 3 lines of context; "" when it
   * is the same in both. A file that became a link, or back, gives two diffs. Throws when it
   * takes over 5 s or is over 4 MiB.
   */
  patch(from: Snapshot, to: Snapshot, path: string): Promise<string>;
  /** Which of `oids` the store does not hold. */
  missing(oids: readonly string[]): Promise<string[]>;
  blob(oid: string): Promise<Buffer>;
  /** The contents of `oids`, empty for a binary one, without those over 4 MiB or not in the store. */
  texts(oids: readonly string[]): Promise<Map<string, string>>;
  /** Every file version in the stashes of the repo and of `inner`, with its text as `texts` has it. */
  stashed(
    inner?: Snapshot["inner"],
  ): Promise<{ path: string; oid: string; text?: string }[]>;
  /** The blob ids of all files in `snapshot`, but for what a cut-off restore left half done. */
  contents(snapshot: Snapshot): Promise<Set<string>>;
  /** Whether `snapshot` could not have held `path`: ignored, in a nested repo or unreadable. */
  hides(snapshot: Snapshot, path: string): Promise<boolean>;
  /** Stops whatever git is doing and leaves one index behind for the next session. */
  close(): Promise<void>;
}

interface GitCall {
  cwd: string;
  env?: Record<string, string>;
  input?: string | Buffer;
  signal?: AbortSignal;
  /** The most it may print, in bytes; it is stopped there and fails. */
  most?: number;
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
        // A repo's config can name a command as the remote to fetch missing objects from
        env: { ...env, LC_ALL: "C", GIT_ALLOW_PROTOCOL: "none", ...call.env },
        encoding: "buffer",
        maxBuffer: call.most ?? Number.POSITIVE_INFINITY,
        ...(call.signal ? { signal: call.signal } : {}),
      },
      (error, stdout, stderrBytes) => {
        const stderr = stderrBytes.toString().trim();
        const code = error?.code;
        if (!error || (typeof code === "number" && call.accept?.includes(code)))
          return resolve({ stdout, stderr });
        const verb = args.find((arg) => /^[a-z]+(-[a-z]+)*$/.test(arg));
        const fail = () =>
          reject(
            new Error(`git ${verb}: ${stderr || error.message}`, {
              cause: error,
            }),
          );
        // An aborted git may still be finishing a write to its index
        if (child.pid && child.exitCode === null && child.signalCode === null)
          child.once("exit", fail);
        else fail();
      },
    );
    // A git that ends before reading its input breaks the pipe; its exit code tells the story
    child.stdin?.on("error", () => {});
    child.stdin?.end(call.input ?? "");
  });
}

/** Outranks the repo's own: files are saved as raw bytes, and git judges itself what is binary. */
const ATTRIBUTES = "* -text -filter -ident -working-tree-encoding !diff\n";

const textOf = ({ stdout }: { stdout: Buffer }) => stdout.toString().trim();

/** The records of git's `-z` output. */
const records = (out: Buffer) => out.toString().split("\0").filter(Boolean);

/** In the user's repo, whose config may name a monitor to run. */
const LIST_FILES = ["-c", "core.fsmonitor=false", "ls-files", "--cached", "-z"];

/** What the user's repo tracks although ignored. */
async function trackedIgnored(cwd: string, signal: AbortSignal) {
  const list = async (args: readonly string[], input?: string) =>
    records(
      (
        await git(args, {
          cwd,
          signal,
          accept: args[0] === "check-ignore" ? [1] : [],
          ...(input === undefined ? {} : { input }),
        })
      ).stdout,
    );
  try {
    return await list([...LIST_FILES, "--ignored", "--exclude-standard"]);
  } catch (error: unknown) {
    if (signal.aborted) throw error;
    // It wants the `.gitignore` of folders that a sparse clone never fetched
    const tracked = await list([...LIST_FILES, "-t"]);
    const here = tracked.filter((entry) => !entry.startsWith("S "));
    return list(
      ["check-ignore", "--no-index", "--stdin", "-z"],
      joined(here.map((entry) => entry.slice(2))),
    );
  }
}

const LIST_STASHES = [
  ...["-c", "log.showSignature=false", "stash", "list", "--format=%H"],
];

const LIST_STASH_PARENTS = [
  ...["-c", "log.showSignature=false", "stash", "list", "--format=%H %P"],
];

const RAW_STASHES = [
  ...["-c", "log.showSignature=false", "stash", "list", "--raw", "--no-abbrev"],
  ...["--no-renames", "-z", "--format="],
];

const LIST_KNOWN_IGNORED = [
  ...["ls-files", "--cached", "--ignored", "--exclude-standard", "-z"],
];

const LIST_IGNORED = [
  ...["ls-files", "--others", "--ignored", "--exclude-standard"],
  ...["--directory", "-z"],
];

/** Adds every folder on the way to `paths` to `folders`, but for the root. */
function addFolders(folders: Set<string>, paths: readonly string[]): void {
  for (const path of paths) {
    let end = path.lastIndexOf("/");
    while (end > 0 && !folders.has(path.slice(0, end))) {
      folders.add(path.slice(0, end));
      end = path.lastIndexOf("/", end - 1);
    }
  }
}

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
async function readRepo(cwd: string, signal: AbortSignal) {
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
      { cwd, signal },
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
    signal,
    accept: [1],
  });
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const global =
    configured.stdout.toString().trimEnd() || join(xdg, "git", "ignore");
  // Later lines win, and git ranks the repo's own exclude file above the global one
  const excludes = [
    isAbsolute(global) ? await readOr(global, "") : "",
    await readOr(exclude, ""),
    // Rules are added below, and the file may not end its last line
    "",
  ].join("\n");
  return {
    root: await realpath(top),
    excludes,
    trackedIgnored: await trackedIgnored(top, signal),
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

/** Removes what a git stopped halfway left in the store; a younger file may be another session's. */
async function sweepUnfinished(store: string): Promise<void> {
  const objects = join(store, "objects");
  for (const name of await readdir(objects, { recursive: true })) {
    if (!/(^|\/)tmp_[^/]*$/.test(name)) continue;
    const path = join(objects, name);
    const made = await stat(path).catch(() => undefined);
    if (made && Date.now() - made.mtimeMs > UNFINISHED_AGE_MS)
      await rm(path, { force: true });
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
  await writeFile(join(building, "info", "attributes"), ATTRIBUTES);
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
    const mtimeMs = (await stat(path).catch(() => undefined))?.mtimeMs;
    if (mtimeMs !== undefined && mtimeMs > (latest?.mtimeMs ?? 0))
      latest = { path, mtimeMs };
  }
  if (!latest) return;
  try {
    await copyIndex(latest.path, index);
  } catch (error: unknown) {
    // Another session that just ended renamed it; all files are hashed again then
    if (errnoOf(error) !== "ENOENT") throw error;
  }
}

async function copyIndex(from: string, to: string): Promise<void> {
  const { mtimeMs } = await stat(from);
  await copyFile(from, to);
  // Git compares a file by content when it is no older than the index; a fresh mtime on the copy
  // would hide an edit made in the same instant as the original was written
  const seconds = Math.floor(mtimeMs / 1000);
  await utimes(to, seconds, seconds);
}

/** What git goes by when it looks at the files. */
interface View {
  index: string;
  excludes: string;
  /** The nested repos that `excludes` names. */
  nested: Set<string>;
  /** Every folder that held a saved file; one of them may become a repo and stash them all. */
  folders: Set<string>;
}

/** Whether the store `id` still exists, and with it what it saved. */
export const isKept = async (agentDir: string, id: string): Promise<boolean> =>
  (await stat(join(agentDir, "skyr", "rewind", id)).catch(() => undefined)) !==
  undefined;

/** The first look at a repo took too long, now or (`known`) less than a day ago. */
export class TooBigError extends Error {
  constructor(readonly known: boolean) {
    super(
      "the first look at this repo took over a minute; skyr tries again after a day",
    );
  }
}

/**
 * Opens the snapshot store for the repo around `cwd`, under `<agentDir>/skyr/rewind`, and deletes
 * stores nobody used for 14 days. `id` asks for the store an earlier session recorded; when that
 * one is gone, or belongs to another repo or worktree, the returned `id` differs. The first store
 * of a big repo can take up to a minute to open. Undefined outside a git work tree: there, no
 * `.gitignore` says what must not be copied. Throws when git or the agent dir fails, or `signal`
 * aborts. A repo that proved too big throws `TooBigError` at once for a day.
 */
export async function openSnapshots(
  agentDir: string,
  cwd: string,
  id?: string,
  signal: AbortSignal = new AbortController().signal,
): Promise<SnapshotStore | undefined> {
  const repo = await readRepo(cwd, signal);
  if (!repo) return undefined;
  const { root } = repo;
  const base = join(agentDir, "skyr", "rewind");
  await mkdir(base, { recursive: true, mode: 0o700 });
  await chmod(base, 0o700);
  await sweep(base);
  const storeId = await findStore(base, root, id);
  const store = join(base, storeId);
  await utimes(store, new Date(), new Date());
  const slow = join(store, "slow");
  const slowSince = await stat(slow).catch(() => undefined);
  if (slowSince && Date.now() - slowSince.mtimeMs < SLOW_RETRY_MS)
    throw new TooBigError(true);
  await sweepUnfinished(store);
  const attributes = join(store, "info", "attributes");
  if ((await readOr(attributes, "")) !== ATTRIBUTES) {
    // In one step, as another session's git may be reading it
    const next = `${attributes}.${randomUUID()}`;
    await writeFile(next, ATTRIBUTES);
    await rename(next, attributes);
  }

  const session = randomUUID();
  const own: View = {
    index: join(store, `${session}.index`),
    excludes: join(store, `${session}.exclude`),
    nested: new Set(),
    folders: new Set(),
  };
  const baseInRoot = relative(root, await realpath(base));
  const ownRule =
    baseInRoot.startsWith("..") || isAbsolute(baseInRoot)
      ? ""
      : `\n/${baseInRoot.split(sep).join("/")}/\n`;
  await writeFile(own.excludes, repo.excludes + ownRule);
  await seedIndex(store, own.index);

  const closing = new AbortController();
  const run = (
    args: readonly string[],
    call: Omit<GitCall, "cwd" | "env"> = {},
    { index, excludes }: View = own,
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
        signal: AbortSignal.any(
          [call.signal, signal, closing.signal].filter((s) => s !== undefined),
        ),
        cwd: root,
        env: {
          GIT_DIR: store,
          GIT_WORK_TREE: root,
          GIT_INDEX_FILE: index,
          // Else looking at a submodule rewrites its index, which is in the repo's own .git
          GIT_OPTIONAL_LOCKS: "0",
          GIT_LITERAL_PATHSPECS: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      },
    );

  const forget = async (
    paths: readonly string[],
    limit: AbortSignal,
    view: View,
  ) => {
    if (paths.length === 0) return;
    await run(
      [
        ...["rm", "-r", "-f", "-q", "--cached", "--ignore-unmatch"],
        ...["--pathspec-from-file=-", "--pathspec-file-nul"],
      ],
      { signal: limit, input: joined(paths) },
      view,
    );
  };

  /**
   * Brings the index up to date with the files. `hidden` are paths on disk that git could not
   * save, folders with a slash; `complete` is false when it could not name them all.
   */
  async function addAll(limit: AbortSignal, view: View = own) {
    // Git goes on saving a file it knows after a `.gitignore` names it; a secret must not be
    const ignored = await run(LIST_KNOWN_IGNORED, { signal: limit }, view);
    const tracked = new Set(repo?.trackedIgnored);
    await forget(
      records(ignored.stdout).filter((path) => !tracked.has(path)),
      limit,
      view,
    );
    const add = () =>
      run(
        ["add", "--all", "--ignore-errors"],
        { signal: limit, accept: [1] },
        view,
      );
    // A file that goes away while git looks at it can fail the whole command
    const { stderr } = await add().catch((error: unknown) => {
      if (limit.aborted || signal.aborted || closing.signal.aborted)
        throw error;
      return add();
    });
    const { complete, hidden, nested } = readComplaints(stderr);
    const entries = await run(
      ["ls-files", "--stage", "-z"],
      { signal: limit },
      view,
    );
    const files: string[] = [];
    for (const entry of records(entries.stdout)) {
      const path = entry.slice(entry.indexOf("\t") + 1);
      (entry.startsWith("160000 ") ? nested : files).push(path);
    }
    addFolders(view.folders, files);
    // Git would run a nested repo's own commands to look inside, so it is told not to
    const found = nested.filter((path) => !view.nested.has(path));
    if (found.length > 0)
      await appendFile(
        view.excludes,
        found.map((p) => `/${p.replace(/[\\*?[\]]/g, "\\$&")}/\n`).join(""),
      );
    for (const path of found) view.nested.add(path);
    // What git knew of these would stay as it was, blind to any later change
    await forget([...hidden, ...nested], limit, view);
    // A `.gitignore` that lets folders back in outranks the line above, so git may not list them
    return {
      complete,
      hidden: [...hidden, ...nested.map((path) => `${path}/`)],
    };
  }

  const giveUp = async () => {
    closing.abort();
    await rm(own.index, { force: true });
    await rm(own.excludes, { force: true });
  };
  const first = AbortSignal.timeout(FIRST_LIMIT_MS);
  try {
    // `add --all` skips an ignored file even where the user's repo tracks it
    if (repo.trackedIgnored.length > 0)
      await run(["update-index", "--add", "--remove", "-z", "--stdin"], {
        input: joined(repo.trackedIgnored),
      });
    await addAll(first);
  } catch (error: unknown) {
    await giveUp();
    if (!first.aborted) throw error;
    await writeFile(slow, "");
    throw new TooBigError(false);
  }

  /** Says where HEAD and the stashes of the repo in `dir` are; throws where git finds none. */
  async function headOf(
    dir: string,
    limit: AbortSignal,
    env: Record<string, string> = {},
  ) {
    const read = (args: readonly string[]) =>
      git(args, { cwd: dir, env, signal: limit });
    const [commit, stashes] = await Promise.all([
      read(["rev-parse", "--revs-only", "HEAD"]),
      read(LIST_STASHES),
    ]);
    return createHash("sha256")
      .update(`${textOf(commit)}\n${textOf(stashes)}`)
      .digest("hex");
  }

  /** `headOf` each of `folders` that is a repo by now. */
  async function innerHeads(folders: Set<string>, limit: AbortSignal) {
    // Not async: in a big repo thousands of such calls take ten times as long
    const waiting = [...folders].filter((folder) =>
      existsSync(join(root, folder, ".git")),
    );
    // Else a `.git` that is no repo would give the HEAD of the repo around it
    const env = { GIT_CEILING_DIRECTORIES: root };
    const heads: [string, string][] = [];
    const work = async () => {
      for (let dir = waiting.pop(); dir !== undefined; dir = waiting.pop()) {
        try {
          heads.push([dir, await headOf(join(root, dir), limit, env)]);
        } catch {
          // Not a repo, or not one git may use
          limit.throwIfAborted();
        }
      }
    };
    await Promise.all(Array.from({ length: 4 }, work));
    return Object.fromEntries(heads);
  }

  let hidden: { paths: Buffer; oid: string } | undefined;
  async function take(view: View): Promise<Snapshot> {
    const at = Date.now();
    const limit = AbortSignal.timeout(TAKE_LIMIT_MS);
    try {
      const { complete, hidden: unread } = await addAll(limit, view);
      const stop = AbortSignal.any([limit, closing.signal]);
      const [tree, ignored, head, inner] = await Promise.all([
        run(["write-tree"], { signal: limit }, view),
        run(LIST_IGNORED, { signal: limit }, view),
        headOf(root, stop),
        innerHeads(view.folders, stop),
      ]);
      const paths = Buffer.concat([
        ignored.stdout,
        Buffer.from(joined(unread)),
      ]);
      if (!hidden?.paths.equals(paths)) {
        const saved = await run(["hash-object", "-w", "--stdin"], {
          signal: limit,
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
        head,
        ...(Object.keys(inner).length > 0 ? { inner } : {}),
        ...(complete ? {} : { partial: true as const }),
      };
    } catch (error: unknown) {
      if (!limit.aborted) throw error;
      throw new Error(
        `saving the files of ${root} took over ${TAKE_LIMIT_MS / 1000} s`,
        { cause: error },
      );
    }
  }

  async function peek(): Promise<Snapshot> {
    // Not named as an index, so that no session starts from it
    const view: View = {
      index: join(store, `${session}.look`),
      excludes: join(store, `${session}.look.exclude`),
      nested: new Set(own.nested),
      folders: new Set(own.folders),
    };
    try {
      await copyIndex(own.index, view.index).catch((error: unknown) => {
        // Git writes none while there is nothing to save
        if (errnoOf(error) !== "ENOENT") throw error;
      });
      await copyFile(own.excludes, view.excludes);
      return await take(view);
    } finally {
      await rm(view.index, { force: true });
      await rm(view.excludes, { force: true });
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

  async function patch(from: Snapshot, to: Snapshot, path: string) {
    const limit = AbortSignal.timeout(TAKE_LIMIT_MS);
    try {
      const { stdout } = await run(
        [
          ...["diff-tree", "-p", "-r", "-U3", "--no-renames", "--no-color"],
          ...["--no-ext-diff", "--no-textconv", from.tree, to.tree, "--", path],
        ],
        { signal: limit, most: TEXT_LIMIT },
      );
      // A folder that had the file's name, or has it now, matches too; its files come after
      const sections = stdout.toString().split(/(?<=^|\n)(?=diff --git )/);
      const header = (section: string) => section.split("\n", 1)[0];
      return sections
        .filter((s) => header(s) === header(sections[0] ?? ""))
        .join("");
    } catch (error: unknown) {
      if (errnoOf(error) === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
        throw new Error("it is over 4 MB", { cause: error });
      if (!limit.aborted) throw error;
      throw new Error(`comparing ${path} took over ${TAKE_LIMIT_MS / 1000} s`, {
        cause: error,
      });
    }
  }

  const blob = async (oid: string) =>
    (await run(["cat-file", "blob", oid])).stdout;

  const sizes = async (oids: readonly string[], read: typeof run = run) =>
    (
      await read(["cat-file", "--batch-check"], {
        input: oids.map((oid) => `${oid}\n`).join(""),
      })
    ).stdout
      .toString()
      .trimEnd()
      .split("\n")
      .map((line) => line.split(" "));

  async function texts(oids: readonly string[], read: typeof run = run) {
    const small = (await sizes(oids, read)).filter(
      ([, type, size]) => type === "blob" && Number(size) <= TEXT_LIMIT,
    );
    const { stdout } = await read(["cat-file", "--batch"], {
      input: small.map(([oid]) => `${oid}\n`).join(""),
    });
    const found = new Map<string, string>();
    let at = 0;
    for (const [oid = "", , size] of small) {
      const start = stdout.indexOf("\n", at) + 1;
      const content = stdout.subarray(start, start + Number(size));
      found.set(oid, content.includes(0) ? "" : content.toString());
      at = start + Number(size) + 1;
    }
    return found;
  }

  type Stashed = Awaited<ReturnType<SnapshotStore["stashed"]>>;
  /** By folder, "" for the repo itself. */
  const stashes = new Map<
    string,
    { commits: string; files: Promise<Stashed> }
  >();
  async function stashedIn(folder: string): Promise<Stashed> {
    const signal = AbortSignal.any([
      closing.signal,
      AbortSignal.timeout(TAKE_LIMIT_MS),
    ]);
    const read: typeof run = (args, call = {}) =>
      git(args, { ...call, cwd: join(root, folder), signal });
    const commits = textOf(await read(LIST_STASH_PARENTS));
    let known = stashes.get(folder);
    // Kept also when it failed: a stash too big to read once would hold up every command
    if (known?.commits !== commits) {
      const files = readStashes(commits.split("\n"), read);
      known = { commits, files };
      stashes.set(folder, known);
    }
    const prefix = folder && `${folder}/`;
    return (await known.files).map((file) => ({
      ...file,
      path: `${prefix}${file.path}`,
    }));
  }

  async function readStashes(
    commits: readonly string[],
    read: typeof run,
  ): Promise<Stashed> {
    const listed: Buffer[] = [];
    if (commits[0]) listed.push((await read(RAW_STASHES)).stdout);
    // The third parent, where a stash has one, is a commit of its untracked files alone
    const untracked = commits.flatMap((line) => line.split(" ").slice(3));
    if (untracked.length > 0)
      listed.push(
        (
          await read(["diff-tree", "--stdin", "--root", "-r", "--raw", "-z"], {
            input: untracked.map((commit) => `${commit}\n`).join(""),
          })
        ).stdout,
      );
    const files: { path: string; oid: string }[] = [];
    const fields = listed.flatMap(records);
    for (const [i, field] of fields.entries()) {
      const oid = /:\d+ \d+ [0-9a-f]+ ([0-9a-f]{40}) [A-Z]$/.exec(field)?.[1];
      const path = fields[i + 1];
      if (oid && path !== undefined) files.push({ path, oid });
    }
    const found = await texts([...new Set(files.map(({ oid }) => oid))], read);
    return files.map((file) => {
      const text = found.get(file.oid);
      return { ...file, ...(text === undefined ? {} : { text }) };
    });
  }

  const hiddenLists = new Map<string, Promise<Set<string>>>();
  const listOf = (oid: string) => {
    let list = hiddenLists.get(oid);
    if (!list) {
      list = blob(oid).then((paths) => new Set(records(paths)));
      hiddenLists.set(oid, list);
    }
    return list;
  };

  async function hides({ hidden, partial }: Snapshot, path: string) {
    if (partial) return true;
    const names = await listOf(hidden);
    if (names.has(path)) return true;
    // An ignored folder is listed as itself with a slash, without what is in it
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1))
      if (names.has(path.slice(0, i + 1))) return true;
    return false;
  }

  let last: Promise<unknown> = Promise.resolve();
  const inTurn = (look: () => Promise<Snapshot>): Promise<Snapshot> => {
    const mine = last.then(look, look);
    last = mine;
    return mine;
  };
  return {
    id: storeId,
    root,
    take: () => inTurn(() => take(own)),
    peek: () => inTurn(peek),
    async changes(pairs) {
      const found = byPair(await compare("--raw", pairs), pairs, readChange);
      const sight = async (at: Snapshot, path: string, state: Sight) =>
        state ?? ((await hides(at, path)) ? "unseen" : null);
      const seen: FileChange[][] = [];
      for (const [i, [from, to]] of pairs.entries()) {
        const changes: FileChange[] = [];
        for (const { path, before, after } of found[i] ?? [])
          changes.push({
            path,
            before: await sight(from, path, before),
            after: await sight(to, path, after),
          });
        seen.push(changes);
      }
      return seen;
    },
    async lostHidden(from, to) {
      if (from.hidden === to.hidden) return false;
      const left = await listOf(to.hidden);
      for (const path of await listOf(from.hidden))
        if (
          !left.has(path) &&
          !(await lstat(join(root, path)).catch(() => undefined))
        )
          return true;
      return false;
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
    patch,
    async missing(oids) {
      const found = await sizes(oids);
      return found.flatMap(([oid, state]) =>
        oid && state === "missing" ? [oid] : [],
      );
    },
    blob,
    async contents({ tree }) {
      const { stdout } = await run(["ls-tree", "-r", "-z", tree]);
      const files = records(stdout).filter(
        (entry) =>
          !basename(entry.slice(entry.indexOf("\t") + 1)).startsWith(
            TEMP_PREFIX,
          ),
      );
      return new Set(files.map((entry) => entry.split(/[ \t]/, 3)[2] ?? ""));
    },
    texts: (oids) => texts(oids),
    stashed: async (inner = {}) =>
      (await Promise.all(["", ...Object.keys(inner)].map(stashedIn))).flat(),
    hides,
    async close() {
      closing.abort();
      await last.catch(() => undefined);
      await rm(own.excludes, { force: true });
      await rename(own.index, join(store, "seed.index")).catch(() => undefined);
    },
  };
}

/**
 * What `git add` could not save, by its own words (always English here). A line this does not
 * know makes the answer incomplete.
 */
function readComplaints(stderr: string) {
  const hidden: string[] = [];
  const nested: string[] = [];
  let complete = true;
  for (const line of stderr.split("\n")) {
    const path = (pattern: RegExp) => pattern.exec(line)?.[1];
    const unborn = path(/^error: '(.+)\/' does not have a commit checked out$/);
    const folder = path(/^warning: could not open directory '(.+\/)': /);
    const file =
      path(/^error: unable to index file '(.+)'$/) ??
      path(/^(?!error: |warning: |fatal: )(.+): Permission denied$/);
    if (unborn !== undefined) nested.push(unborn);
    else if (folder !== undefined) hidden.push(folder);
    else if (file !== undefined) hidden.push(file);
    // The first names a file the next line names again; the others are advice
    else if (
      line &&
      !/^(error: open\(|warning: adding embedded|hint:)/.test(line)
    )
      complete = false;
  }
  return { complete, hidden, nested };
}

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

/** The line that leads a pair's records. */
const PAIR = /^([0-9a-f]{40} [0-9a-f]{40})\n/;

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
    let record = fields[i] ?? "";
    for (
      let pair = PAIR.exec(record)?.[1];
      pair;
      pair = PAIR.exec(record)?.[1]
    ) {
      current = [];
      found.set(pair, current);
      record = record.slice(pair.length + 1);
    }
    if (!record) continue;
    current.push(read(record, () => fields[++i] ?? ""));
  }
  return pairs.map(([a, b]) => {
    const items = found.get(`${a.tree} ${b.tree}`);
    // Git names a pair even without changes, and skips one whose tree it lacks
    if (!items) throw new Error("a snapshot is missing from the store");
    return items;
  });
}
