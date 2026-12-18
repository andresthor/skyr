/**
 * What Pi sessions and Claude Code's `skyr-peers` server share at runtime, under
 * `$XDG_RUNTIME_DIR/skyr-peers`. Each file has one writer:
 *
 * ```
 * <bridge>/claude/<pid>.json   the server: Claude Code process <pid> runs it (its opt-in)
 *                 <pid>.hops   Pi senders: the highest hop sent to <pid>, and when
 *                 <pid>.sends  the server: what <pid> sent lately, for its limits
 * <bridge>/roots/<sha256>      Pi sessions: the path of a peers root, one per profile
 * ```
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { errnoOf } from "../errno.js";
import { isRecord } from "../guards.js";
import { clip, stripInvisible } from "../ui/plain-text.js";
import { checkOwnDir, isSessionId, writeAtomic } from "./store.js";

/** How long a hop count carried into a Claude Code session keeps counting. */
const CARRY_MS = 10 * 60 * 1000;

/** Fixed at the default profile: `CLAUDE_CONFIG_DIR` is ignored, so no environment can point skyr at a private one. */
export const claudeSessionsDir = () => join(homedir(), ".claude", "sessions");

/** The fields of Claude Code's session record both sides of the bridge read; the record's format is Claude Code's own and undocumented. */
export interface ClaudeRecord {
  pid: number;
  sessionId: string;
  cwd: string;
  /** Its name with whitespace collapsed and invisible characters stripped, else `claude-` and the end of its id. */
  name: string;
  kind: unknown;
  procStart: unknown;
  peerProtocol: unknown;
  messagingSocketPath: unknown;
  status: string;
}

/**
 * `name` cut to 60 graphemes, and to 60 code points when those are wide (flags, emoji
 * sequences), so it stays inside the 200 code units a peer frame allows a sender's name.
 */
function shortName(name: string): string {
  const clipped = clip(name, 60);
  return clipped.length <= 120
    ? clipped
    : `${Array.from(clipped).slice(0, 59).join("")}…`;
}

/** Claude Code's record of process `pid` in `sessionsDir`, if it is there and names that pid with a usable id and folder. */
export async function readClaudeRecord(
  sessionsDir: string,
  pid: number,
): Promise<ClaudeRecord | undefined> {
  let value: unknown;
  try {
    value = JSON.parse(
      await readFile(join(sessionsDir, `${pid}.json`), "utf8"),
    );
  } catch {
    // gone, or half-written: the next read sees it whole
    return undefined;
  }
  if (
    !isRecord(value) ||
    value.pid !== pid ||
    !isSessionId(value.sessionId) ||
    typeof value.cwd !== "string"
  )
    return undefined;
  const named =
    typeof value.name === "string"
      ? shortName(stripInvisible(value.name.replace(/\s+/g, " ")).trim())
      : "";
  return {
    pid,
    sessionId: value.sessionId,
    cwd: value.cwd,
    name: named || `claude-${value.sessionId.slice(-4)}`,
    kind: value.kind,
    procStart: value.procStart,
    peerProtocol: value.peerProtocol,
    messagingSocketPath: value.messagingSocketPath,
    status: typeof value.status === "string" ? value.status : "unknown",
  };
}

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/**
 * Why this process must stay out of peers, or undefined when it may join: one started under
 * another Claude Code profile (a private agent's) is walled off from the default profile's sessions.
 */
export function walledProfile(): string | undefined {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  if (dir === undefined || dir === "") return undefined;
  return real(dir) === real(join(homedir(), ".claude"))
    ? undefined
    : "it runs under another Claude Code profile (CLAUDE_CONFIG_DIR)";
}

export interface Bridge {
  /** `$XDG_RUNTIME_DIR/skyr-peers`. */
  dir: string;
  /** `$XDG_RUNTIME_DIR`, where Claude Code keeps its sockets too. */
  runtime: string;
}

/**
 * Makes the bridge dir and its `claude` and `roots` dirs (0700, checked) and returns them. Throws
 * when `XDG_RUNTIME_DIR` is unset or a directory on the way is not this user's alone.
 */
export function openBridge(): Bridge {
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (!runtime) throw new Error("XDG_RUNTIME_DIR is not set");
  const dir = join(runtime, "skyr-peers");
  for (const sub of ["claude", "roots"])
    mkdirSync(join(dir, sub), { recursive: true, mode: 0o700 });
  for (const path of [dir, join(dir, "claude"), join(dir, "roots")])
    checkOwnDir(path, 0o022);
  return { dir, runtime };
}

/** The start time of process `pid` in clock ticks, field 22 of `/proc/<pid>/stat`; undefined when it is gone. */
export function procStart(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name may hold spaces and parentheses; the fields after its last ")" do not
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

const claudeFile = (bridge: Bridge, pid: number, ext: string) =>
  join(bridge.dir, "claude", `${pid}.${ext}`);

/** Whether Claude Code process `pid` runs the server: its marker is there and names that very process. */
export function isMarked(bridge: Bridge, pid: number): boolean {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(claudeFile(bridge, pid, "json"), "utf8"));
  } catch {
    return false;
  }
  return (
    isRecord(value) &&
    value.pid === pid &&
    typeof value.procStart === "string" &&
    procStart(pid) === value.procStart
  );
}

/**
 * Marks Claude Code process `pid`, started at `start`, as served by server `server`. Counts kept
 * for an earlier process with that pid are removed; those of this process stay, so a server
 * restarted in the same session keeps its limits.
 */
export async function mark(
  bridge: Bridge,
  pid: number,
  start: string,
  server: string,
): Promise<void> {
  if (!isMarked(bridge, pid)) unmark(bridge, pid);
  await writeAtomic(
    claudeFile(bridge, pid, "json"),
    JSON.stringify({ v: 1, pid, procStart: start, server }),
  );
}

/** Removes every file the bridge keeps for Claude Code process `pid`, if server `server` marked it last. */
export function unmarkOwn(bridge: Bridge, pid: number, server: string): void {
  try {
    const value: unknown = JSON.parse(
      readFileSync(claudeFile(bridge, pid, "json"), "utf8"),
    );
    // A server started after this one in the same session owns the files now
    if (!isRecord(value) || value.server !== server) return;
  } catch {
    return;
  }
  unmark(bridge, pid);
}

function unmark(bridge: Bridge, pid: number): void {
  for (const ext of ["json", "hops", "sends"])
    rmSync(claudeFile(bridge, pid, ext), { force: true });
}

/** The server's own file for `pid`, holding what that session sent lately. */
export const sendsFile = (bridge: Bridge, pid: number) =>
  claudeFile(bridge, pid, "sends");

/** The hop count carried into Claude Code process `pid`, or 0 once `CARRY_MS` has passed. */
export async function carriedHops(
  bridge: Bridge,
  pid: number,
  now: number,
): Promise<number> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(claudeFile(bridge, pid, "hops"), "utf8"));
  } catch (error: unknown) {
    if (errnoOf(error) === "ENOENT" || error instanceof SyntaxError) return 0;
    throw error;
  }
  return isRecord(value) &&
    Number.isSafeInteger(value.hops) &&
    typeof value.at === "number" &&
    now - value.at < CARRY_MS
    ? (value.hops as number)
    : 0;
}

/**
 * Records that a Pi session sent hop `hops` to Claude Code process `pid`. The latest send's count
 * stands, so a chain its Pi user restarted by typing starts again on the Claude Code side too.
 */
export async function carryHops(
  bridge: Bridge,
  pid: number,
  hops: number,
  now: number,
): Promise<void> {
  await writeAtomic(
    claudeFile(bridge, pid, "hops"),
    JSON.stringify({ hops, at: now }),
  );
}

/** Tells the server that `root` holds Pi sessions it may list and write to. */
export async function announceRoot(
  bridge: Bridge,
  root: string,
): Promise<void> {
  const name = createHash("sha256").update(root).digest("hex").slice(0, 32);
  await writeAtomic(join(bridge.dir, "roots", name), root);
}

/** The trees no peer may read or write in: the private agents' and the user's own notes. */
function protectedTrees(): string[] {
  const home = homedir();
  const expand = (path: string) =>
    path.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, home);
  // The defaults stay even when the env names other dirs, so the floor never shrinks
  const trees = [
    join(home, "ogbon"),
    join(home, ".claude-private"),
    join(home, ".corti-bridge-private"),
    ...[process.env.PRIVATE_CLAUDE_DIR, process.env.PRIVATE_STATE_DIR]
      .filter((dir): dir is string => Boolean(dir))
      .map(expand),
  ];
  // The ogbon guard's machine-local list: one path per line, `#` lines skipped, and an owned
  // entry's `owner=<config dir>` after the path
  let local = "";
  try {
    local = readFileSync(
      join(home, ".config", "ogbon-guard", "protected"),
      "utf8",
    );
  } catch {
    // no machine-local list
  }
  for (const raw of local.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const path = expand(line.replace(/\s+owner=.*$/, ""));
    // As the guard does, home and the dirs above it are skipped
    if (isAbsolute(path) && !inside(real(home), real(path))) trees.push(path);
  }
  return trees.filter(isAbsolute).map(real);
}

const inside = (path: string, tree: string) => {
  const rel = relative(tree, path);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
};

/**
 * Every announced peers root that still exists, is this user's alone, and lies in no protected
 * tree. Announcements that fail are skipped, not deleted: any process of this user can write one.
 */
export async function announcedRoots(bridge: Bridge): Promise<string[]> {
  const names = await readdir(join(bridge.dir, "roots")).catch(() => []);
  const trees = protectedTrees();
  const roots = new Set<string>();
  for (const name of names) {
    if (!/^[0-9a-f]{32}$/.test(name)) continue;
    let root: string;
    try {
      root = (await readFile(join(bridge.dir, "roots", name), "utf8")).trim();
      if (!isAbsolute(root) || !existsSync(root)) continue;
      checkOwnDir(root, 0o022);
    } catch {
      continue;
    }
    // One root announced under two paths is one root
    const at = real(root);
    if (trees.some((tree) => inside(at, tree))) continue;
    roots.add(at);
  }
  return [...roots];
}
