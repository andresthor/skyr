/** The session's spoken text, for a side call that needs only some of it. */
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/** A user or assistant message of the branch. */
export interface Said {
  role: "user" | "assistant";
  /** Its text blocks; empty for a message of tool calls or images only. */
  text: string;
  /** Unix milliseconds. */
  timestamp: number;
  /** An assistant message that was not stopped or failed, and calls no tool. */
  answer: boolean;
}

/** What the user and the model said on this branch, oldest first. */
export function saidOn(branch: readonly SessionEntry[]): Said[] {
  return branch.flatMap((entry) => {
    if (entry.type !== "message") return [];
    const { message } = entry;
    if (message.role !== "user" && message.role !== "assistant") return [];
    const { role, content, timestamp } = message;
    const text =
      typeof content === "string"
        ? content
        : content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
    const answer =
      message.role === "assistant" &&
      (message.stopReason === "stop" || message.stopReason === "length");
    return [{ role, text: text.trim(), timestamp, answer }];
  });
}

/**
 * `text` cut in its middle to about `max` characters, so a long message keeps both what it opens
 * with and what it ends on.
 */
export function excerpt(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n[…]\n${text.slice(-half)}`;
}
