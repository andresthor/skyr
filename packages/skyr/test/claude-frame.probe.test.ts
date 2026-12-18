/**
 * Checks that the installed Claude Code still takes skyr's message line on its inbox socket. It
 * starts a throwaway `claude --model haiku` in a pseudo-terminal, sends one line through
 * `sendToClaude`, and looks for it in that session's transcript as a peer message. Run it after
 * every Claude Code update with `pnpm probe:claude`; the normal suite skips it.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { liveClaudePeers, sendToClaude } from "../src/peers/claude.js";

const NAME = `skyr-frame-probe-${randomBytes(3).toString("hex")}`;
const WAIT_MS = 60_000;
// The suite's setup points HOME at a scratch dir; the probe needs the user's real Claude Code
const HOME = userInfo().homedir;
const SESSIONS = join(HOME, ".claude", "sessions");

/** `look()`'s first defined answer, polled for up to `WAIT_MS`. */
async function waitFor<T>(what: string, look: () => T | undefined): Promise<T> {
  const until = Date.now() + WAIT_MS;
  for (;;) {
    const found = look();
    if (found !== undefined) return found;
    if (Date.now() > until)
      throw new Error(`no ${what} within ${WAIT_MS / 1000} s`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** The registry record of the live session named `NAME`, read raw so a mismatch can be shown whole. */
function ownRecord(): Record<string, unknown> | undefined {
  for (const file of readdirSync(SESSIONS)) {
    if (!file.endsWith(".json")) continue;
    try {
      const value = JSON.parse(readFileSync(join(SESSIONS, file), "utf8"));
      if (value?.name === NAME) return value;
    } catch {
      // a record being rewritten; the next poll reads it whole
    }
  }
  return undefined;
}

/** The transcript entry of the probe's line, if Claude Code wrote one. */
function delivered(sessionId: string, nonce: string): unknown {
  const projects = join(HOME, ".claude", "projects");
  for (const dir of readdirSync(projects)) {
    let raw: string;
    try {
      raw = readFileSync(join(projects, dir, `${sessionId}.jsonl`), "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      if (!line.includes(nonce)) continue;
      try {
        const entry = JSON.parse(line);
        if (entry.type === "user") return entry;
      } catch {
        // the line is still being written; the next poll reads it whole
      }
    }
  }
  return undefined;
}

test.runIf(process.env.SKYR_PROBE_CLAUDE === "1")(
  "the installed Claude Code takes skyr's message line as a peer message",
  { timeout: 3 * WAIT_MS },
  async () => {
    // The suite's setup points XDG_RUNTIME_DIR at a scratch dir too; Claude Code's sockets are here
    const runtime = `/run/user/${userInfo().uid}`;
    // `script` gives Claude Code the terminal an interactive session needs; no MCP servers, so an
    // installed skyr-peers never marks the probe for live Pi sessions to see
    const claude: ChildProcess = spawn(
      "script",
      [
        "-qfc",
        `claude --model haiku --strict-mcp-config -n ${NAME}`,
        "/dev/null",
      ],
      {
        detached: true,
        stdio: ["pipe", "ignore", "ignore"],
        env: { ...process.env, HOME, XDG_RUNTIME_DIR: runtime },
      },
    );
    onTestFinished(() => {
      if (claude.pid) process.kill(-claude.pid, "SIGTERM");
    });
    const record = await waitFor("registry record", ownRecord);
    // `script` starts Claude Code in a session of its own, out of reach of the group kill
    onTestFinished(() => {
      try {
        process.kill(Number(record.pid), "SIGTERM");
      } catch {
        // already gone
      }
    });
    // The marker a skyr-peers server would leave, in a scratch dir so no real Pi sees the probe
    const dir = mkdtempSync(join(tmpdir(), "skyr-probe-bridge-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "claude"));
    const bridge = { dir, runtime };
    const pid = Number(record.pid);
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    writeFileSync(
      join(dir, "claude", `${pid}.json`),
      JSON.stringify({
        v: 1,
        pid,
        procStart: stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19],
      }),
    );
    const peer = (await liveClaudePeers(SESSIONS, bridge)).find(
      (p) => p.pid === pid,
    );
    if (!peer)
      throw new Error(
        `Claude Code ${String(record.version)} registers a session skyr would not write to (peerProtocol ${String(record.peerProtocol)}, kind ${String(record.kind)}, socket ${String(record.messagingSocketPath)}); nothing was sent. Check its peer socket before changing skyr.`,
      );
    await waitFor("idle session", () =>
      ownRecord()?.status === "idle" ? true : undefined,
    );
    const nonce = randomBytes(8).toString("hex");
    await sendToClaude(peer, `skyr frame probe ${nonce}: reply with OK only.`);
    const entry = await waitFor("peer message in the transcript", () =>
      delivered(peer.sessionId, nonce),
    ).catch((error: unknown) => {
      throw new Error(
        `Claude Code ${String(record.version)} did not take skyr's message line (${String(error)}). Pi → Claude messages are lost until skyr's frame matches Claude Code's.`,
      );
    });
    expect(entry).toMatchObject({ origin: { kind: "peer" } });
  },
);
