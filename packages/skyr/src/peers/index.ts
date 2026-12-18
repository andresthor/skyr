/**
 * Peer messaging between the user's interactive Pi sessions, and from them to Claude Code
 * sessions that run skyr's `skyr-peers` server: `list_peers` and `send_peer` for the model,
 * `/peers` for the user, and the wiring of one inbox per session. Only TUI sessions take part: a
 * host over RPC (tengi) or a print run has no one to approve what arrives.
 */
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { isRecord } from "../guards.js";
import { logError } from "../log.js";
import { loadPi } from "../pi.js";
import {
  failedRow,
  messageComponent,
  plainRow,
  type Row,
  type ToolView,
  toolRenderers,
} from "../ui/row.js";
import type { Steps } from "../ui/steps.js";
import { clip, describeCause, oneLine, quoted } from "../ui/text.js";
import {
  announceRoot,
  type Bridge,
  carryHops,
  claudeSessionsDir,
  openBridge,
  walledProfile,
} from "./bridge.js";
import {
  type ClaudePeer,
  claudeState,
  claudeWording,
  liveClaudePeers,
  sendToClaude,
} from "./claude.js";
import {
  createPeerInbox,
  type PeerInbox,
  REPEAT_MS,
  senderName,
  unread,
} from "./inbox.js";
import {
  type Frame,
  INBOUND,
  type Inbound,
  isInbound,
  isLive,
  isSessionId,
  livePeers,
  MAX_HOPS,
  MAX_INBOX,
  MAX_TEXT,
  openRoot,
  type PeerRecord,
  postMessage,
  reap,
  removeOwnRecord,
  scanInbox,
  shortId,
  writeRecord,
} from "./store.js";
import { followVaka } from "./vaka.js";

const MESSAGE_TYPE = "skyr-peer";
/** The session entry that records this session's inbound policy; newest on the branch wins. */
const INBOUND_ENTRY = "skyr-peers-inbound";
const STATUS_KEY = "skyr-peers";
const PREVIEW_LINES = 6;
/** The most messages a session may send between two prompts its user typed. */
const MAX_SENDS = 20;
/** A held message longer than this, in characters or lines, is read in full before it can be delivered. */
const REVIEW_CHARS = 1_500;
const REVIEW_LINES = 30;
const DECISIONS = ["Deliver", "Drop", "Keep held"];

const off = (tool: string) =>
  new Error(
    `${tool}: peer messaging is off in this session (the user was told why when it started). Tell the user instead.`,
  );

/** The bridge to Claude Code sessions, or why there is none; a broken one is logged under `root`. */
function bridgeOf(root: string): Bridge | string {
  if (!process.env.XDG_RUNTIME_DIR) return "XDG_RUNTIME_DIR is not set";
  try {
    return openBridge();
  } catch (error: unknown) {
    logError(root, "peers", error);
    return describeCause(error);
  }
}

/** Runs the disk work of a tool call; a failure names the tool and the next step. */
async function onDisk<T>(tool: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error: unknown) {
    throw new Error(
      `${tool}: the peers directory failed (${describeCause(error)}). Tell the user; do not retry.`,
    );
  }
}

const SendParams = Type.Object({
  to: Type.String({
    description:
      "The peer's name or id as list_peers shows it, a Pi session or a Claude Code session; any run of 4 or more characters of its full session id also does.",
  }),
  message: Type.String({
    description: `What to tell the peer, as plain text; at most ${MAX_TEXT} characters. Name what you want back, if anything.`,
  }),
});

const policyWords: Record<Inbound, string> = {
  hold: "holds peer messages until its user approves each one",
  accept: "accepts peer messages",
  refuse: "refuses peer messages",
};

interface Active {
  root: string;
  inbox: PeerInbox;
  record: PeerRecord;
  /** Where Claude Code sessions are marked, or why none can be reached from here. */
  bridge: Bridge | string;
}

/** Someone `send_peer` can address: a Pi session's record or a Claude Code session. */
type Target =
  | { kind: "pi"; name: string; sessionId: string; record: PeerRecord }
  | {
      kind: "claude";
      name: string;
      sessionId: string;
      peer: ClaudePeer;
      bridge: Bridge;
    };

/** The name a session goes by: its Pi name, else its folder and the end of its id. */
const nameOf = (name: string | undefined, cwd: string, sessionId: string) =>
  oneLine(
    name?.trim() || `${basename(cwd) || "pi"}-${sessionId.slice(-4)}`,
    60,
  );

/** The newest inbound policy the active branch records; `hold` when it records none. */
function inboundOf(ctx: ExtensionContext): Inbound {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry?.type !== "custom" || entry.customType !== INBOUND_ENTRY)
      continue;
    const { data } = entry;
    if (isRecord(data) && isInbound(data.inbound)) return data.inbound;
  }
  return "hold";
}

/** Ids of every peer message recorded in the session, on any branch. */
function deliveredIds(ctx: ExtensionContext): Set<string> {
  const ids = new Set<string>();
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type !== "custom_message" || entry.customType !== MESSAGE_TYPE)
      continue;
    if (!Array.isArray(entry.details)) continue;
    for (const id of entry.details) if (typeof id === "string") ids.add(id);
  }
  return ids;
}

function peerLine(t: Target): string {
  return t.kind === "pi"
    ? `- ${quoted(t.name, 60)} (session ${shortId(t.sessionId)}) in ${quoted(t.record.cwd, 200)}: ${t.record.status}, ${policyWords[t.record.inbound]}`
    : `- ${quoted(t.name, 60)} (Claude Code, session ${shortId(t.sessionId)}) in ${quoted(t.peer.cwd, 200)}: ${claudeState(t.peer.status)}`;
}

const piTarget = (record: PeerRecord): Target => ({
  kind: "pi",
  name: record.name,
  sessionId: record.sessionId,
  record,
});

const claudeTargets = (bridge: Bridge, peers: ClaudePeer[]): Target[] =>
  peers.map((peer) => ({
    kind: "claude",
    name: peer.name,
    sessionId: peer.sessionId,
    peer,
    bridge,
  }));

/**
 * The one live peer `to` names: its name or its session id, whole or as shown, else a unique part
 * of its session id of 4 characters or more.
 */
function resolve(peers: readonly Target[], to: string): Target {
  const exact = peers.filter(
    (p) => p.name === to || p.sessionId === to || shortId(p.sessionId) === to,
  );
  const matches =
    exact.length > 0
      ? exact
      : to.length >= 4
        ? peers.filter((p) => p.sessionId.includes(to))
        : [];
  if (matches.length === 1) return matches[0] as Target;
  if (matches.length > 1)
    throw new Error(
      `send_peer: ${quoted(to, 60)} names ${matches.length} peers; pass one of their full session ids: ${matches.map((p) => `${quoted(p.sessionId, 128)} (${quoted(p.name, 60)})`).join(", ")}.`,
    );
  const listing =
    peers.length === 0
      ? "No other session is live; nobody can be messaged."
      : `Live peers:\n${peers.map(peerLine).join("\n")}`;
  throw new Error(
    `send_peer: no live peer is called ${quoted(to, 60)}. ${listing}`,
  );
}

function sendRow({ args, settled }: ToolView<Static<typeof SendParams>>): Row {
  const head = {
    verb: "message",
    subjectKind: "text",
    subject: [oneLine(args.to ?? "", 60)],
  } as const;
  if (!settled) return { head: { ...head, mark: "running", facts: [] } };
  return settled.isError
    ? failedRow(head, settled, "send_peer")
    : plainRow(head, settled, "send_peer");
}

function listRow({ settled }: ToolView<Record<string, never>>): Row {
  const head = {
    verb: "peers",
    subjectKind: "text",
    subject: ["live sessions"],
  } as const;
  if (!settled) return { head: { ...head, mark: "running", facts: [] } };
  return settled.isError
    ? failedRow(head, settled, "list_peers")
    : plainRow(head, settled, "list_peers");
}

/**
 * Registers peer messaging. `self` is this Pi's `identify(process.pid)` token; without it no
 * record can be told apart from a reused pid, so peers stay off.
 */
export function registerPeers(
  pi: ExtensionAPI,
  self: string | undefined,
  steps: Steps,
): void {
  let active: Active | undefined;

  const complain = (error: unknown) => {
    if (active) logError(active.root, "peers", error);
  };

  /** Rewrites this session's record with `patch`; a failure is logged, not thrown. */
  async function publish(patch: Partial<PeerRecord> = {}): Promise<void> {
    if (!active) return;
    active.record = { ...active.record, ...patch, updatedAt: Date.now() };
    await writeRecord(active.root, active.record).catch(complain);
  }

  function status(ctx: ExtensionContext): void {
    if (!active) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const held = active.inbox.held().length;
    const waiting = active.inbox.waiting();
    const parts = [
      ...(held > 0 ? [`${held} held`] : []),
      ...(waiting > 0 ? [`${waiting} waiting for your next prompt`] : []),
    ];
    ctx.ui.setStatus(
      STATUS_KEY,
      parts.length > 0 ? `peers: ${parts.join(", ")}` : undefined,
    );
  }

  /** Runs `work` off Pi's handler, logging what it throws. */
  const later = (work: () => Promise<void>) =>
    setTimeout(() => void work().catch(complain), 0);

  pi.registerMessageRenderer(MESSAGE_TYPE, (message, options, theme) =>
    messageComponent(theme, message, options, PREVIEW_LINES, () => undefined),
  );

  /** The Claude Code sessions this session can reach as targets, or why it can reach none. */
  async function claudePeers(
    bridge: Bridge | string,
  ): Promise<Target[] | string> {
    if (typeof bridge === "string") return bridge;
    return claudeTargets(
      bridge,
      await liveClaudePeers(claudeSessionsDir(), bridge),
    );
  }

  pi.registerTool({
    name: "list_peers",
    label: "List Peers",
    description:
      "List the user's other live interactive Pi sessions, and the Claude Code sessions that take messages from Pi, you can message with send_peer: name, folder, state, and for a Pi session whether it accepts, holds or refuses peer messages.",
    promptSnippet:
      "List the user's other live Pi sessions, and Claude Code sessions to message",
    parameters: Type.Object({}),
    exposure: "model-only",
    prepareLoadout: () =>
      active ? undefined : { hiddenDeclarations: ["list_peers"] },
    async execute() {
      if (!active || !self) throw off("list_peers");
      const { root, record: own, bridge } = active;
      const peers = (
        await onDisk("list_peers", () =>
          livePeers(root, (r) => isLive(r, self)),
        )
      )
        .filter((p) => p.sessionId !== own.sessionId)
        .map(piTarget);
      const claude = await onDisk("list_peers", () => claudePeers(bridge));
      const text = [
        `You are ${quoted(own.name, 60)} (session ${shortId(own.sessionId)}); this session ${policyWords[own.inbound]}.`,
        peers.length === 0
          ? "No other Pi session is live."
          : `Live peers:\n${peers.map(peerLine).join("\n")}`,
        typeof claude === "string"
          ? `Claude Code sessions cannot be reached from here: ${claude}.`
          : claude.length === 0
            ? "No Claude Code session takes messages from Pi."
            : `Claude Code sessions (each applies its own rules to what arrives: one in auto mode reads it, one that bypasses permissions holds it for its user):\n${claude.map(peerLine).join("\n")}`,
      ].join("\n");
      return {
        content: [{ type: "text", text }],
        details: {
          peers: peers.length,
          claude: typeof claude === "string" ? 0 : claude.length,
        },
      };
    },
    ...toolRenderers<Record<string, never>>(listRow, undefined, steps),
  });

  pi.registerTool({
    name: "send_peer",
    label: "Send Peer",
    description:
      "Send a message to another of the user's live Pi sessions, or to a Claude Code session list_peers shows. It reaches that session's model as a message from a peer, not from its user; depending on its rules it is delivered at once, held for its user, or refused. Replies, if any, arrive later as peer messages; do not wait or poll for one.",
    promptSnippet:
      "Message another of the user's live Pi or Claude Code sessions",
    promptGuidelines: [
      "Send a peer message only when the user asked you to coordinate with another session, or the task clearly needs it; never to chat, acknowledge or thank.",
    ],
    parameters: SendParams,
    exposure: "model-only",
    // Its limits read counts that a call raises only after its awaits; parallel calls would all pass
    executionMode: "sequential",
    prepareLoadout: () =>
      active ? undefined : { hiddenDeclarations: ["send_peer"] },
    async execute(_id, params) {
      if (!active || !self) throw off("send_peer");
      const { root, inbox, record: own, bridge } = active;
      const text = params.message;
      if (text.trim() === "")
        throw new Error("send_peer: the message is empty; say something.");
      if (text.length > MAX_TEXT)
        throw new Error(
          `send_peer: the message has ${text.length} characters; the limit is ${MAX_TEXT}. Shorten it, or write the detail to a file and send its path.`,
        );
      const hops = inbox.chain() + 1;
      if (hops > MAX_HOPS)
        throw new Error(
          `send_peer: this would be message ${hops} in a chain of peer messages since the user last typed; the limit is ${MAX_HOPS}. Stop messaging peers and tell the user where things stand.`,
        );
      if (inbox.sends() >= MAX_SENDS)
        throw new Error(
          `send_peer: this session has sent ${MAX_SENDS} peer messages since the user last typed, the limit. Stop and ask the user before sending more.`,
        );
      const peers = await onDisk("send_peer", () =>
        livePeers(root, (r) => isLive(r, self)),
      );
      const claude = await onDisk("send_peer", () => claudePeers(bridge));
      const found = resolve(
        [
          ...peers.filter((p) => p.sessionId !== own.sessionId).map(piTarget),
          ...(typeof claude === "string" ? [] : claude),
        ],
        params.to,
      );
      if (inbox.sentRecently(found.sessionId, text))
        throw new Error(
          `send_peer: you sent this same text to ${quoted(found.name, 60)} within the last ${REPEAT_MS / 60_000} minutes; a repeat is not sent again. Do not resend it; if something changed, say what, or tell the user.`,
        );
      if (found.kind === "claude") {
        const from = { sessionId: own.sessionId, name: own.name, cwd: own.cwd };
        try {
          await sendToClaude(found.peer, claudeWording(from, text));
        } catch (error: unknown) {
          throw new Error(
            `send_peer: ${quoted(found.name, 60)} did not take the message (${describeCause(error)}); it may have just ended. Tell the user if it matters; do not retry.`,
          );
        }
        inbox.recordSend(found.sessionId, text);
        await carryHops(found.bridge, found.peer.pid, hops, Date.now()).catch(
          complain,
        );
        return {
          content: [
            {
              type: "text",
              text: `Handed to ${quoted(found.name, 60)}, a Claude Code session. It applies its own rules: in auto mode it reads it at its next step or starts a turn; if it bypasses permissions, it holds it for its user, who may let it expire. You are not told which. A reply, if any, arrives as a peer message; do not wait or poll for it.`,
            },
          ],
          details: { to: found.name, kind: "claude" },
        };
      }
      const target = found.record;
      if (target.inbound === "refuse")
        throw new Error(
          `send_peer: ${quoted(target.name, 60)} refuses peer messages. Tell the user if it matters; do not retry.`,
        );
      const queued = await onDisk("send_peer", () =>
        scanInbox(root, target.sessionId),
      );
      if (queued.length >= MAX_INBOX)
        throw new Error(
          `send_peer: ${quoted(target.name, 60)} has ${queued.length} messages it has not dealt with. Do not send more; tell the user.`,
        );
      const frame: Frame = {
        v: 1,
        id: randomUUID(),
        from: { sessionId: own.sessionId, name: own.name, cwd: own.cwd },
        to: target.sessionId,
        hops,
        sentAt: Date.now(),
        text,
      };
      await onDisk("send_peer", () => postMessage(root, frame));
      inbox.recordSend(target.sessionId, text);
      const outcome =
        target.inbound === "hold"
          ? `${quoted(target.name, 60)} holds peer messages until its user approves each one, unless its limits refuse this one (repeats, how many are held); you are not told either way.`
          : `${quoted(target.name, 60)} accepts peer messages: unless its limits refuse this one (repeats, chain length, rate), it reads it at its next step, or starts a turn if idle. You are not told when it has read it.`;
      return {
        content: [
          {
            type: "text",
            text: `Queued in ${quoted(target.name, 60)}'s inbox. ${outcome} A reply, if any, arrives as a peer message; do not wait or poll for it.`,
          },
        ],
        details: { to: target.name, id: frame.id, inbound: target.inbound },
      };
    },
    ...toolRenderers<Static<typeof SendParams>>(sendRow, undefined, steps),
  });

  pi.registerCommand("peers", {
    description:
      "Review peer messages held for you; `/peers accept|hold|refuse` sets how this session takes them",
    // A whole verb offers nothing, so Pi's Enter runs the command instead of applying a completion
    getArgumentCompletions: (prefix) =>
      isInbound(prefix.trim())
        ? null
        : INBOUND.filter((m) => m.startsWith(prefix.trim())).map((m) => ({
            value: m,
            label: m,
          })),
    handler: async (args, ctx) => {
      if (!active) {
        ctx.ui.notify(
          "peers: off in this session (only interactive sessions take part)",
          "warning",
        );
        return;
      }
      const verb = args.trim();
      if (verb !== "") {
        if (!isInbound(verb)) {
          ctx.ui.notify(
            `peers: ${quoted(verb, 40)} is not a policy; use ${INBOUND.join(", ")}`,
            "warning",
          );
          return;
        }
        pi.appendEntry(INBOUND_ENTRY, { inbound: verb });
        await publish({ inbound: verb });
        await active.inbox.policyChanged();
        ctx.ui.notify(`peers: this session now ${policyWords[verb]}`, "info");
        return;
      }
      const { inbox, record } = active;
      inbox.block("review", true);
      try {
        // Picks up what the watcher may have missed; the review block keeps it from starting a turn
        await inbox.scan();
        const held = inbox.held();
        if (held.length === 0) {
          ctx.ui.notify(
            `peers: you are ${quoted(record.name, 60)}; this session ${policyWords[record.inbound]}; nothing is held`,
            "info",
          );
          return;
        }
        for (const [i, message] of held.entries()) {
          const head = `Peer message ${i + 1} of ${held.length}, from ${senderName(message.from)} in ${quoted(message.from.cwd, 120)}`;
          const lines = message.text.split("\n");
          // Deliver sends the whole text, so a message too long to show is read in full first
          const long =
            message.text.length > REVIEW_CHARS || lines.length > REVIEW_LINES;
          let choice = await ctx.ui.select(
            long
              ? `${head}:\n\n${clip(lines.slice(0, REVIEW_LINES).join("\n"), REVIEW_CHARS)}\n\n(${message.text.length} characters in all; read it all to deliver it)`
              : `${head}:\n\n${message.text}`,
            long ? ["Read it all", "Drop", "Keep held"] : DECISIONS,
          );
          if (choice === "Read it all") {
            await ctx.ui.editor(
              `${head} (edits here are not sent)`,
              message.text,
            );
            choice = await ctx.ui.select(
              `Deliver the message from ${senderName(message.from)} you just read?`,
              DECISIONS,
            );
          }
          if (choice === undefined) break;
          if (choice === "Keep held") continue;
          await inbox.decide(message.id, choice === "Deliver");
        }
      } finally {
        inbox.block("review", false);
        status(ctx);
      }
    },
  });

  // A message vaka's page sent counts as typed by the person
  let fromVaka: ReturnType<typeof followVaka> | undefined;

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    fromVaka ??= followVaka(pi.events);
    if (!self) {
      ctx.ui.notify(
        "skyr: peer messaging is off because ps cannot identify this Pi process",
        "warning",
      );
      return;
    }
    const walled = walledProfile();
    if (walled) {
      ctx.ui.notify(`skyr: peer messaging is off: ${walled}`, "warning");
      return;
    }
    const sessionId = ctx.sessionManager.getSessionId();
    let root: string;
    try {
      if (!isSessionId(sessionId))
        throw new Error(
          `the session id ${quoted(sessionId, 40)} is not a plain name`,
        );
      root = openRoot((await loadPi()).getAgentDir());
    } catch (error: unknown) {
      ctx.ui.notify(
        `skyr: peer messaging is off: ${error instanceof Error ? error.message : String(error)}`,
        "warning",
      );
      return;
    }
    const record: PeerRecord = {
      v: 1,
      sessionId,
      name: nameOf(pi.getSessionName(), ctx.cwd, sessionId),
      cwd: ctx.cwd,
      pid: process.pid,
      token: self,
      status: "idle",
      inbound: inboundOf(ctx),
      updatedAt: Date.now(),
    };
    const inbox = createPeerInbox({
      root,
      sessionId,
      inbound: () => active?.record.inbound ?? "hold",
      send: (text, ids, triggerTurn) =>
        pi.sendMessage(
          {
            customType: MESSAGE_TYPE,
            content: [{ type: "text", text }],
            display: true,
            details: ids,
          },
          { triggerTurn },
        ),
      isIdle: () => ctx.isIdle(),
      deliveredIds: () => deliveredIds(ctx),
      notify: (text, level) => ctx.ui.notify(text, level),
      changed: () => status(ctx),
    });
    const bridge = bridgeOf(root);
    active = { root, inbox, record, bridge };
    // Lets the Claude Code side find this profile's sessions
    if (typeof bridge !== "string")
      await announceRoot(bridge, root).catch(complain);
    await publish();
    void reap(root, Date.now());
    await inbox.start();
    status(ctx);
  });

  pi.on("session_shutdown", async (event) => {
    const was = active;
    active = undefined;
    if (!was) return;
    was.inbox.stop();
    // A reload starts this session again in this process, which rewrites the record
    if (event.reason !== "reload")
      await removeOwnRecord(
        was.root,
        was.record.sessionId,
        was.record.pid,
        was.record.token,
      ).catch((error) => logError(was.root, "peers", error));
  });

  pi.on("session_info_changed", async (_event, ctx) => {
    if (!active) return;
    await publish({
      name: nameOf(pi.getSessionName(), ctx.cwd, active.record.sessionId),
    });
  });

  pi.on("agent_start", async () => {
    active?.inbox.runStarted();
    await publish({ status: "busy" });
  });
  pi.on("turn_start", () => active?.inbox.turnStarted());
  pi.on("agent_before_settle", (event) => {
    if (!active) return;
    active.inbox.settling();
    // A peer message the run took in after its last answer is read before it settles
    return unread(event.context, MESSAGE_TYPE) ? { continue: true } : undefined;
  });
  pi.on("agent_settled", async (event) => {
    if (!active) return;
    await active.inbox.settled(event.aborted);
    await publish({ status: "idle" });
  });
  // Pi is still busy while these handlers run, so the retry waits a tick
  const retry = () => {
    const inbox = active?.inbox;
    if (inbox) later(() => inbox.deliver());
  };
  pi.on("session_compact", retry);
  pi.on("session_compact_failed", retry);
  pi.on("session_tree", async (_event, ctx) => {
    // The policy is an entry on the branch, so moving in the tree may change it
    await publish({ inbound: inboundOf(ctx) });
    await active?.inbox.policyChanged();
    retry();
  });
  pi.on("ui_prompt_start", () => active?.inbox.block("dialog", true));
  pi.on("ui_prompt_end", () => active?.inbox.block("dialog", false));
  pi.on("input", async (event) => {
    const typed =
      event.source === "interactive" ||
      (event.source === "extension" && fromVaka?.take(event.text) === true);
    if (typed) await active?.inbox.userTyped();
  });
}
