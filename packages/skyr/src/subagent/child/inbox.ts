/**
 * The messages sent to one child while it runs. Each is steered into its session, reported `taken`
 * once Pi has queued it and `read` once Pi hands it over. What a prompt ends without reading goes
 * into another one, so a message reported `taken` is read unless the run fails or is stopped.
 */
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { Heard, Message } from "./types.js";

type SessionEvent = Parameters<Parameters<AgentSession["subscribe"]>[0]>[0];

interface Letter {
  id: string;
  text: string;
  /** The text Pi queued, which its input handlers may have changed; matches the message handed over. */
  queued?: string;
}

// Leads the message, so none is taken for a command; an answer to it alone would drop the first one
const LEAD =
  "A message for you, sent while you work (only your last message is returned, so finish with your whole answer):";

const textOf = (
  content: string | readonly { type: string; text?: string }[],
) =>
  typeof content === "string"
    ? content
    : content.map((part) => (part.type === "text" ? part.text : "")).join("");

export interface Inbox {
  /** Ignored once the inbox has closed. */
  receive(message: Message): void;
  /** Every event of the child's session, in order. */
  observe(event: SessionEvent): void;
  /**
   * Call when a prompt has resolved: the next one's text, holding every message still unread, or
   * undefined with the inbox closed in the same tick.
   */
  next(): Promise<string | undefined>;
  /** The prompt `next` gave resolved without reaching the model. */
  swallowed(): boolean;
  close(): void;
}

/** @param live False once the run has failed or been stopped: nothing more is reported. */
export function createInbox(
  session: Pick<AgentSession, "steer" | "clearQueue">,
  heard: (id: string, state: Heard) => void,
  live: () => boolean,
): Inbox {
  const unread: Letter[] = [];
  // What the prompt being started holds; its first user message is that, not a queued one
  let own: Letter[] | undefined = [];
  let started = false;
  let closed = false;
  let sending = Promise.resolve();
  let inFlight: Letter | undefined;
  let depth = 0;

  const report = (letter: Letter, state: Heard) => {
    if (live()) heard(letter.id, state);
  };
  const drop = (letter: Letter) => {
    const at = unread.indexOf(letter);
    if (at >= 0) unread.splice(at, 1);
  };
  // One at a time: Pi's input handlers are awaited, and the order of arrival must hold
  const steer = (letter: Letter) => {
    sending = sending.then(async () => {
      if (closed) return;
      inFlight = letter;
      await session.steer(letter.text).catch(() => undefined);
      inFlight = undefined;
      // Refused by Pi or taken by an input handler: it is in no queue
      if (letter.queued === undefined) drop(letter);
      else if (unread.includes(letter)) report(letter, "taken");
    });
  };

  return {
    receive({ id, text }) {
      if (closed) return;
      const letter: Letter = { id, text: `${LEAD}\n${text}` };
      unread.push(letter);
      if (started) steer(letter);
    },
    observe(event) {
      if (event.type === "agent_start") {
        if (started) return;
        started = true;
        for (const letter of unread) steer(letter);
      } else if (event.type === "queue_update") {
        if (inFlight && event.steering.length > depth)
          inFlight.queued ??= event.steering.at(-1);
        depth = event.steering.length;
      } else if (
        event.type === "message_start" &&
        event.message.role === "user"
      ) {
        if (own) {
          for (const letter of own) report(letter, "read");
          own = undefined;
          return;
        }
        const text = textOf(event.message.content);
        const letter = unread.find((l) => l.queued === text);
        if (!letter) return;
        drop(letter);
        report(letter, "read");
      }
    },
    async next() {
      let settled: Promise<void>;
      do {
        settled = sending;
        await settled;
      } while (settled !== sending);
      // Without a run there is nothing to add to, and nothing was reported
      if (closed || !started || !live() || unread.length === 0) {
        closed = true;
        return undefined;
      }
      session.clearQueue();
      own = unread.splice(0);
      return own.map((letter) => letter.text).join("\n\n");
    },
    swallowed: () => own !== undefined && own.length > 0,
    close() {
      closed = true;
    },
  };
}
