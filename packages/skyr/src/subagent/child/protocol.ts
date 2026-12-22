/** The job-dir protocol both sides of the boundary speak: one definition, defined here only. */
import { rename, writeFile } from "node:fs/promises";
import { isRecord } from "../../guards.js";
import type { ChildResult, Heard, Message, Usage } from "./types.js";

/** Bump this only when the other side would misread a change: readers refuse other versions, and ignore a new optional field. */
export const PROTOCOL = 1;

/** `activity.json`: counters and the heartbeat clock; never a control channel. */
export interface Snapshot {
  v: number;
  id: string;
  turns: number;
  toolCalls: number;
  activity: string | undefined;
  tokens: number;
  startedAt: number;
  /** The child's own clock, so a stalled verdict keys on heartbeat age, not event silence. */
  now: number;
  pid: number;
  /** By message id, what became of each message the child was sent; absent before the first. */
  inbox?: Record<string, Heard>;
}

/**
 * Leads a message sent to a running child. No message can then be taken for a command, and the
 * child is told that its last message must hold its whole answer. The box that shows a child's
 * steps takes this text off by exact match, in saved sessions too.
 */
export const LEAD =
  "A message for you, sent while you work (only your last message is returned, so finish with your whole answer):";

/** `result.json`: one final verdict, with the labels a recovered delivery needs. */
export interface StoredResult extends ChildResult {
  v: number;
  /** Names a recovered answer even when the parent died before it arrived. */
  description: string;
  agent?: string;
}

/** One message for a running child, as the line its stdin gets. */
export const messageLine = (message: Message) =>
  `${JSON.stringify({ v: PROTOCOL, ...message })}\n`;

/** The message of a stdin line; undefined for anything else. */
export function readMessage(line: string): Message | undefined {
  let said: unknown;
  try {
    said = JSON.parse(line);
  } catch {
    return undefined;
  }
  return isRecord(said) &&
    said.v === PROTOCOL &&
    typeof said.id === "string" &&
    typeof said.text === "string"
    ? { id: said.id, text: said.text }
    : undefined;
}

export const zeroUsage = (): import("./types.js").Usage => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

/** `a + b` field by field, keeping a split (cache retention, reasoning) either one reports. */
export function addUsage(a: Usage, b: Usage): Usage {
  const split = (x: number | undefined, y: number | undefined) =>
    x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0);
  const cacheWrite1h = split(a.cacheWrite1h, b.cacheWrite1h);
  const reasoning = split(a.reasoning, b.reasoning);
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    ...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    totalTokens: a.totalTokens + b.totalTokens,
    cost: {
      input: a.cost.input + b.cost.input,
      output: a.cost.output + b.cost.output,
      cacheRead: a.cost.cacheRead + b.cost.cacheRead,
      cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
      total: a.cost.total + b.cost.total,
    },
  };
}

/** Atomic write: same-directory temp then rename, so a reader never sees a torn file. */
export async function writeJson(target: string, data: unknown): Promise<void> {
  const temp = `${target}.tmp-${process.pid}`;
  await writeFile(temp, JSON.stringify(data), "utf8");
  await rename(temp, target);
}

/** Shape-checked read of a stored result: anything the protocol does not speak is absent. */
export function readStoredResult(raw: unknown): StoredResult | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  if (r.v !== PROTOCOL) return undefined;
  if (r.status !== "done" && r.status !== "failed" && r.status !== "aborted")
    return undefined;
  if (r.text !== undefined && typeof r.text !== "string") return undefined;
  if (r.error !== undefined && typeof r.error !== "string") return undefined;
  if (r.late !== undefined && typeof r.late !== "string") return undefined;
  if (typeof r.description !== "string" || r.description === "")
    return undefined;
  if (typeof r.usage !== "object" || r.usage === null) return undefined;
  const usage = r.usage as {
    input?: unknown;
    output?: unknown;
    totalTokens?: unknown;
  };
  if (![usage.input, usage.output, usage.totalTokens].every(Number.isFinite))
    return undefined;
  const { agent, ...rest } = r;
  return (typeof agent === "string" ? r : rest) as unknown as StoredResult;
}

export const readSnapshot = (raw: string): Snapshot | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const r = parsed as Record<string, unknown>;
  if (r.v !== PROTOCOL || typeof r.id !== "string") return undefined;
  return parsed as Snapshot;
};
