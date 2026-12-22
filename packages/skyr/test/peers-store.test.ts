import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import {
  type Frame,
  livePeers,
  matchPeers,
  move,
  openRoot,
  type PeerRecord,
  postMessage,
  readFrame,
  reap,
  scanInbox,
  watchInbox,
  writeRecord,
} from "../src/peers/store.js";

const dirs: string[] = [];
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "skyr-peers-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const record = (sessionId: string, pid = process.pid): PeerRecord => ({
  v: 1,
  sessionId,
  name: sessionId,
  cwd: "/work",
  pid,
  token: "tok",
  status: "idle",
  inbound: "hold",
  updatedAt: Date.now(),
});

const frame = (to: string, fields: Partial<Frame> = {}): Frame => ({
  v: 1,
  id: randomUUID(),
  from: { sessionId: "sender", name: "sender", cwd: "/work" },
  to,
  hops: 1,
  sentAt: Date.now(),
  text: "hello",
  ...fields,
});

const mode = (path: string) => statSync(path).mode & 0o777;

test("the root is made private, and a root open to others is closed to its owner", () => {
  const agentDir = scratch();
  const root = openRoot(agentDir);
  expect(mode(root)).toBe(0o700);
  expect(mode(join(root, "inbox"))).toBe(0o700);
  chmodSync(root, 0o755);
  openRoot(agentDir);
  expect(mode(root)).toBe(0o700);
});

test("a root that is a symlink is refused", () => {
  const agentDir = scratch();
  const elsewhere = scratch();
  mkdirSync(join(agentDir, "skyr"));
  symlinkSync(elsewhere, join(agentDir, "skyr", "peers"));
  expect(() => openRoot(agentDir)).toThrow(/not a plain directory/);
});

test("records and messages are readable by their owner only", async () => {
  const root = openRoot(scratch());
  await writeRecord(root, record("a"));
  await postMessage(root, frame("a"));
  expect(mode(join(root, "sessions", "a.json"))).toBe(0o600);
  const [file] = await scanInbox(root, "a");
  expect(mode(file!.path)).toBe(0o600);
  expect(mode(join(root, "inbox", "a"))).toBe(0o700);
});

test("a record whose process is gone, or that is malformed, is dropped and deleted", async () => {
  const root = openRoot(scratch());
  await writeRecord(root, record("alive"));
  await writeRecord(root, record("dead", 999_999));
  writeFileSync(join(root, "sessions", "junk.json"), "{nope");
  const live = await livePeers(root, async (r) => r.pid === process.pid);
  expect(live.map((r) => r.sessionId)).toEqual(["alive"]);
  expect(readdirSync(join(root, "sessions")).sort()).toEqual(["alive.json"]);
});

test("of two claims on one message, exactly one wins", async () => {
  const root = openRoot(scratch());
  await postMessage(root, frame("a"));
  const [file] = await scanInbox(root, "a");
  const results = await Promise.all([
    move(file!, "accepted"),
    move(file!, "held"),
  ]);
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(await scanInbox(root, "a")).toHaveLength(1);
});

test("only message files with an id and a known state are listed", async () => {
  const root = openRoot(scratch());
  const dir = join(root, "inbox", "a");
  mkdirSync(dir, { recursive: true });
  for (const name of [
    "foo.msg",
    `${randomUUID()}.exe`,
    `.${randomUUID()}.msg`,
    `${randomUUID()}.msg.tmp`,
  ])
    writeFileSync(join(dir, name), "{}");
  const good = randomUUID();
  writeFileSync(join(dir, `${good}.held`), "{}");
  expect(await scanInbox(root, "a")).toEqual([
    { id: good, state: "held", path: join(dir, `${good}.held`) },
  ]);
});

test("a frame past a limit, or not addressed to the reader, is refused with the reason", async () => {
  const root = openRoot(scratch());
  const reason = async (f: Frame | object, to = "a") => {
    const id = (f as Frame).id ?? randomUUID();
    const dir = join(root, "inbox", "a");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${id}.msg`);
    writeFileSync(path, JSON.stringify(f));
    return readFrame({ id, state: "msg", path }, to);
  };
  expect(await reason(frame("a"))).toMatchObject({ text: "hello", hops: 1 });
  expect(await reason(frame("b"))).toMatch(/another session/);
  expect(await reason(frame("a", { text: "x".repeat(20_001) }))).toMatch(
    /longer than 20000/,
  );
  expect(await reason(frame("a", { text: "x".repeat(20_000) }))).toMatchObject({
    hops: 1,
  });
  expect(await reason(frame("a", { hops: 9 }))).toMatch(/hop 9.*limit is 8/);
  expect(await reason(frame("a", { hops: 1.5 }))).toMatch(/hop count/);
  expect(await reason({ ...frame("a"), text: ["x"] })).toMatch(/no text/);
  expect(
    await reason({
      ...frame("a"),
      from: { sessionId: "../x", name: "n", cwd: "/" },
    }),
  ).toMatch(/sender/);
  expect(await reason({ id: randomUUID() })).toMatch(/not a peer message/);
});

test("reaping keeps a live session's empty inbox, so its watcher still hears new messages", async () => {
  const root = openRoot(scratch());
  await writeRecord(root, record("live"));
  let heard = 0;
  const watcher = watchInbox(root, "live", () => heard++);
  try {
    await reap(root, Date.now());
    const arrived = new Promise<void>((resolve) =>
      watcher.once("change", () => resolve()),
    );
    await postMessage(root, frame("live"));
    await arrived;
    expect(heard).toBeGreaterThan(0);
  } finally {
    watcher.close();
  }
});

test("reaping deletes week-old messages and the empty inbox of a session with no record", async () => {
  const root = openRoot(scratch());
  await postMessage(root, frame("gone"));
  await reap(root, Date.now() + 8 * 24 * 60 * 60 * 1000);
  expect(existsSync(join(root, "inbox", "gone"))).toBe(false);
});

test("a FIFO in an inbox or among the records is refused without waiting for a writer", async () => {
  const root = openRoot(scratch());
  const id = randomUUID();
  mkdirSync(join(root, "inbox", "a"), { recursive: true });
  const path = join(root, "inbox", "a", `${id}.msg`);
  execFileSync("mkfifo", [path]);
  execFileSync("mkfifo", [join(root, "sessions", "b.json")]);
  expect(await readFrame({ id, state: "msg", path }, "a")).toMatch(
    /not a regular file/,
  );
  expect(await livePeers(root, async () => true)).toEqual([]);
});

test("a root other users can write to is refused, not repaired", () => {
  const agentDir = scratch();
  const root = openRoot(agentDir);
  chmodSync(root, 0o770);
  expect(() => openRoot(agentDir)).toThrow(/can be written by other users/);
});

test("a session named later still answers to its folder name, but only itself, and never before a given name", () => {
  const named = {
    name: "Fix the parser",
    sessionId: "aaaa1111",
    cwd: "/w/app",
  };
  const sameFolder = { name: "other", sessionId: "bbbb2222", cwd: "/w/app" };
  const sameEnd = { name: "third", sessionId: "cccc1111", cwd: "/w/lib" };
  const peers = [named, sameFolder, sameEnd];
  expect(matchPeers(peers, "app-1111")).toEqual([named]);
  expect(matchPeers(peers, "app-3333")).toEqual([]);
  const taker = { name: "app-1111", sessionId: "dddd4444", cwd: "/w/x" };
  expect(matchPeers([...peers, taker], "app-1111")).toEqual([taker]);
  // Two that share both are ambiguous, for the caller to refuse
  const twin = { name: "twin", sessionId: "eeee1111", cwd: "/v/app" };
  expect(matchPeers([...peers, twin], "app-1111")).toEqual([named, twin]);
});
