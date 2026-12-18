import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, onTestFinished, test } from "vitest";
import {
  announceRoot,
  type Bridge,
  carryHops,
  openBridge,
  walledProfile,
} from "../src/peers/bridge.js";
import {
  type ClaudePeer,
  claudeWording,
  liveClaudePeers,
  sendToClaude,
} from "../src/peers/claude.js";
import {
  type Frame,
  openRoot,
  postMessage,
  writeRecord,
} from "../src/peers/store.js";
import { identify } from "../src/shells/job.js";
import { parentSession, textOf, toolsSeen } from "./session.js";

const LAUNCHER = fileURLToPath(
  new URL("../bin/claude-peers.mjs", import.meta.url),
);

/** Process `pid`'s start time, as Claude Code records it and the marker repeats it. */
const procStart = (pid: number) => {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
};

const tmp = (name: string) => mkdtempSync(join(tmpdir(), `skyr-test-${name}-`));

/** Points `HOME` and `XDG_RUNTIME_DIR` at fresh dirs for this test, and returns them with the bridge. */
function machine() {
  const home = tmp("home");
  const runtime = tmp("runtime");
  const saved = {
    HOME: process.env.HOME,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  };
  process.env.HOME = home;
  process.env.XDG_RUNTIME_DIR = runtime;
  delete process.env.CLAUDE_CONFIG_DIR;
  onTestFinished(() => {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  const sessions = join(home, ".claude", "sessions");
  mkdirSync(sessions, { recursive: true });
  mkdirSync(join(runtime, "cc-socks"), { mode: 0o700 });
  return { home, runtime, sessions, bridge: openBridge() };
}

type Machine = ReturnType<typeof machine>;

const claudeDir = (bridge: Bridge) => join(bridge.dir, "claude");

/** The hop count a Pi session carried into Claude Code process `pid`. */
const carried = (m: Machine, pid: number) =>
  JSON.parse(readFileSync(join(claudeDir(m.bridge), `${pid}.hops`), "utf8"))
    .hops;

/** A Claude Code session record for this test's own process, as Claude Code writes it. */
function claudeRecord(m: Machine, fields: Record<string, unknown> = {}) {
  const pid = process.pid;
  const record = {
    pid,
    sessionId: randomUUID(),
    cwd: "/work/hq",
    kind: "interactive",
    peerProtocol: 1,
    procStart: procStart(pid),
    messagingSocketPath: join(m.runtime, "cc-socks", `${pid}.sock`),
    name: "urdur",
    status: "idle",
    ...fields,
  };
  writeFileSync(join(m.sessions, `${pid}.json`), JSON.stringify(record));
  return record;
}

/** The marker a running `skyr-peers` server leaves for this test's process. */
function mark(m: Machine, start = procStart(process.pid)) {
  writeFileSync(
    join(claudeDir(m.bridge), `${process.pid}.json`),
    JSON.stringify({ v: 1, pid: process.pid, procStart: start }),
  );
}

/** A stand-in for the session's inbox socket that collects every line written to it. */
async function inboxSocket(m: Machine): Promise<string[]> {
  const lines: string[] = [];
  const server: Server = createServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
    });
    socket.on("end", () => lines.push(...buffer.split("\n").filter(Boolean)));
  });
  await new Promise<void>((done) =>
    server.listen(join(m.runtime, "cc-socks", `${process.pid}.sock`), done),
  );
  onTestFinished(() => new Promise<void>((done) => server.close(() => done())));
  return lines;
}

const list = (m: Machine) => liveClaudePeers(m.sessions, m.bridge);

test("a Claude Code session counts only while its skyr-peers marker names that very process", async () => {
  const m = machine();
  claudeRecord(m);
  writeFileSync(join(m.sessions, `${process.pid}.abc.key`), "{}");
  expect(await list(m)).toEqual([]);
  mark(m, "1");
  expect(await list(m)).toEqual([]);
  mark(m);
  expect(await list(m)).toMatchObject([{ name: "urdur", pid: process.pid }]);
});

test("a record that is not interactive, on another peer protocol, or naming a foreign socket is not a peer", async () => {
  const m = machine();
  mark(m);
  for (const fields of [
    { kind: "background" },
    { peerProtocol: 2 },
    { messagingSocketPath: join(m.runtime, "cc-socks", "1.sock") },
    { pid: 1 },
  ]) {
    claudeRecord(m, fields);
    expect(await list(m)).toEqual([]);
  }
  claudeRecord(m, { name: undefined });
  const [peer] = await list(m);
  expect(peer?.name).toMatch(/^claude-[0-9a-f]{4}$/);
});

test("a process under another Claude Code profile is walled off, and the default profile is not", () => {
  machine();
  const home = process.env.HOME ?? "";
  expect(walledProfile()).toBeUndefined();
  process.env.CLAUDE_CONFIG_DIR = join(home, ".claude");
  expect(walledProfile()).toBeUndefined();
  process.env.CLAUDE_CONFIG_DIR = tmp("private");
  expect(walledProfile()).toMatch(/another Claude Code profile/);
});

test("the hop count carried into a Claude Code session keeps the highest live one, and an old one lapses", async () => {
  const m = machine();
  await carryHops(m.bridge, 42, 3, 1_000);
  await carryHops(m.bridge, 42, 2, 2_000);
  expect(carried(m, 42)).toBe(3);
  await carryHops(m.bridge, 42, 2, 2_000 + 10 * 60 * 1000);
  expect(carried(m, 42)).toBe(2);
});

test("the message to Claude Code is a header naming the reply tool, then the words between two nonce markers", () => {
  const text = claudeWording(
    { sessionId: "019b-abcdef12", name: "skyr", cwd: "/work/skyr" },
    "hi",
  );
  const nonce = /<<pi-([0-9a-f]{12})/.exec(text)?.[1];
  expect(text.split("\n").slice(1)).toEqual([
    `<<pi-${nonce}`,
    "hi",
    `pi-${nonce}>>`,
  ]);
  expect(text).toMatch(/reply with the pi_send tool, to: "abcdef12"/);
});

test("nothing is written to a path that is not this user's socket", async () => {
  const m = machine();
  const path = join(m.runtime, "cc-socks", `${process.pid}.sock`);
  writeFileSync(path, "");
  const peer: ClaudePeer = {
    pid: process.pid,
    sessionId: randomUUID(),
    name: "urdur",
    cwd: "/work",
    status: "idle",
    socket: path,
  };
  await expect(sendToClaude(peer, "hi")).rejects.toThrow(
    /is not this user's socket/,
  );
  expect(readFileSync(path, "utf8")).toBe("");
});

/** A terminal Pi whose model calls `send_peer` for "send <text> to <to>" prompts, and `list_peers` for "list". */
async function piSession() {
  const results: string[] = [];
  const parent = await parentSession({
    mode: "tui",
    respond: (context) => {
      const last = context.messages.at(-1)!;
      if (last.role === "toolResult") {
        results.push(textOf(last));
        return fauxAssistantMessage("done");
      }
      const prompt = textOf(last);
      if (prompt === "list")
        return fauxAssistantMessage([
          fauxToolCall("list_peers", {}, { id: randomUUID() }),
        ]);
      const [, message = "", to = ""] =
        /^send (.*) to (.*)$/s.exec(prompt) ?? [];
      return fauxAssistantMessage([
        fauxToolCall("send_peer", { to, message }, { id: randomUUID() }),
      ]);
    },
  });
  return { parent, results };
}

test("a Pi session lists a marked Claude Code session and hands it one fenced message, and no repeat", async () => {
  const m = machine();
  const record = claudeRecord(m, { status: "shell" });
  mark(m);
  const lines = await inboxSocket(m);
  const { parent, results } = await piSession();
  await parent.session.prompt("list");
  expect(results[0]).toMatch(
    /"urdur" \(Claude Code, session [0-9a-f-]{8}\) in "\/work\/hq": running a shell command/,
  );
  await parent.session.prompt("send please review to urdur");
  await parent.session.prompt("send please review to urdur");
  expect(results[1]).toMatch(/Handed to "urdur", a Claude Code session/);
  expect(results[2]).toMatch(/a repeat is not sent again/);
  await expect.poll(() => lines.length).toBe(1);
  const frame = JSON.parse(lines[0]!);
  expect(frame).toMatchObject({ type: "user", message: { role: "user" } });
  expect(frame.message.content).toMatch(
    /^\[Message from Pi session .*reply with the pi_send tool[\s\S]*\nplease review\npi-[0-9a-f]{12}>>$/,
  );
  expect(carried(m, record.pid)).toBe(1);
});

test("a Claude Code session without the marker is neither listed nor written to", async () => {
  const m = machine();
  claudeRecord(m);
  const lines = await inboxSocket(m);
  const { parent, results } = await piSession();
  await parent.session.prompt("list");
  await parent.session.prompt("send hello to urdur");
  expect(results[0]).toMatch(/No Claude Code session takes messages from Pi/);
  expect(results[1]).toMatch(/no live peer is called "urdur"/);
  expect(lines).toEqual([]);
});

test("without XDG_RUNTIME_DIR a Pi session says Claude Code sessions cannot be reached", async () => {
  machine();
  delete process.env.XDG_RUNTIME_DIR;
  const { parent, results } = await piSession();
  await parent.session.prompt("list");
  expect(results[0]).toMatch(
    /Claude Code sessions cannot be reached from here: XDG_RUNTIME_DIR is not set/,
  );
});

test("a Pi under another Claude Code profile turns peers off: no record, no root, no tools", async () => {
  const m = machine();
  claudeRecord(m);
  mark(m);
  process.env.CLAUDE_CONFIG_DIR = tmp("private");
  const { parent } = await piSession();
  await parent.session.prompt("list");
  expect(toolsSeen(parent.requests[0]!)).not.toContain("list_peers");
  expect(toolsSeen(parent.requests[0]!)).not.toContain("send_peer");
  expect(parent.notices.join("\n")).toMatch(
    /peer messaging is off: it runs under another Claude Code profile/,
  );
  expect(existsSync(join(parent.agentDir, "skyr", "peers", "sessions"))).toBe(
    false,
  );
  expect(readdirSync(join(m.bridge.dir, "roots"))).toEqual([]);
});

test("a terminal Pi announces its peers root for the Claude Code side", async () => {
  const m = machine();
  const { parent } = await piSession();
  const [name] = readdirSync(join(m.bridge.dir, "roots"));
  expect(readFileSync(join(m.bridge.dir, "roots", name!), "utf8")).toBe(
    join(parent.agentDir, "skyr", "peers"),
  );
});

/** The `skyr-peers` server as Claude Code runs it, as a child of this test's process. */
function server() {
  const child = spawn(process.execPath, [LAUNCHER], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  onTestFinished(() => {
    if (child.exitCode === null) child.kill();
  });
  const waiting = new Map<number, (reply: Record<string, unknown>) => void>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const reply = JSON.parse(line);
    waiting.get(reply.id)?.(reply);
  });
  let next = 0;
  const call = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((done) => {
      const id = ++next;
      waiting.set(id, done);
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
      );
    });
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const { result } = (await call("tools/call", {
      name,
      arguments: args,
    })) as { result: { content: { text: string }[]; isError: boolean } };
    return { text: result.content[0]?.text ?? "", isError: result.isError };
  };
  const close = () =>
    new Promise<void>((done) => {
      child.once("exit", () => done());
      child.stdin.end();
    });
  return { call, tool, close };
}

/** A Pi peers root with one live session in it, announced to the bridge, as a Pi in a terminal leaves it. */
async function piRoot(
  m: Machine,
  fields: { name?: string; inbound?: "hold" | "accept" | "refuse" } = {},
  agentDir = tmp("agent"),
) {
  const root = openRoot(agentDir);
  const token = (await identify(process.pid))?.token;
  if (!token) throw new Error("ps cannot identify this test's process");
  const record = {
    v: 1 as const,
    sessionId: `pi-${randomUUID()}`,
    name: fields.name ?? "skyr-ab12",
    cwd: "/work/skyr",
    pid: process.pid,
    token,
    status: "idle" as const,
    inbound: fields.inbound ?? "hold",
    updatedAt: Date.now(),
  };
  await writeRecord(root, record);
  await announceRoot(m.bridge, root);
  return { root, record };
}

const queued = (root: string, sessionId: string): Frame[] => {
  const dir = join(root, "inbox", sessionId);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map((f) =>
    JSON.parse(readFileSync(join(dir, f), "utf8")),
  );
};

test("the server serves its interactive parent: it marks it, lists Pi sessions and queues a Claude message in one", async () => {
  const m = machine();
  const claude = claudeRecord(m);
  const { root, record } = await piRoot(m);
  const s = server();
  const init = (await s.call("initialize", {
    protocolVersion: "2025-06-18",
  })) as { result: { instructions: string } };
  expect(init.result.instructions).toMatch(/use pi_list and pi_send/);
  const tools = (await s.call("tools/list")) as {
    result: { tools: { name: string }[] };
  };
  expect(tools.result.tools.map((t) => t.name)).toEqual(["pi_list", "pi_send"]);
  expect(existsSync(join(claudeDir(m.bridge), `${process.pid}.json`))).toBe(
    true,
  );

  expect((await s.tool("pi_list")).text).toMatch(
    /"skyr-ab12" \(id [\w-]{8}\) in "\/work\/skyr": idle, holds messages/,
  );
  await carryHops(m.bridge, process.pid, 3, Date.now());
  const sent = await s.tool("pi_send", { to: "skyr-ab12", message: "hello" });
  expect(sent).toMatchObject({ isError: false });
  expect(sent.text).toMatch(/Queued in "skyr-ab12"'s inbox. It holds/);
  expect(queued(root, record.sessionId)).toMatchObject([
    {
      to: record.sessionId,
      hops: 4,
      text: "hello",
      from: {
        sessionId: claude.sessionId,
        name: "urdur",
        cwd: "/work/hq",
        kind: "claude",
      },
    },
  ]);
  const again = await s.tool("pi_send", { to: "skyr-ab12", message: "hello" });
  expect(again).toMatchObject({ isError: true });
  expect(again.text).toMatch(/a repeat is not sent again/);
  expect(queued(root, record.sessionId)).toHaveLength(1);

  await s.close();
  expect(existsSync(join(claudeDir(m.bridge), `${process.pid}.json`))).toBe(
    false,
  );
});

test("the server refuses past the chain limit and to a session that refuses", async () => {
  const m = machine();
  claudeRecord(m);
  const { root, record } = await piRoot(m, {
    name: "closed",
    inbound: "refuse",
  });
  const s = server();
  await s.call("initialize");
  expect(
    (await s.tool("pi_send", { to: "closed", message: "hi" })).text,
  ).toMatch(/"closed" refuses peer messages/);
  await carryHops(m.bridge, process.pid, 8, Date.now());
  expect(
    (await s.tool("pi_send", { to: "closed", message: "hi again" })).text,
  ).toMatch(/message 9 in a chain .* the limit is 8/);
  expect(queued(root, record.sessionId)).toEqual([]);
});

test("the server serves nothing for a parent that is not an interactive session on the default profile", async () => {
  for (const setUp of [
    (m: Machine) => claudeRecord(m, { kind: "sdk-cli" }),
    () => {
      process.env.CLAUDE_CONFIG_DIR = tmp("private");
    },
  ]) {
    const m = machine();
    claudeRecord(m);
    setUp(m);
    const s = server();
    const init = (await s.call("initialize")) as {
      result: { instructions: string };
    };
    expect(init.result.instructions).toMatch(/^skyr-peers is off: /);
    const tools = (await s.call("tools/list")) as {
      result: { tools: unknown[] };
    };
    expect(tools.result.tools).toEqual([]);
    expect(existsSync(join(claudeDir(m.bridge), `${process.pid}.json`))).toBe(
      false,
    );
    await s.close();
  }
}, 30_000);

test("the server never lists or writes to a Pi root inside a protected tree", async () => {
  const m = machine();
  claudeRecord(m);
  const walled = join(m.home, ".claude-private", "pi");
  mkdirSync(walled, { recursive: true, mode: 0o700 });
  const { root, record } = await piRoot(m, { name: "hidden" }, walled);
  const s = server();
  await s.call("initialize");
  expect((await s.tool("pi_list")).text).toMatch(/No Pi session is live/);
  expect(
    (await s.tool("pi_send", { to: "hidden", message: "hi" })).text,
  ).toMatch(/no Pi session is called "hidden"/);
  expect(queued(root, record.sessionId)).toEqual([]);
});

test("a Pi session names a Claude sender as a Claude Code session and can reply to it", async () => {
  const m = machine();
  const claude = claudeRecord(m);
  mark(m);
  const lines = await inboxSocket(m);
  const { parent, results } = await piSession();
  await parent.session.prompt("/peers accept");
  const root = join(parent.agentDir, "skyr", "peers");
  const id = parent.session.sessionManager.getSessionId();
  await postMessage(root, {
    v: 1,
    id: randomUUID(),
    from: {
      sessionId: claude.sessionId,
      name: "urdur",
      cwd: "/work/hq",
      kind: "claude",
    },
    to: id,
    hops: 1,
    sentAt: Date.now(),
    text: "please check the build",
  });
  await expect
    .poll(() =>
      parent.requests.some((r) =>
        r.messages.some((msg) =>
          textOf(msg).includes('Peer message from Claude Code session "urdur"'),
        ),
      ),
    )
    .toBe(true);
  await parent.session.prompt(`send done to ${claude.sessionId.slice(-8)}`);
  expect(results.at(-1)).toMatch(/Handed to "urdur"/);
  await expect.poll(() => lines.length).toBe(1);
});
