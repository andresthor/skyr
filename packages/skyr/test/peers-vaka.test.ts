import { afterEach, expect, test, vi } from "vitest";
import { followVaka } from "../src/peers/vaka.js";

afterEach(() => vi.useRealTimers());

/** A stand-in for Pi's bus, which calls each handler as it emits. */
function bus() {
  const handlers = new Map<string, ((data: unknown) => void)[]>();
  return {
    on(channel: string, handler: (data: unknown) => void) {
      handlers.set(channel, [...(handlers.get(channel) ?? []), handler]);
      return () => undefined;
    },
    emit: (channel: string, data: unknown) => {
      for (const h of handlers.get(channel) ?? []) h(data);
    },
  };
}

test("each mark counts once, for its own text only", () => {
  const b = bus();
  const vaka = followVaka(b);
  b.emit("vaka:user-message", { text: "yes" });
  b.emit("vaka:user-message", { text: "yes" });
  expect(vaka.take("no")).toBe(false);
  expect(vaka.take("yes")).toBe(true);
  expect(vaka.take("yes")).toBe(true);
  expect(vaka.take("yes")).toBe(false);
});

test("a mark of another shape or on another channel counts for nothing", () => {
  const b = bus();
  const vaka = followVaka(b);
  for (const data of [
    undefined,
    "yes",
    ["yes"],
    { text: 1 },
    { message: "yes" },
  ]) {
    b.emit("vaka:user-message", data);
  }
  b.emit("vaka:other", { text: "yes" });
  expect(vaka.take("yes")).toBe(false);
});

test("a mark older than 5 s counts for nothing", () => {
  vi.useFakeTimers();
  const b = bus();
  const vaka = followVaka(b);
  b.emit("vaka:user-message", { text: "old" });
  vi.advanceTimersByTime(4_999);
  b.emit("vaka:user-message", { text: "new" });
  expect(vaka.take("old")).toBe(true);
  b.emit("vaka:user-message", { text: "old" });
  vi.advanceTimersByTime(5_000);
  expect(vaka.take("old")).toBe(false);
  expect(vaka.take("new")).toBe(false);
});
