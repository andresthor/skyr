/** What a rewind tells the user, and the note that keeps the model from trusting old contents. */
import { plural } from "../ui/format.js";
import { clip, oneLine, quoted, sanitize } from "../ui/text.js";
import type { KeptFile } from "./restore.js";

export type Outcome = { kept: readonly KeptFile[] } & (
  | {
      scope: "chat";
      /** Paths left as the agent changed them; undefined when nobody could look. */
      changed: readonly string[] | undefined;
    }
  | {
      scope: "files" | "both";
      /** The prompt gone back to. */
      prompt: string;
      restored: readonly string[];
    }
  /** `undo` is the whole last rewind, `earlier` only what an older one took. */
  | { scope: "undo" | "earlier"; restored: readonly string[] }
);

const MODEL_FILES = 50;
const USER_FILES = 4;

function listed(items: readonly string[], max: number): string {
  const more = items.length - max;
  const shown = items.slice(0, max).join(", ");
  return more > 0 ? `${shown} and ${more} more` : shown;
}

/** For the user: one line. */
export function summaryOf(outcome: Outcome): string {
  if (outcome.scope === "chat") {
    const left = outcome.changed?.length ?? 0;
    return left > 0
      ? `rewind: went back in the chat; ${plural(left, "changed file")} left as they are`
      : "rewind: went back in the chat";
  }
  const { scope, restored, kept } = outcome;
  const names = restored.map((path) => clip(sanitize(path), 60));
  const files =
    names.length > 0
      ? `${plural(names.length, "file")} (${listed(names, USER_FILES)})`
      : "no files";
  const stays =
    kept.length > 0
      ? `. Kept as they are: ${listed(
          kept.map(
            ({ path, why }) =>
              `${clip(sanitize(path), 60)} (${oneLine(why, 100)})`,
          ),
          USER_FILES,
        )}`
      : "";
  const undo =
    names.length > 0
      ? `. To ${scope === "undo" ? "redo" : "undo"}: /rewind, first row`
      : "";
  if (scope === "undo")
    return `rewind: undid the last rewind of ${files}${stays}${undo}`;
  if (scope === "earlier")
    return `rewind: brought back ${files}${stays}${undo}`;
  return `rewind: took back ${files}${scope === "both" ? " and the chat" : ""}${stays}${undo}`;
}

/** For the model; undefined when what it remembers still holds. */
export function noteOf(outcome: Outcome): string | undefined {
  const reread =
    "Read a file again before you rely on what you remember of it.";
  const names = (paths: readonly string[]) =>
    listed(
      paths.map((path) => quoted(path, 300)),
      MODEL_FILES,
    );
  const stayed = listed(
    outcome.kept.map(
      ({ path, why }) => `${quoted(path, 300)} (${oneLine(why, 100)})`,
    ),
    MODEL_FILES,
  );
  if (outcome.scope !== "chat" && outcome.scope !== "both")
    return [
      outcome.scope === "files"
        ? `The user took back your file changes since their message ${quoted(outcome.prompt, 200)}. These files are again as they were before it, or gone if you had made them: ${names(outcome.restored) || "none"}.`
        : `The user undid an earlier rewind of the files. These files were just written, or removed: ${names(outcome.restored) || "none"}.`,
      ...(stayed ? [`These stay as they are now: ${stayed}.`] : []),
      reread,
    ].join("\n");
  const went = "The user went back to this point of the conversation.";
  if (outcome.scope === "chat" && !outcome.changed)
    return `${went} The files were not taken back, so some may have changed after it. ${reread}`;
  const left =
    outcome.scope === "chat"
      ? [names(outcome.changed ?? []), stayed].filter(Boolean).join(", ")
      : stayed;
  if (!left) return undefined;
  return `${went} Some files were changed after it and were not taken back: ${left}. ${reread}`;
}
