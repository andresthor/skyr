/**
 * `skyr-peers`, the MCP server Claude Code runs for each session: `pi_list` and `pi_send` reach
 * the user's Pi sessions through their inboxes, which hold, deliver or refuse as for any peer.
 * It speaks MCP's stdio JSON-RPC itself and loads with plain Node, without Pi.
 *
 * It serves only the interactive Claude Code session that started it, on the default profile;
 * while it does, a marker in the bridge lets Pi sessions message that session back.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { isRecord } from "../guards.js";
import { quoted } from "../ui/plain-text.js";
import {
  announcedRoots,
  type Bridge,
  carriedHops,
  claudeSessionsDir,
  mark,
  openBridge,
  procStart,
  readClaudeRecord,
  sendsFile,
  unmarkOwn,
  walledProfile,
} from "./bridge.js";
import {
  type Frame,
  isLive,
  livePeers,
  MAX_HOPS,
  MAX_INBOX,
  MAX_TEXT,
  matchPeers,
  type PeerRecord,
  postMessage,
  scanInbox,
  shortId,
  writeAtomic,
} from "./store.js";

/** The most messages one Claude Code session sends in `WINDOW_MS`; it cannot see its user type. */
const MAX_SENDS = 20;
const WINDOW_MS = 10 * 60 * 1000;
/** This server among any others the same session starts, as its marker names it. */
const SERVER = randomUUID();
/** How long Claude Code may take to write its session record after starting this server. */
const IDENTIFY_MS = 5_000;

const q = (text: string) => quoted(text, 200);

interface Self {
  pid: number;
  /** Its process start time, as its record and `/proc` both give it. */
  start: string;
  sessionId: string;
  name: string;
  cwd: string;
}

/**
 * The Claude Code session process `pid` runs, if its record names that very process: undefined
 * while there is none (it may not be written yet), and why not when it is not interactive. Read
 * at every call, so a `/rename` follows.
 */
async function parentSession(pid: number): Promise<Self | string | undefined> {
  const record = await readClaudeRecord(claudeSessionsDir(), pid);
  if (
    !record ||
    typeof record.procStart !== "string" ||
    record.procStart !== procStart(pid)
  )
    return undefined;
  if (record.kind !== "interactive")
    return "it was started by a Claude Code run that is not interactive (a print run or an SDK session)";
  const { sessionId, name, cwd } = record;
  return { pid, start: record.procStart, sessionId, name, cwd };
}

interface Sent {
  sends: number[];
  recent: { key: string; at: number }[];
}

async function readSent(bridge: Bridge, pid: number): Promise<Sent> {
  try {
    const value: unknown = JSON.parse(
      await readFile(sendsFile(bridge, pid), "utf8"),
    );
    if (
      isRecord(value) &&
      Array.isArray(value.sends) &&
      Array.isArray(value.recent)
    )
      return {
        sends: value.sends.filter((t): t is number => typeof t === "number"),
        recent: value.recent.filter(
          (r): r is Sent["recent"][number] =>
            isRecord(r) &&
            typeof r.key === "string" &&
            typeof r.at === "number",
        ),
      };
  } catch {
    // none yet, or unreadable: counting starts again
  }
  return { sends: [], recent: [] };
}

const repeatKey = (to: string, text: string) =>
  createHash("sha256").update(`${to}\0${text}`).digest("hex");

interface PiPeer {
  root: string;
  record: PeerRecord;
}

/** Every live Pi session in every announced root. */
async function piPeers(bridge: Bridge): Promise<PiPeer[]> {
  const peers: PiPeer[] = [];
  for (const root of await announcedRoots(bridge))
    for (const record of await livePeers(root, (r) => isLive(r, undefined)))
      peers.push({ root, record });
  return peers;
}

const policyWords = {
  hold: "holds messages until its user approves each one",
  accept: "accepts messages",
  refuse: "refuses messages",
} as const;

const peerLine = ({ record: r }: PiPeer) =>
  `- ${q(r.name)} (id ${shortId(r.sessionId)}) in ${q(r.cwd)}: ${r.status}, ${policyWords[r.inbound]}`;

/** The one Pi session `to` names, by `matchPeers`'s rule. */
function resolve(peers: PiPeer[], to: string): PiPeer {
  const matches = matchPeers(
    peers.map((peer) => ({
      name: peer.record.name,
      sessionId: peer.record.sessionId,
      cwd: peer.record.cwd,
      peer,
    })),
    to,
  ).map((m) => m.peer);
  if (matches.length === 1) return matches[0] as PiPeer;
  if (matches.length > 1)
    throw new Error(
      `${q(to)} names ${matches.length} Pi sessions; pass one of their full ids: ${matches.map(({ record: r }) => `${q(r.sessionId)} (${q(r.name)})`).join(", ")}.`,
    );
  throw new Error(
    peers.length === 0
      ? `no Pi session is called ${q(to)}; none is live.`
      : `no Pi session is called ${q(to)}. Live Pi sessions:\n${peers.map(peerLine).join("\n")}`,
  );
}

async function list(bridge: Bridge): Promise<string> {
  const peers = await piPeers(bridge);
  return peers.length === 0
    ? "No Pi session is live. Pi sessions take part when they run skyr in a terminal."
    : `Live Pi sessions (message one with pi_send):\n${peers.map(peerLine).join("\n")}`;
}

async function send(
  bridge: Bridge,
  self: Self,
  to: string,
  text: string,
): Promise<string> {
  if (text.trim() === "")
    throw new Error("the message is empty; say something.");
  if (text.length > MAX_TEXT)
    throw new Error(
      `the message has ${text.length} characters; the limit is ${MAX_TEXT}. Shorten it, or write the detail to a file and send its path.`,
    );
  const now = Date.now();
  const hops = (await carriedHops(bridge, self.pid, now)) + 1;
  if (hops > MAX_HOPS)
    throw new Error(
      `this would be message ${hops} in a chain of peer messages with Pi sessions; the limit is ${MAX_HOPS}. Stop messaging them and tell your user where things stand; the count lapses 10 minutes after the last Pi message.`,
    );
  const sent = await readSent(bridge, self.pid);
  sent.sends = sent.sends.filter((t) => now - t < WINDOW_MS);
  sent.recent = sent.recent.filter((r) => now - r.at < WINDOW_MS);
  if (sent.sends.length >= MAX_SENDS)
    throw new Error(
      `this session sent ${MAX_SENDS} messages to Pi sessions in the last 10 minutes, the limit. Stop and ask your user before sending more.`,
    );
  const target = resolve(await piPeers(bridge), to);
  const { record, root } = target;
  const key = repeatKey(record.sessionId, text);
  if (sent.recent.some((r) => r.key === key))
    throw new Error(
      `you sent this same text to ${q(record.name)} within the last 10 minutes; a repeat is not sent again. Do not resend it; if something changed, say what, or tell your user.`,
    );
  if (record.inbound === "refuse")
    throw new Error(
      `${q(record.name)} refuses peer messages. Tell your user if it matters; do not retry.`,
    );
  if ((await scanInbox(root, record.sessionId)).length >= MAX_INBOX)
    throw new Error(
      `${q(record.name)} has ${MAX_INBOX} or more messages it has not dealt with. Do not send more; tell your user.`,
    );
  const frame: Frame = {
    v: 1,
    id: randomUUID(),
    from: {
      sessionId: self.sessionId,
      name: self.name,
      cwd: self.cwd,
      kind: "claude",
    },
    to: record.sessionId,
    hops,
    sentAt: now,
    text,
  };
  await postMessage(root, frame);
  sent.sends.push(now);
  sent.recent.push({ key, at: now });
  await writeAtomic(sendsFile(bridge, self.pid), JSON.stringify(sent));
  const outcome =
    record.inbound === "hold"
      ? "It holds peer messages until its user approves each one, so a reply may take a while."
      : "It accepts peer messages: it reads it at its next step, or starts a turn if idle.";
  return `Queued in ${q(record.name)}'s inbox. ${outcome} You are not told when it is read. A reply, if any, arrives as a message from that Pi session; do not wait, poll or resend.`;
}

/** Sends one at a time: each reads and rewrites the session's send counts, which a parallel send would miss. */
let sending: Promise<unknown> = Promise.resolve();
function sendInTurn(...args: Parameters<typeof send>): Promise<string> {
  const run = sending.then(() => send(...args));
  sending = run.catch(() => undefined);
  return run;
}

const TOOLS = [
  {
    name: "pi_list",
    description:
      "List the user's live Pi coding-agent sessions on this machine: name, id, folder, busy or idle, and whether each accepts, holds or refuses messages. Pi sessions are not in ListAgents; message them with pi_send.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "pi_send",
    description:
      "Send a message to one of the user's live Pi sessions (see pi_list), or reply to a message from one. It reaches that session's model as a message from a peer, not from its user; depending on its policy it is delivered, held for its user, or refused. Send only when the user asked you to coordinate with it or the task clearly needs it; never to chat, acknowledge or thank.",
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "string",
          description:
            "The Pi session's name or id, as pi_list or its message shows it.",
        },
        message: {
          type: "string",
          description: `What to tell it, as plain text; at most ${MAX_TEXT} characters. Name what you want back, if anything.`,
        },
      },
      required: ["to", "message"],
      additionalProperties: false,
    },
  },
];

/** What the server can do: serve the Claude Code process `pid`, or say why it serves nothing. */
type Serving = { bridge: Bridge; pid: number } | { off: string };

async function serving(pid: number): Promise<Serving> {
  const walled = walledProfile();
  if (walled)
    return { off: `this Claude Code session ${walled.replace(/^it /, "")}` };
  let bridge: Bridge;
  try {
    bridge = openBridge();
  } catch (error: unknown) {
    return { off: error instanceof Error ? error.message : String(error) };
  }
  const until = Date.now() + IDENTIFY_MS;
  for (;;) {
    const self = await parentSession(pid);
    if (typeof self === "string") return { off: self };
    if (self) {
      try {
        await mark(bridge, pid, self.start, SERVER);
      } catch (error: unknown) {
        return {
          off: `it cannot mark this session (${error instanceof Error ? error.message : String(error)})`,
        };
      }
      return { bridge, pid };
    }
    if (Date.now() > until)
      return {
        off: "it was not started by an interactive Claude Code session on the default profile",
      };
    await new Promise((r) => setTimeout(r, 250));
  }
}

type Reply = { result: unknown } | { error: { code: number; message: string } };

async function handle(
  method: string,
  params: Record<string, unknown>,
  state: Promise<Serving>,
): Promise<Reply> {
  if (method === "initialize") {
    const s = await state;
    return {
      result: {
        protocolVersion:
          typeof params.protocolVersion === "string"
            ? params.protocolVersion
            : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "skyr-peers", version: "1" },
        instructions:
          "off" in s
            ? `skyr-peers is off: ${s.off}.`
            : "The user's Pi coding-agent sessions are not in ListAgents, and SendMessage cannot reach them: use pi_list and pi_send. A message from a Pi session names its id; reply with pi_send to that id.",
      },
    };
  }
  if (method === "ping") return { result: {} };
  if (method === "tools/list") {
    const s = await state;
    return { result: { tools: "off" in s ? [] : TOOLS } };
  }
  if (method === "tools/call") {
    const s = await state;
    const name = params.name;
    const args = isRecord(params.arguments) ? params.arguments : {};
    const text = (t: string, isError = false) => ({
      result: { content: [{ type: "text", text: t }], isError },
    });
    if ("off" in s) return text(`skyr-peers is off: ${s.off}.`, true);
    try {
      const self = await parentSession(s.pid);
      if (typeof self !== "object")
        return text(
          "skyr-peers cannot tell which Claude Code session this is any more. Tell your user.",
          true,
        );
      if (name === "pi_list") return text(await list(s.bridge));
      if (name === "pi_send") {
        if (typeof args.to !== "string" || typeof args.message !== "string")
          return text("pi_send needs `to` and `message` as text.", true);
        return text(await sendInTurn(s.bridge, self, args.to, args.message));
      }
      return text(`skyr-peers has no tool ${q(String(name))}.`, true);
    } catch (error: unknown) {
      return text(
        `${String(name)}: ${error instanceof Error ? error.message : String(error)}`,
        true,
      );
    }
  }
  return { error: { code: -32601, message: `no method ${method}` } };
}

/** Serves MCP on stdin and stdout until Claude Code closes stdin. */
export function serve(): void {
  // Read once: once Claude Code exits, this process's parent is whoever adopted it
  const state = serving(process.ppid);
  const pending = new Set<Promise<void>>();
  const stop = () => {
    void Promise.all([state, ...pending]).then(([s]) => {
      if (!("off" in s)) unmarkOwn(s.bridge, s.pid, SERVER);
      process.exit(0);
    });
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  const lines = createInterface({ input: process.stdin });
  lines.on("close", stop);
  lines.on("line", (line) => {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(message) || typeof message.method !== "string") return;
    const { id, method } = message;
    const params = isRecord(message.params) ? message.params : {};
    const answered = handle(method, params, state).then((reply) => {
      // A notification carries no id and gets no answer
      if (id === undefined || id === null) return;
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, ...reply })}\n`,
      );
    });
    pending.add(answered);
    void answered.finally(() => pending.delete(answered));
  });
}
