/**
 * What the main agent is doing, from Pi's events: the run in progress and the tools executing
 * now. The working line reads it on every frame; nothing here draws.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { panelOpen } from "../ui/panel.js";

interface WorkingState {
  /**
   * The `agent_start` of the run in progress, moved later by every wait on you, so the time since
   * it is the agent's own and stands still while a prompt waits; undefined between runs and before
   * this load saw one.
   */
  readonly since: number | undefined;
  /** Names of the main agent's tools executing now; calls made by another tool are not counted. */
  readonly tools: readonly string[];
}

export interface Working {
  state(): WorkingState;
}

function createWorking(): Working & {
  agentStart(): void;
  toolStart(id: string, name: string): void;
  toolEnd(id: string): void;
  /** A prompt starts or stops waiting on the user; Pi coalesces nested prompts into one span. */
  waiting(on: boolean): void;
  /** Forgets the run and its tools: a run's end, or a session's start or end. */
  clear(): void;
} {
  let since: number | undefined;
  let waited = 0;
  let waitingSince: number | undefined;
  const running = new Map<string, string>();
  return {
    state() {
      const now = Date.now();
      return {
        since:
          since === undefined
            ? undefined
            : since +
              waited +
              (waitingSince === undefined ? 0 : now - waitingSince),
        tools: [...running.values()],
      };
    },
    agentStart() {
      since = Date.now();
      waited = 0;
      waitingSince = undefined;
      running.clear();
    },
    waiting(on) {
      if (on) waitingSince ??= Date.now();
      else if (waitingSince !== undefined) {
        waited += Date.now() - waitingSince;
        waitingSince = undefined;
      }
    },
    toolStart(id, name) {
      running.set(id, name);
    },
    toolEnd(id) {
      running.delete(id);
    },
    clear() {
      since = undefined;
      waited = 0;
      waitingSince = undefined;
      running.clear();
    },
  };
}

/** Records the main agent's run and tool calls from Pi's events, and forgets them at every session start and end. Registers its own handlers. */
export function trackWorking(pi: Pick<ExtensionAPI, "on">): Working {
  const working = createWorking();
  pi.on("session_start", () => working.clear());
  pi.on("session_shutdown", () => working.clear());
  pi.on("agent_start", () => working.agentStart());
  pi.on("agent_end", () => working.clear());
  // A call another tool made is part of that tool's work, not a second call of the agent's
  pi.on("tool_execution_start", (event) => {
    if (event.parentToolCallId === undefined)
      working.toolStart(event.toolCallId, event.toolName);
  });
  pi.on("tool_execution_end", (event) => working.toolEnd(event.toolCallId));
  pi.on("ui_prompt_start", () => {
    if (!panelOpen()) working.waiting(true);
  });
  pi.on("ui_prompt_end", () => working.waiting(false));
  return working;
}
