/** The subprocess runner: one child process per run, talking the job-dir file protocol. */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isRecord } from "../../guards.js";
import {
  PROTOCOL,
  readSnapshot,
  readStoredResult,
  writeJson,
  zeroUsage,
} from "./protocol.js";
import type { ChildResult, Heard, Runner } from "./types.js";

/** Milliseconds a child gets between SIGTERM and SIGKILL once its abort fires. */
export const GRACE_MS = 3_000;
/** Heartbeat age that marks a row stalled; nothing kills a stalled child. */
const STALLED_MS = 15_000;
const POLL_MS = 500;

const abortedResult = (): ChildResult => ({
  status: "aborted",
  text: undefined,
  error: undefined,
  usage: zeroUsage(),
  sessionFile: undefined,
});

/** The actual exit code of a child: null on a signal death. */
const exited = (child: ReturnType<typeof spawn>): Promise<number | null> =>
  new Promise((resolve) => child.once("exit", (code) => resolve(code)));

/**
 * Builds the subprocess runner against a child entry that ships beside this module. The
 * caller selects it: a smoke probe and the platform decide capability, not a version.
 */
export function processRunner(
  entryPath: string,
  o?: { stalledMs?: number; loader?: string[] },
): Runner {
  return {
    run(spec, signal, onEvent, listen) {
      return (async () => {
        if (platform() === "win32")
          throw new Error("no subprocess runner on this platform");
        // A continued child's saved session sits in the dir its first run was given
        const sessionDir =
          spec.session === undefined
            ? undefined
            : "dir" in spec.session
              ? spec.session.dir
              : dirname(spec.session.resume);
        const jobDir =
          sessionDir !== undefined
            ? join(sessionDir, "jobs", spec.id)
            : await mkdtemp(join(tmpdir(), "skyr-job-"));
        await mkdir(jobDir, { recursive: true });
        await writeJson(join(jobDir, "spec.json"), spec);

        const child = spawn(
          process.execPath,
          [...(o?.loader ?? []), entryPath, jobDir],
          {
            // Nothing raw reaches the parent's terminal; the tail below explains what stays.
            stdio: ["pipe", "ignore", "pipe"],
            env: process.env,
          },
        );
        // A child that has ended, or closed its end, costs the message and nothing else (EPIPE)
        child.stdin?.on("error", () => undefined);
        listen?.((message) => {
          if (child.stdin?.writable)
            child.stdin.write(
              `${JSON.stringify({ v: PROTOCOL, ...message })}\n`,
            );
        });
        // Kept to a report-sized tail: the child's stderr joins only a failure message.
        let stderr = "";
        child.stderr?.on("data", (chunk: Buffer) => {
          stderr = (stderr + chunk.toString("utf8")).slice(-400);
        });

        const last = { turns: 0, toolCalls: 0 };
        const heard = new Map<string, Heard>();
        let stalled = false;
        const stalledMs = o?.stalledMs ?? STALLED_MS;
        const report = async () => {
          const snap = await readFile(
            join(jobDir, "activity.json"),
            "utf8",
          ).then(readSnapshot, () => undefined);
          if (snap === undefined) return;
          for (const [id, state] of Object.entries(
            isRecord(snap.inbox) ? snap.inbox : {},
          )) {
            // Polls can overlap: an older one never takes back `read`
            const before = heard.get(id);
            if (before === state || before === "read") continue;
            if (state !== "taken" && state !== "read") continue;
            heard.set(id, state);
            onEvent({ type: "heard", id, state });
          }
          while (snap.toolCalls > last.toolCalls) {
            // Delta tool calls share the snapshot's latest tool name.
            onEvent({ type: "tool", name: snap.activity ?? "" });
            last.toolCalls += 1;
          }
          while (snap.turns > last.turns) {
            last.turns += 1;
            onEvent({
              type: "turn",
              usage: {
                input: snap.tokens,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: snap.tokens,
                cost: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  total: 0,
                },
              },
            });
          }
          const age = Date.now() - snap.now;
          if (age > stalledMs && !stalled) {
            stalled = true;
            onEvent({ type: "stalled", stalled: true });
          } else if (stalled && age <= stalledMs) {
            stalled = false;
            onEvent({ type: "stalled", stalled: false });
          }
        };
        const poll = setInterval(() => void report(), POLL_MS);

        // Abort: SIGTERM (the child aborts its session, writes an aborted result, exits),
        // then a grace period, then SIGKILL. A kill leaves no result; the parent speaks.
        const escalateTimer: { t?: NodeJS.Timeout } = {};
        const side = () => {
          child.kill("SIGTERM");
          escalateTimer.t = setTimeout(() => child.kill("SIGKILL"), GRACE_MS);
          escalateTimer.t.unref?.();
        };
        if (signal.aborted) side();
        else signal.addEventListener("abort", side, { once: true });

        try {
          const code = await exited(child);
          clearInterval(poll);
          // What it did since the last poll; for a quick child, all of it
          await report();
          const raw = await readFile(join(jobDir, "result.json"), "utf8").then(
            (body: string) => {
              try {
                return JSON.parse(body) as unknown;
              } catch {
                return undefined;
              }
            },
            () => undefined,
          );
          const result = raw === undefined ? undefined : readStoredResult(raw);
          if (result === undefined) {
            // Nothing reported: the child never started or died mid-run. Escalation's
            // signal is the outcome.
            if (signal.aborted) return abortedResult();
            throw new Error(
              `the subagent child died without reporting (exit code ${code ?? "signal"}${stderr ? `: ${stderr.slice(0, 200).trim()}` : ""})`,
            );
          }
          return {
            status: result.status,
            text: result.text,
            error: result.error,
            ...(result.late !== undefined ? { late: result.late } : {}),
            usage: result.usage,
            sessionFile: result.sessionFile,
          };
        } finally {
          clearInterval(poll);
          if (escalateTimer.t) clearTimeout(escalateTimer.t);
          child.stdin?.destroy();
          // The parent reads the result in the same turn it arrives; leftovers (a parent
          // crash) are reaped on the next session start.
          await rm(jobDir, { recursive: true, force: true }).catch(
            () => undefined,
          );
        }
      })();
    },
  };
}
