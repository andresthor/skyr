/**
 * Peer messaging on disk: the registry of live sessions and one inbox per session. A message is a
 * file whose extension is its state, and a rename between states is the claim that lets exactly
 * one process act on it. Nothing here needs Pi: the `skyr-peers` server loads this with plain Node,
 * so it keeps to TypeScript that Node can strip and imports nothing from Pi.
 *
 * ```
 * <root>/sessions/<sessionId>.json        a live session's record
 * <root>/inbox/<sessionId>/<id>.msg       queued by a sender
 *                          <id>.held      claimed, waiting for the receiver's user
 *                          <id>.accepted  claimed, waiting for a moment to deliver
 *                          <id>.delivering handed to Pi; gone once the session records it
 * ```
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  constants,
  existsSync,
  type FSWatcher,
  lstatSync,
  mkdirSync,
  watch,
} from "node:fs";
import {
  mkdir,
  open,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { errnoOf } from "../errno.js";
import { isRecord } from "../guards.js";
import { identify } from "../shells/job.js";

export type Inbound = "hold" | "accept" | "refuse";
export const INBOUND: readonly Inbound[] = ["hold", "accept", "refuse"];

export const isInbound = (v: unknown): v is Inbound =>
  INBOUND.includes(v as Inbound);

export interface PeerRecord {
  v: 1;
  sessionId: string;
  name: string;
  cwd: string;
  pid: number;
  /** `identify(pid).token`: the process's start time, so a reused pid is not taken for it. */
  token: string;
  status: "idle" | "busy";
  inbound: Inbound;
  updatedAt: number;
}

export interface Sender {
  sessionId: string;
  name: string;
  cwd: string;
  /** A Claude Code session, through its `skyr-peers` server; a Pi session leaves it out. */
  kind?: "claude";
}

export interface Frame {
  v: 1;
  id: string;
  /** What the sender says it is; any process of this user could have written it. */
  from: Sender;
  to: string;
  /** Peer messages in the chain that led to this one, this one included. */
  hops: number;
  sentAt: number;
  text: string;
}

export type State = "msg" | "held" | "accepted" | "delivering";

export interface InboxFile {
  id: string;
  state: State;
  path: string;
}

/** The longest message text, in UTF-16 units, a sender may write or a receiver takes. */
export const MAX_TEXT = 20_000;
/** The longest chain of peer messages since a user last typed. */
export const MAX_HOPS = 8;
/** Past this many files a receiver is not taking its messages; sending more piles them up. */
export const MAX_INBOX = 50;
const MAX_NAME = 200;
const MAX_CWD = 4_096;
/** Room for `MAX_TEXT` characters of any script, JSON-escaped, and the rest of the frame. */
const MAX_FILE = 128 * 1024;
/** Message files older than this are deleted wherever they are. */
const REAP_MS = 7 * 24 * 60 * 60 * 1000;

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MESSAGE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INBOX_NAME =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(msg|held|accepted|delivering)$/;

/**
 * The part of a session id a peer is shown by. Pi's ids are time-ordered, so sessions started
 * together share their start; the end is random.
 */
export const shortId = (sessionId: string) => sessionId.slice(-8);

/** What a session with no name goes by: its folder and the end of its id. */
export const folderName = (cwd: string, sessionId: string) =>
  `${basename(cwd) || "pi"}-${sessionId.slice(-4)}`;

/**
 * The peers `to` names: by name or session id, whole or as shown, else by the folder name a
 * session with a `cwd` had before it was named, else by a part of 4 or more characters of the
 * session id. Pi's `send_peer` and the server's `pi_send` both resolve with it,
 * so what one side shows the other can use.
 */
export function matchPeers<
  T extends { name: string; sessionId: string; cwd?: string },
>(peers: readonly T[], to: string): T[] {
  const exact = peers.filter(
    (p) => p.name === to || p.sessionId === to || shortId(p.sessionId) === to,
  );
  if (exact.length > 0) return exact;
  const former = peers.filter(
    (p) => p.cwd !== undefined && folderName(p.cwd, p.sessionId) === to,
  );
  if (former.length > 0) return former;
  return to.length >= 4 ? peers.filter((p) => p.sessionId.includes(to)) : [];
}

/** A session id safe to use as one path segment. */
export const isSessionId = (id: unknown): id is string =>
  typeof id === "string" && SESSION_ID.test(id);

/**
 * Throws unless `dir` is a real directory this user owns that no one outside `writers` can write
 * to: `0o022` for group and others, `0o002` for others alone.
 */
export function checkOwnDir(dir: string, writers: 0o022 | 0o002): void {
  const stat = lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw new Error(`${dir} is not a plain directory`);
  if (process.getuid && stat.uid !== process.getuid())
    throw new Error(`${dir} belongs to uid ${stat.uid}, not this user`);
  if ((stat.mode & writers) !== 0)
    throw new Error(
      `${dir} can be written by other users (mode ${(stat.mode & 0o777).toString(8)}); remove it, or chmod it to 700`,
    );
}

/**
 * Makes `<agentDir>/skyr/peers` with its `sessions` and `inbox` dirs, and returns its path. Each
 * must be a real directory this user owns that no one else can write to, and `skyr` one that
 * no other user outside its group can (other features make it under the user's umask); a root
 * others can only read is closed to 0700. Throws, naming the path and the check that failed,
 * when it is not safe.
 */
export function openRoot(agentDir: string): string {
  const root = join(agentDir, "skyr", "peers");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  checkOwnDir(join(agentDir, "skyr"), 0o002);
  checkOwnDir(root, 0o022);
  if ((lstatSync(root).mode & 0o077) !== 0) chmodSync(root, 0o700);
  for (const name of ["sessions", "inbox"]) {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    checkOwnDir(dir, 0o022);
  }
  return root;
}

/** Writes `text` to `path` whole or not at all, readable by this user only. */
export async function writeAtomic(path: string, text: string): Promise<void> {
  const dir = join(path, "..");
  const tmp = join(dir, `.${randomBytes(6).toString("hex")}.tmp`);
  await writeFile(tmp, text, { mode: 0o600, flag: "wx" });
  try {
    await rename(tmp, path);
  } catch (error: unknown) {
    await rm(tmp, { force: true });
    throw error;
  }
}

const recordPath = (root: string, sessionId: string) =>
  join(root, "sessions", `${sessionId}.json`);

const inboxDir = (root: string, sessionId: string) =>
  join(root, "inbox", sessionId);

export async function writeRecord(
  root: string,
  record: PeerRecord,
): Promise<void> {
  await writeAtomic(recordPath(root, record.sessionId), JSON.stringify(record));
}

async function removeRecord(root: string, sessionId: string): Promise<void> {
  await rm(recordPath(root, sessionId), { force: true });
}

/**
 * Deletes `sessionId`'s record if it still names the process `pid` and `token`: another process
 * with the same session open may have written its own since.
 */
export async function removeOwnRecord(
  root: string,
  sessionId: string,
  pid: number,
  token: string,
): Promise<void> {
  const record = await readRecord(root, sessionId);
  if (record?.pid === pid && record.token === token)
    await removeRecord(root, sessionId);
}

function asRecord(value: unknown): PeerRecord | undefined {
  if (!isRecord(value)) return undefined;
  const { sessionId, name, cwd, pid, token, status, inbound, updatedAt } =
    value;
  if (
    value.v !== 1 ||
    !isSessionId(sessionId) ||
    typeof name !== "string" ||
    typeof cwd !== "string" ||
    typeof token !== "string" ||
    !Number.isSafeInteger(pid) ||
    (pid as number) <= 1 ||
    (status !== "idle" && status !== "busy") ||
    !isInbound(inbound) ||
    typeof updatedAt !== "number"
  )
    return undefined;
  return value as unknown as PeerRecord;
}

/** The record `sessionId` wrote, or undefined when there is none or it is malformed. */
async function readRecord(
  root: string,
  sessionId: string,
): Promise<PeerRecord | undefined> {
  try {
    return asRecord(JSON.parse(await readSmall(recordPath(root, sessionId))));
  } catch {
    return undefined;
  }
}

/**
 * Every record whose process `isLive` vouches for, oldest update first. A malformed record, or one
 * whose process is gone, is deleted.
 */
export async function livePeers(
  root: string,
  isLive: (record: PeerRecord) => Promise<boolean>,
): Promise<PeerRecord[]> {
  const names = await readdir(join(root, "sessions")).catch(() => []);
  const live: PeerRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -".json".length);
    if (!isSessionId(id)) continue;
    const record = await readRecord(root, id);
    if (record?.sessionId === id && (await isLive(record))) live.push(record);
    else await removeRecord(root, id);
  }
  return live.sort((a, b) => a.updatedAt - b.updatedAt);
}

/** Queues `frame` in its receiver's inbox as `<id>.msg`. */
export async function postMessage(root: string, frame: Frame): Promise<void> {
  const dir = inboxDir(root, frame.to);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeAtomic(join(dir, `${frame.id}.msg`), JSON.stringify(frame));
}

/** Every message file in `sessionId`'s inbox; temp files and foreign names are left out. */
export async function scanInbox(
  root: string,
  sessionId: string,
): Promise<InboxFile[]> {
  const dir = inboxDir(root, sessionId);
  const names = await readdir(dir).catch((error: unknown) => {
    if (errnoOf(error) === "ENOENT") return [];
    throw error;
  });
  const files: InboxFile[] = [];
  for (const name of names) {
    const match = INBOX_NAME.exec(name);
    if (match)
      files.push({
        id: match[1] as string,
        state: match[2] as State,
        path: join(dir, name),
      });
  }
  return files;
}

/**
 * Calls `changed` whenever a file in `sessionId`'s inbox appears, moves or goes, including this
 * process's own claims; made if missing. The watcher does not keep the process alive.
 */
export function watchInbox(
  root: string,
  sessionId: string,
  changed: () => void,
): FSWatcher {
  const dir = inboxDir(root, sessionId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return watch(dir, { persistent: false }, changed);
}

/**
 * A message file's text: never through a symlink, never a special file, never past
 * `MAX_FILE` bytes (a `RangeError` says so).
 */
async function readSmall(path: string): Promise<string> {
  // O_NONBLOCK: opening a FIFO would otherwise wait for a writer, before the check below runs
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new RangeError("it is not a regular file");
    if (stat.size > MAX_FILE)
      throw new RangeError(`it is larger than ${MAX_FILE} bytes`);
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * The frame in `file`, or why it cannot be taken: malformed, addressed to another session, or
 * past a size or hop limit. A missing file reads as `undefined`.
 */
export async function readFrame(
  file: InboxFile,
  to: string,
): Promise<Frame | string | undefined> {
  let raw: string;
  try {
    raw = await readSmall(file.path);
  } catch (error: unknown) {
    if (errnoOf(error) === "ENOENT") return undefined;
    return error instanceof RangeError
      ? error.message
      : "not a readable message";
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return "not a peer message";
  }
  if (!isRecord(value) || value.v !== 1) return "not a peer message";
  const { id, from, hops, sentAt, text } = value;
  if (id !== file.id || typeof id !== "string" || !MESSAGE_ID.test(id))
    return "its id does not match its file";
  if (value.to !== to) return "it is addressed to another session";
  if (
    !isRecord(from) ||
    !isSessionId(from.sessionId) ||
    typeof from.name !== "string" ||
    from.name.length > MAX_NAME ||
    typeof from.cwd !== "string" ||
    from.cwd.length > MAX_CWD ||
    (from.kind !== undefined && typeof from.kind !== "string")
  )
    return "its sender is malformed";
  if (typeof sentAt !== "number" || !Number.isFinite(sentAt))
    return "its time is malformed";
  if (typeof text !== "string" || text.trim() === "") return "it has no text";
  if (text.length > MAX_TEXT) return `it is longer than ${MAX_TEXT} characters`;
  if (!Number.isSafeInteger(hops) || (hops as number) < 1)
    return "its hop count is malformed";
  if ((hops as number) > MAX_HOPS)
    return `it is hop ${hops} of a chain of peer messages; the limit is ${MAX_HOPS}`;
  return {
    v: 1,
    id,
    from: {
      sessionId: from.sessionId,
      name: from.name,
      cwd: from.cwd,
      ...(from.kind === "claude" ? { kind: "claude" as const } : {}),
    },
    to,
    hops: hops as number,
    sentAt,
    text,
  };
}

/**
 * Renames `file` into `state`. Gives the moved file, or undefined when the file is gone: another
 * process claimed it first.
 */
export async function move(
  file: InboxFile,
  state: State,
): Promise<InboxFile | undefined> {
  const path = join(file.path, "..", `${file.id}.${state}`);
  try {
    await rename(file.path, path);
  } catch (error: unknown) {
    if (errnoOf(error) === "ENOENT") return undefined;
    throw error;
  }
  return { id: file.id, state, path };
}

export async function drop(file: InboxFile): Promise<void> {
  await rm(file.path, { force: true });
}

/**
 * Deletes message files older than seven days from every inbox, whatever their state, and the
 * inbox dirs left empty by sessions with no record. A live session's dir stays even when empty:
 * its watcher would go deaf if the dir it watches were removed. Never throws.
 */
export async function reap(root: string, now: number): Promise<void> {
  const inboxes = await readdir(join(root, "inbox")).catch(() => []);
  for (const sessionId of inboxes) {
    if (!isSessionId(sessionId)) continue;
    const dir = inboxDir(root, sessionId);
    const names = await readdir(dir).catch(() => []);
    let left = names.length;
    for (const name of names) {
      const path = join(dir, name);
      const old = await stat(path).then(
        (s) => now - s.mtimeMs > REAP_MS,
        () => false,
      );
      if (
        old &&
        (await rm(path, { force: true }).then(
          () => true,
          () => false,
        ))
      )
        left--;
    }
    if (left > 0 || existsSync(recordPath(root, sessionId))) continue;
    // Fails harmlessly when a sender wrote meanwhile
    await rmdir(dir).catch(() => {});
  }
}

/**
 * Whether the process a record names still runs, checked by its start time so a reused pid is
 * not taken for it. A `ps` that fails to answer counts as alive: a slow machine must not delete
 * a live session's record.
 */
export async function isLive(
  record: PeerRecord,
  self: string | undefined,
): Promise<boolean> {
  if (record.pid === process.pid) return record.token === self;
  try {
    process.kill(record.pid, 0);
  } catch (error: unknown) {
    // EPERM: alive, under another user
    if (errnoOf(error) === "ESRCH") return false;
  }
  try {
    return (await identify(record.pid))?.token === record.token;
  } catch {
    return true;
  }
}
