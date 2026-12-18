import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../guards.js";

/** The bus channel on which vaka names a message its user sent from its page. */
const CHANNEL = "vaka:user-message";
/** How long a mark waits for Pi's input to meet its message. */
const MARK_MS = 5_000;

/**
 * Follows vaka's marks on Pi's event bus: `take(text)` is true once for each `{text}` vaka named
 * within the last 5 s, so each such message counts as typed once and an old mark counts for none.
 * The handler stays synchronous, so a mark is noted before vaka's next line hands its message to Pi.
 */
export function followVaka(events: Pick<ExtensionAPI["events"], "on">): {
  take(text: string): boolean;
} {
  let marks: { text: string; at: number }[] = [];
  const live = (now: number) => marks.filter((m) => now - m.at < MARK_MS);
  events.on(CHANNEL, (data) => {
    if (!isRecord(data) || typeof data.text !== "string") return;
    const now = Date.now();
    marks = [...live(now), { text: data.text, at: now }];
  });
  return {
    take(text) {
      marks = live(Date.now());
      const at = marks.findIndex((m) => m.text === text);
      if (at === -1) return false;
      marks.splice(at, 1);
      return true;
    },
  };
}
