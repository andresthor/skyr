/**
 * What the user does to the run in front of them: writes a message that waits behind its tools,
 * asks for its work to move to the background, or stops it. A running call that can move holds a
 * place here and is told when to; which calls hold one, and from what age, is the caller's choice.
 */
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { followVaka } from "./peers/vaka.js";

/** `typed`: a message the user wrote waits for the call. `key`: the user pressed the shortcut. */
export type MovedBy = "typed" | "key";

/** What a moved call's row says. */
export const MOVED_WHY: Record<MovedBy, string> = {
  typed: "moved: you wrote",
  key: "moved by you",
};

/** Whether a saved value is one this version knows; a later skyr may have written another. */
export const isMovedBy = (value: unknown): value is MovedBy =>
  typeof value === "string" && Object.hasOwn(MOVED_WHY, value);

/** Not bound in Pi or pi-tui by default. */
const MOVE_KEY = "alt+w";
/** Pi queues a message only after every extension's `input` handler; until then nothing waits. */
const QUEUE_POLL_MS = 50;
const QUEUE_WAIT_MS = 2_000;
/** A move can fail, when `ps` is slow for one; the message still waits, so it is asked for again. */
const RETRY_MS = 3_000;

export interface Front {
  /**
   * Holds a running call's place until the returned function is called. `move` runs when a message
   * the user typed waits behind the call and the call is at least `afterMs` old, and at once on
   * the shortcut; a message already waiting counts, so it can run before `hold` returns. It may
   * run again while the call is held, and must not throw.
   */
  hold(move: (by: MovedBy) => void, afterMs?: number): () => void;
  /** The user stopped the last run and has started none since: what ends now must not start one. */
  stopped(): boolean;
}

interface Held {
  move(by: MovedBy): void;
  /** Epoch ms from which a typed message moves it. */
  from: number;
  timer?: ReturnType<typeof setTimeout>;
}

/** A message sent into a run, from the user or in their name. */
interface Sent {
  /** The user wrote it; another extension's keeps its place in the order only. */
  typed: boolean;
  queued: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** Read from the session, since a reload drops what the last load remembered. */
function lastRunStopped(ctx: Pick<ExtensionContext, "sessionManager">) {
  // A `!command` run after the stop is a message too, but starts no run
  const last = ctx.sessionManager
    .getBranch()
    .flatMap((entry) => (entry.type === "message" ? [entry.message] : []))
    .filter(({ role }) => role === "user" || role === "assistant")
    .at(-1);
  return last?.role === "assistant" && last.stopReason === "aborted";
}

/** Call before the features register: its `agent_settled` must run before theirs. */
export function createFront(
  pi: Pick<ExtensionAPI, "on" | "events" | "registerShortcut">,
): Front {
  const held = new Set<Held>();
  // The user messages sent into the run and not yet handed to the model, oldest first
  let sent: Sent[] = [];
  let stopped = false;
  let context: Pick<ExtensionContext, "hasPendingMessages"> | undefined;
  let fromVaka: ReturnType<typeof followVaka> | undefined;

  const queued = () => {
    try {
      return context?.hasPendingMessages() === true;
    } catch {
      // A stale context: its session is gone, and so is what waited in it
      return false;
    }
  };
  // The queue is asked too: the user can take a message back into the editor
  const waits = () => sent.some((m) => m.typed && m.queued) && queued();

  const moveForTyped = (call: Held) => {
    clearTimeout(call.timer);
    const again = (ms: number) => {
      call.timer = setTimeout(() => moveForTyped(call), ms);
      call.timer.unref();
    };
    const early = call.from - Date.now();
    if (early > 0) again(early);
    else if (waits()) {
      again(RETRY_MS);
      call.move("typed");
    }
  };

  const drop = (gone: (message: Sent) => boolean) => {
    for (const message of sent) if (gone(message)) clearTimeout(message.timer);
    sent = sent.filter((message) => !gone(message));
  };
  const awaitQueue = (message: Sent, giveUpAt: number) => {
    message.timer = setTimeout(() => {
      if (queued()) {
        message.queued = true;
        if (message.typed) for (const call of [...held]) moveForTyped(call);
      } else if (Date.now() < giveUpAt) awaitQueue(message, giveUpAt);
      else drop((m) => m === message);
    }, QUEUE_POLL_MS);
    message.timer.unref();
  };

  const forget = () => {
    drop(() => true);
    stopped = false;
  };
  pi.on("session_start", (event, ctx) => {
    forget();
    stopped = event.reason === "reload" && lastRunStopped(ctx);
    context = ctx;
    fromVaka ??= followVaka(pi.events);
  });
  pi.on("session_shutdown", () => {
    forget();
    context = undefined;
    for (const { timer } of held) clearTimeout(timer);
  });
  pi.on("input", (event) => {
    // An empty queue means the user took back what waited in it
    if (!queued()) drop((message) => message.queued);
    if (event.streamingBehavior !== "steer") return;
    const message: Sent = {
      typed:
        event.source !== "extension" || fromVaka?.take(event.text) === true,
      queued: false,
    };
    sent.push(message);
    awaitQueue(message, Date.now() + QUEUE_WAIT_MS);
  });
  // Pi hands these over in the order they came, and before any follow-up
  pi.on("message_start", (event) => {
    const [oldest] = sent;
    if (event.message.role === "user") drop((message) => message === oldest);
  });
  pi.on("agent_start", () => {
    stopped = false;
  });
  pi.on("agent_settled", (event) => {
    drop(() => true);
    stopped = event.aborted;
  });
  pi.registerShortcut(MOVE_KEY, {
    description:
      "Move the running commands and subagents to the background (not a git commit, push, pull, merge or rebase)",
    handler: (ctx) => {
      if (held.size === 0)
        ctx.ui.notify(
          "Nothing in front can move to the background; a git commit, push, pull, merge or rebase stays.",
          "info",
        );
      for (const call of [...held]) call.move("key");
    },
  });

  return {
    hold(move, afterMs = 0) {
      const call: Held = { move, from: Date.now() + afterMs };
      held.add(call);
      if (waits()) moveForTyped(call);
      return () => {
        clearTimeout(call.timer);
        held.delete(call);
      };
    },
    stopped: () => stopped,
  };
}
