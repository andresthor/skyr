/**
 * The running subagents, as plain snapshots every live UI surface reads from, and the words that
 * name a run and its progress.
 */
import type { MovedBy } from "../front.js";
import type { TaskItem } from "../tengi.js";
import { plural } from "../ui/format.js";
import { clip } from "../ui/text.js";
import type { ChildEvent } from "./runner.js";
import type { WorktreePlan } from "./worktree.js";

const RUN_STATUSES = [
  "queued",
  "running",
  "done",
  "failed",
  "aborted",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export interface RunSnapshot {
  id: string;
  /** Absent for an ad-hoc child. */
  agent?: string;
  description: string;
  status: RunStatus;
  /** Epoch milliseconds when the call began, including any time queued. */
  startedAt: number;
  endedAt?: number;
  turns: number;
  toolCalls: number;
  /** Every token the child has used so far, cached input included (its usage's `totalTokens`). */
  tokens: number;
  /** Name of the child's latest tool call. */
  tool?: string;
  /** Set by the store while running: `unknown` once the child's heartbeat goes stale, which is no evidence either way. */
  activity?: "working" | "unknown";
  /** Label of the writer directly ahead; present only while queued. */
  behind?: string;
  /** The call returned before the run ended; the answer is delivered as a message. */
  background?: true;
  /** What moved a run its call was waiting for to the background; absent when it began there. */
  movedBy?: MovedBy;
  /** The child writes in its own fresh git worktree, not the parent's tree. */
  worktree?: WorktreePlan;
  /** Delivered from a recovered job dir after a restarted session; not a live child. */
  recovered?: true;
  sessionFile?: string;
  spillFile?: string;
  /** Why an ended run gave no answer; present exactly when it gave none, so never while live. */
  error?: string;
}

/** Ended in failure, or finished without an answer; a stopped run is neither. */
export function endedWithoutAnswer(run: RunSnapshot): boolean {
  return (
    run.status === "failed" ||
    (run.status === "done" && run.error !== undefined)
  );
}

/** Whether `details` has every field of a run that anything here reads. */
export function isRun(details: unknown): details is RunSnapshot {
  if (typeof details !== "object" || details === null) return false;
  const run: Record<string, unknown> = { ...details };
  return (
    typeof run.id === "string" &&
    typeof run.description === "string" &&
    (run.agent === undefined || typeof run.agent === "string") &&
    (run.error === undefined || typeof run.error === "string") &&
    RUN_STATUSES.some((status) => status === run.status) &&
    [run.startedAt, run.turns, run.toolCalls, run.tokens].every(Number.isFinite)
  );
}

type RunEvent =
  | { type: "start"; snapshot: RunSnapshot }
  | { type: "moved"; by: MovedBy }
  | { type: "end" }
  | ChildEvent;

export interface RunStore {
  /**
   * `start` creates or replaces an entry, marking a running one `working`, and `end` removes it;
   * events for an unknown id, such as a child's late progress after `clear`, are ignored.
   * Snapshots already handed out never change. A `start` for an existing id keeps its place, so
   * the runs of one call, started together, stay next to each other.
   */
  apply(id: string, event: RunEvent): void;
  /** Undefined once the child has ended. */
  get(id: string): RunSnapshot | undefined;
  running(): readonly RunSnapshot[];
  /**
   * Calls `listener` synchronously after every change, so it must not throw: a throw would skip
   * the listeners after it and reach the caller of `apply`. Returns the unsubscribe function.
   */
  subscribe(listener: () => void): () => void;
  clear(): void;
}

export function createRunStore(): RunStore {
  const runs = new Map<string, RunSnapshot>();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };

  return {
    apply(id, event) {
      if (event.type === "start") {
        const { snapshot } = event;
        runs.set(
          id,
          snapshot.status === "running"
            ? { ...snapshot, activity: "working" }
            : snapshot,
        );
        return changed();
      }
      const run = runs.get(id);
      if (!run) return;
      if (event.type === "end") runs.delete(id);
      else if (event.type === "moved")
        runs.set(id, { ...run, background: true, movedBy: event.by });
      else if (event.type === "tool")
        runs.set(id, {
          ...run,
          tool: event.name,
          toolCalls: run.toolCalls + 1,
        });
      else if (event.type === "stalled")
        runs.set(id, {
          ...run,
          activity: event.stalled ? "unknown" : "working",
        });
      else if (event.type === "turn")
        runs.set(id, {
          ...run,
          turns: run.turns + 1,
          tokens: event.usage.totalTokens,
        });
      changed();
    },
    get: (id) => runs.get(id),
    running: () => [...runs.values()],
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    clear() {
      if (runs.size === 0) return;
      runs.clear();
      changed();
    },
  };
}

/** A run's turns, tools and state, or why it waits; empty for a queued run with nobody ahead. */
export function progressOf(run: RunSnapshot): string {
  if (run.status === "queued") return run.behind ? `behind ${run.behind}` : "";
  return [
    plural(run.turns, "turn"),
    plural(run.toolCalls, "tool"),
    run.tool,
    run.worktree && "worktree",
    run.activity === "unknown" && "stalled",
  ]
    .filter(Boolean)
    .join(" · ");
}

export function taskOf(run: RunSnapshot): TaskItem {
  const detail = progressOf(run);
  return {
    id: run.id,
    title: labelOf(run),
    status: run.status,
    ...(detail ? { detail } : {}),
    startedAt: run.startedAt,
  };
}

/** `scout "Map store"` for an agent's run, `"Map store"` for an ad-hoc one. */
export const labelOf = (run: { agent?: string; description: string }) =>
  `${run.agent ? `${run.agent} ` : ""}"${clip(run.description)}"`;
