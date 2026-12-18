import { afterEach, expect, test, vi } from "vitest";
import { vakaMarks } from "../src/peers/vaka.js";

afterEach(() => vi.useRealTimers());

test("each mark counts once, for its own text only", () => {
  const marks = vakaMarks();
  marks.note("yes");
  marks.note("yes");
  expect(marks.take("no")).toBe(false);
  expect(marks.take("yes")).toBe(true);
  expect(marks.take("yes")).toBe(true);
  expect(marks.take("yes")).toBe(false);
});

test("a mark older than 5 s counts for nothing", () => {
  vi.useFakeTimers();
  const marks = vakaMarks();
  marks.note("old");
  vi.advanceTimersByTime(4_999);
  marks.note("new");
  expect(marks.take("old")).toBe(true);
  marks.note("old");
  vi.advanceTimersByTime(5_000);
  expect(marks.take("old")).toBe(false);
  expect(marks.take("new")).toBe(false);
});
