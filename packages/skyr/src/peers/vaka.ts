/** How long a mark waits for Pi's input to meet its message. */
const MARK_MS = 5_000;

/**
 * The messages vaka named as its user's: `take(text)` is true once for each `note(text)` made
 * within the last 5 s, so each such message counts as typed once and an old mark counts for none.
 */
export function vakaMarks(): {
  note(text: string): void;
  take(text: string): boolean;
} {
  let marks: { text: string; at: number }[] = [];
  const live = (now: number) => marks.filter((m) => now - m.at < MARK_MS);
  return {
    note(text) {
      const now = Date.now();
      marks = [...live(now), { text, at: now }];
    },
    take(text) {
      marks = live(Date.now());
      const at = marks.findIndex((m) => m.text === text);
      if (at === -1) return false;
      marks.splice(at, 1);
      return true;
    },
  };
}
