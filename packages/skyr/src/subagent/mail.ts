/**
 * What the parent has sent one of its children: kept until the child can be written to, with what
 * the child reported of each message, and the note its answer carries for it.
 */
import { randomUUID } from "node:crypto";
import { quoted } from "../ui/text.js";
import type { Deliver, Heard } from "./child/types.js";

export type Sender = "model" | "user";

/** The most of a message its note quotes. */
const NOTE_CHARS = 2_000;

interface Sent {
  /** Resolves once the child has reported the message, or the run has ended. */
  settled: Promise<void>;
  state(): Heard | undefined;
}

export interface Mailbox {
  post(text: string, from: Sender): Sent;
  /** The child can be written to: hands over what was posted before, then each later post. */
  open(deliver: Deliver): void;
  heard(id: string, state: Heard): void;
  /** The run has ended: settles every post; returns one note per message, in order. */
  close(): string[];
}

export function createMailbox(): Mailbox {
  const letters: {
    id: string;
    text: string;
    from: Sender;
    state?: Heard;
    settle(): void;
  }[] = [];
  let send: Deliver | undefined;
  return {
    post(text, from) {
      let settle!: () => void;
      const settled = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const letter: (typeof letters)[number] = {
        id: randomUUID(),
        text,
        from,
        settle,
      };
      letters.push(letter);
      send?.({ id: letter.id, text });
      return { settled, state: () => letter.state };
    },
    open(deliver) {
      send = deliver;
      for (const { id, text } of letters) deliver({ id, text });
    },
    heard(id, state) {
      const letter = letters.find((l) => l.id === id);
      if (!letter || letter.state === "read") return;
      letter.state = state;
      letter.settle();
    },
    close() {
      send = undefined;
      return letters.map((letter) => {
        letter.settle();
        const who = letter.from === "user" ? "The user" : "You";
        const fate =
          letter.state === "read"
            ? "it read it before it ended"
            : "nothing shows it read it before it ended";
        return `${who} sent this subagent a message while it was at work; ${fate}: ${quoted(letter.text, NOTE_CHARS)}`;
      });
    },
  };
}
