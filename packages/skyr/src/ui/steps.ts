/**
 * Which ledger rows belong to one stretch of work, so they draw as one block: a head line that
 * says what the stretch did, and the records under it. A stretch is the tool calls between two
 * things a reader sees as words: an assistant message with text starts one, and each following
 * assistant message without text continues it, until a message of any other role, with text, or
 * that ended in an error. Thinking does not end a stretch, so with thinking shown its calls draw
 * above it.
 *
 * Pi puts a blank row above every tool row except one that draws nothing. So a row that paints
 * first in its stretch leads: it draws its head and the rows after it, and claims them for this
 * frame; a claimed row draws nothing. Claims last one frame, and rows join when they paint, so a
 * row Pi no longer shows (compacted away, rebuilt, replaced) neither leads nor is drawn by a lead.
 * A row its lead does not claim paints itself, and so starts a block of its own.
 */
import type { RecordSpec } from "./record.js";

/** A message as far as steps read it. */
interface StepMessage {
  readonly role: string;
  readonly content?: unknown;
  /** Pi's timestamp, which tells a streaming message's next update from a new message. */
  readonly timestamp?: unknown;
  readonly stopReason?: unknown;
  /** A custom message's; one Pi does not show is no break. */
  readonly display?: unknown;
}

/** What a row offers its block when it paints. */
export interface Member {
  /** Its record and rail, as it would draw alone; sets `standsAlone` for what it drew. */
  draw(width: number): string[];
  /** The head of the record it drew last; undefined before its first paint. */
  head(): RecordSpec | undefined;
  /**
   * Whether its last draw must stand apart from a block: the host's own components keep their own
   * result row, and Pi draws a result's images after the row's own lines.
   */
  standsAlone(): boolean;
}

interface Joined {
  member: Member;
  /** The paint this row last ran in, and the one before it. */
  seq: number;
  before: number;
  /** The paint of the lead that last claimed this row. */
  claimed: number;
}

interface Noted {
  readonly key: unknown;
  ids: readonly string[];
  /** Words a reader sees, a role other than the assistant's, or an error: each starts a stretch. */
  breaks: boolean;
}

const callIds = (content: unknown): string[] =>
  Array.isArray(content)
    ? content.flatMap((c: unknown) =>
        typeof c === "object" &&
        c !== null &&
        "type" in c &&
        c.type === "toolCall" &&
        "id" in c &&
        typeof c.id === "string"
          ? [c.id]
          : [],
      )
    : [];

const hasWords = (content: unknown): boolean =>
  typeof content === "string"
    ? content.trim() !== ""
    : Array.isArray(content) &&
      content.some(
        (c: unknown) =>
          typeof c === "object" &&
          c !== null &&
          "type" in c &&
          c.type === "text" &&
          "text" in c &&
          typeof c.text === "string" &&
          c.text.trim() !== "",
      );

export class Steps {
  /** Whether rows join blocks at all: `ui.blocks`, which settles after the renderers holding this are made. */
  readonly #enabled: () => boolean;
  /** The branch's messages in order, as far as they bear on stretches. */
  readonly #messages: Noted[] = [];
  /** Each tool call's message, as an index into `#messages`. */
  readonly #messageOf = new Map<string, number>();
  readonly #rows = new Map<string, Joined>();
  #seq = 0;

  constructor(enabled: () => boolean) {
    this.#enabled = enabled;
  }

  /**
   * Notes a message, in branch order. A message noted again (Pi streams an assistant message as
   * updates of the one message) is updated in place, since its text and calls arrive in pieces.
   */
  note(message: StepMessage): void {
    // A result belongs to its call's row, which is already noted
    if (message.role === "toolResult") return;
    if (message.role === "custom" && message.display === false) return;
    const assistant = message.role === "assistant";
    const ids = assistant ? callIds(message.content) : [];
    const failed =
      message.stopReason === "error" || message.stopReason === "aborted";
    const breaks = !assistant || failed || hasWords(message.content);
    const last = this.#messages.at(-1);
    const key = message.timestamp ?? message;
    if (assistant && last !== undefined && last.key === key) {
      last.ids = ids;
      last.breaks = breaks;
    } else this.#messages.push({ key, ids, breaks });
    const at = this.#messages.length - 1;
    for (const id of ids) this.#messageOf.set(id, at);
  }

  /** Notes something drawn between messages that a reader sees, such as a custom message. */
  noteBreak(): void {
    this.#messages.push({ key: undefined, ids: [], breaks: true });
  }

  /**
   * Pi rebuilt a row's component (expanded, a new theme): a lead draws a joined row through the
   * newest member, which the row would otherwise hand over only at its own paint, after the lead's.
   */
  renew(id: string, member: Member): void {
    const row = this.#rows.get(id);
    if (row) row.member = member;
  }

  /** Forgets every message and row, for a branch about to be indexed again. */
  reset(): void {
    this.#messages.length = 0;
    this.#messageOf.clear();
    this.#rows.clear();
  }

  /** The tool calls of the stretch `id` is in, from `id` on, in order. */
  #restOfStretch(id: string): readonly string[] {
    const at = this.#messageOf.get(id);
    if (at === undefined) return [];
    let last = at;
    while (
      last + 1 < this.#messages.length &&
      !this.#messages[last + 1]?.breaks
    )
      last++;
    const ids = this.#messages.slice(at, last + 1).flatMap((m) => m.ids);
    return ids.slice(ids.indexOf(id));
  }

  /**
   * A row paints. Undefined when it draws alone: blocks are off, or no stretch holds the call.
   * `claimed` when a lead drew it this frame, so it draws nothing. Else it leads: `after` are the
   * joined rows that follow it in its stretch, in order, each with `claim`, which the lead calls
   * for each row it draws; a row it does not claim paints itself. `joined` says it joined after a
   * lead above it painted, so it should ask for one more frame for that lead to draw it; it is
   * true only at a row's first paint.
   */
  paint(
    id: string,
    member: Member,
  ):
    | "claimed"
    | { after: readonly { member: Member; claim(): void }[]; joined: boolean }
    | undefined {
    if (!this.#enabled() || !this.#messageOf.has(id)) return undefined;
    const seq = ++this.#seq;
    const joined = this.#rows.get(id);
    // A row joining after a lead above it painted this frame: that lead draws it from the next
    const late = !joined && this.#joinedBefore(id);
    const me: Joined = joined
      ? { ...joined, member, before: joined.seq, seq }
      : { member, seq, before: 0, claimed: 0 };
    this.#rows.set(id, me);
    // Claimed after this row's own last paint, which can only be by a lead above it this frame
    if (me.claimed > me.before) return "claimed";
    const after: { member: Member; claim(): void }[] = [];
    for (const next of this.#restOfStretch(id).slice(1)) {
      const row = this.#rows.get(next);
      if (!row) break;
      after.push({
        member: row.member,
        claim: () => {
          row.claimed = seq;
        },
      });
    }
    return { after, joined: late };
  }

  /** Whether a call earlier in `id`'s stretch has joined. */
  #joinedBefore(id: string): boolean {
    const at = this.#messageOf.get(id);
    if (at === undefined) return false;
    for (let i = at; i >= 0; i--) {
      const m = this.#messages[i];
      if (!m) break;
      const ids = i === at ? m.ids.slice(0, m.ids.indexOf(id)) : m.ids;
      if (ids.some((other) => this.#rows.has(other))) return true;
      if (m.breaks) break;
    }
    return false;
  }
}
