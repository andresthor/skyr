/**
 * What a session leaves for the next one on the same file: the background runs it stopped and the
 * children it can still continue. Within one process both cross on `globalThis`, which survives a
 * `/reload` where a module variable is lost; a new session in another file finds nothing it may
 * read. The runs are also written beside the child sessions, for a session resumed by another Pi,
 * and `diedRun` finds the ones a Pi that was killed could not write.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { errnoOf } from "../errno.js";
import { isRecord } from "../guards.js";
import { sanitize } from "../ui/text.js";
import { readSnapshot } from "./child/protocol.js";
import { isRun, type RunSnapshot } from "./store.js";
import type { WorktreePlan } from "./worktree.js";

const SLOT = Symbol.for("skyr.subagent.stopped");

/** A child's calling facts, for a second run through its saved session. */
export interface ChildRecord {
  id: string;
  agent?: string;
  description: string;
  model: string;
  tools: string[];
  cwd: string;
  key: string;
  trusted: boolean;
  systemPrompt: string;
  sessionFile: string;
  /** A bare writer's worktree: a continued run writes the same tree again. */
  worktree?: WorktreePlan;
  /** Epoch ms until which a stopped child may still be writing its session. */
  settledAt?: number;
}

/** What a session's end left behind, and why it ended. */
interface Stopped {
  v: 2;
  /** The session file they belong to: another session never reads them. */
  parentFile: string;
  reason: string;
  /** Epoch ms of the session's end; absent in a slot an earlier build left. */
  at?: number;
  /** The background runs it stopped. */
  runs: RunSnapshot[];
  /** The children it could continue, finished or stopped. */
  records: ChildRecord[];
}

/** The directory where one session's child sessions live, next to the parent's .jsonl. */
export function childSessionDir(
  parentFile: string | undefined,
): string | undefined {
  return parentFile === undefined
    ? undefined
    : join(dirname(parentFile), basename(parentFile, ".jsonl"));
}

const fileOf = (dir: string) => join(dir, "stopped.json");

/**
 * Leaves `runs` and `records` for the next session on `parentFile`, replacing what an earlier
 * call left; only the runs outlive this process. Does nothing when the session saves no file or
 * has neither. Synchronous, because Pi may exit right after.
 */
export function leaveStopped(
  parentFile: string | undefined,
  reason: string,
  runs: readonly RunSnapshot[],
  records: readonly ChildRecord[],
): void {
  if (parentFile === undefined || (runs.length === 0 && records.length === 0))
    return;
  const stopped: Stopped = {
    v: 2,
    parentFile,
    reason,
    at: Date.now(),
    runs: runs.map(({ activity: _, ...run }) => run),
    records: [...records],
  };
  Reflect.set(globalThis, SLOT, stopped);
  const dir = childSessionDir(parentFile);
  if (dir === undefined || runs.length === 0) return;
  const temp = `${fileOf(dir)}.tmp-${process.pid}`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(temp, JSON.stringify({ ...stopped, records: [] }));
    renameSync(temp, fileOf(dir));
  } catch {
    // An unwritable disk must not stop the shutdown; the slot and the job dirs still tell of most runs
  }
}

const strings = (...fields: unknown[]) =>
  fields.every((field) => typeof field === "string");

// What follows checks a slot or a file an earlier build of skyr may have left.
function isWorktree(value: unknown): value is WorktreePlan {
  if (typeof value !== "object" || value === null) return false;
  const plan: Record<string, unknown> = { ...value };
  return strings(plan.path, plan.branch, plan.sha);
}

const soundRun = (run: unknown): run is RunSnapshot =>
  isRun(run) && (run.worktree === undefined || isWorktree(run.worktree));

function soundRecord(value: unknown): value is ChildRecord {
  if (typeof value !== "object" || value === null) return false;
  const record: Record<string, unknown> = { ...value };
  return (
    strings(
      record.id,
      record.description,
      record.model,
      record.cwd,
      record.key,
      record.systemPrompt,
      record.sessionFile,
    ) &&
    (record.agent === undefined || typeof record.agent === "string") &&
    (record.settledAt === undefined || Number.isFinite(record.settledAt)) &&
    Array.isArray(record.tools) &&
    strings(...record.tools) &&
    typeof record.trusted === "boolean" &&
    (record.worktree === undefined || isWorktree(record.worktree))
  );
}

type Taken = Pick<Stopped, "reason" | "at" | "runs" | "records">;

/**
 * What the previous session left for `parentFile`, or undefined. The first call empties the slot,
 * whoever it was left for; the file stays until `forgetStopped`, once its runs have been told.
 */
export function takeStopped(parentFile: string | undefined): Taken | undefined {
  const slot: unknown = Reflect.get(globalThis, SLOT);
  Reflect.deleteProperty(globalThis, SLOT);
  const left = soundStopped(slot, parentFile);
  if (left && left.runs.length > 0) return left;
  const saved = soundStopped(readStopped(parentFile), parentFile);
  return saved && left ? { ...saved, records: left.records } : (saved ?? left);
}

/** Removes the file `leaveStopped` wrote for `parentFile`, if any. Never throws. */
export function forgetStopped(parentFile: string | undefined): void {
  const dir = childSessionDir(parentFile);
  if (dir !== undefined) removeQuietly(fileOf(dir));
}

/** Removes `path` and all under it; what cannot be removed is only told once more. */
export function removeQuietly(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // A read-only session dir: the next start finds it again
  }
}

/** The name in a job dir that says its run was told as stopped while its child still ran. */
const TOLD = "told";

export function markTold(jobDir: string): void {
  try {
    writeFileSync(join(jobDir, TOLD), "");
  } catch {
    // The child's own runner may have removed the dir; unmarked, a stop is told twice at worst
  }
}

export const wasTold = (jobDir: string) => existsSync(join(jobDir, TOLD));

function readStopped(parentFile: string | undefined): unknown {
  const dir = childSessionDir(parentFile);
  if (dir === undefined) return undefined;
  try {
    const saved: unknown = JSON.parse(readFileSync(fileOf(dir), "utf8"));
    return saved;
  } catch {
    // None was left, or it is torn: it says nothing
    return undefined;
  }
}

function soundStopped(
  left: unknown,
  parentFile: string | undefined,
): Taken | undefined {
  if (!isRecord(left)) return undefined;
  const { v, parentFile: owner, reason, at, runs, records } = left;
  if (
    v !== 2 ||
    parentFile === undefined ||
    owner !== parentFile ||
    typeof reason !== "string" ||
    !Array.isArray(runs) ||
    !Array.isArray(records)
  )
    return undefined;
  return {
    reason,
    ...(typeof at === "number" && Number.isFinite(at) ? { at } : {}),
    runs: runs.filter(soundRun),
    records: records.filter(soundRecord),
  };
}

const readText = (path: string) =>
  readFile(path, "utf8").catch(() => undefined);

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return errnoOf(error) !== "ESRCH";
  }
}

/** A child beats within a second of loading, which takes seconds on a busy machine: silent this long, it died first. */
const SILENT_MS = 120_000;

/**
 * The run of a job dir that holds no result, when its child is gone: as it stood at its last
 * heartbeat, or `queued` when it died before the first. `alive` when it beat of late and a process
 * has its pid (an old beat's pid may be anyone's by now) or when it may yet beat, and undefined
 * when the dir does not say.
 */
export async function diedRun(
  jobDir: string,
  id: string,
): Promise<RunSnapshot | "alive" | undefined> {
  const [beat, spec] = await Promise.all([
    readText(join(jobDir, "activity.json")).then((raw) =>
      raw === undefined ? undefined : readSnapshot(raw),
    ),
    readText(join(jobDir, "spec.json")).then((raw): unknown => {
      try {
        return raw === undefined ? undefined : JSON.parse(raw);
      } catch {
        return undefined;
      }
    }),
  ]);
  if (!isRecord(spec) || typeof spec.description !== "string") return undefined;
  const base = {
    id,
    ...(typeof spec.agent === "string" ? { agent: spec.agent } : {}),
    description: sanitize(spec.description),
    background: true as const,
  };
  if (!beat) {
    const asked = await stat(join(jobDir, "spec.json")).then(
      (s) => s.mtimeMs,
      () => undefined,
    );
    if (asked === undefined) return undefined;
    if (Date.now() - asked < SILENT_MS) return "alive";
    return {
      ...base,
      status: "queued",
      startedAt: asked,
      endedAt: asked,
      turns: 0,
      toolCalls: 0,
      tokens: 0,
    };
  }
  // 0 and below name process groups
  if (!Number.isInteger(beat.pid) || beat.pid <= 0) return undefined;
  if (Date.now() - beat.now < SILENT_MS && isAlive(beat.pid)) return "alive";
  const run: RunSnapshot = {
    ...base,
    status: "running",
    startedAt: beat.startedAt,
    endedAt: beat.now,
    turns: beat.turns,
    toolCalls: beat.toolCalls,
    tokens: beat.tokens,
  };
  return isRun(run) && Number.isFinite(run.endedAt) ? run : undefined;
}
