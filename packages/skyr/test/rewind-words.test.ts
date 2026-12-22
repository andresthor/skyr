import { expect, test } from "vitest";
import { noteOf, summaryOf } from "../src/rewind/words.js";
import { expectInert, HOSTILE } from "./session.js";

test("a path in the reason a file was kept can't act on the terminal", () => {
  const outcome = {
    scope: "both" as const,
    prompt: HOSTILE,
    restored: [HOSTILE],
    kept: [{ path: HOSTILE, why: `${HOSTILE} is not a folder any more` }],
  };
  expectInert([summaryOf(outcome)], 10_000);
  // The model gets the exact name, with what would act on a terminal escaped
  expect(noteOf(outcome)).not.toMatch(/\p{Cc}|\u202e/u);
});
