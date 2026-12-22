/** What a rewind tells the user, and the note that keeps the model from trusting old contents. */
import { plural } from "../ui/format.js";
import { clip, oneLine, quoted, sanitize } from "../ui/text.js";
import type { Scope } from "./box.js";
import type { KeptFile } from "./restore.js";

export interface Outcome {
  scope: Scope;
  /** The prompt gone back to. */
  prompt: string;
  /**
   * Paths taken back; with `chat`, those that were left changed instead. Undefined when nobody
   * could look at the files.
   */
  files: readonly string[] | undefined;
  kept: readonly KeptFile[];
}

const MODEL_FILES = 50;
const USER_FILES = 4;

function listed(items: readonly string[], max: number): string {
  const more = items.length - max;
  const shown = items.slice(0, max).join(", ");
  return more > 0 ? `${shown} and ${more} more` : shown;
}

/** For the user: one line. */
export function summaryOf({ scope, files = [], kept }: Outcome): string {
  if (scope === "chat")
    return files.length > 0
      ? `rewind: went back in the chat; ${plural(files.length, "changed file")} left as they are`
      : "rewind: went back in the chat";
  const stays =
    kept.length > 0
      ? `; left as they are: ${listed(
          kept.map(
            ({ path, why }) =>
              `${clip(sanitize(path), 60)} (${oneLine(why, 100)})`,
          ),
          USER_FILES,
        )}`
      : "";
  const chat = scope === "both" ? " and the chat" : "";
  return `rewind: took back ${plural(files.length, "file")}${chat}${stays}`;
}

/** For the model; undefined when what it remembers still holds. */
export function noteOf({
  scope,
  prompt,
  files,
  kept,
}: Outcome): string | undefined {
  const reread =
    "Read a file again before you rely on what you remember of it.";
  if (!files)
    return `The user went back to this point of the conversation. The files were not taken back, so some may have changed after it. ${reread}`;
  const paths = listed(
    files.map((path) => quoted(path, 300)),
    MODEL_FILES,
  );
  const stayed = listed(
    kept.map(({ path, why }) => `${quoted(path, 300)} (${oneLine(why, 100)})`),
    MODEL_FILES,
  );
  if (scope === "files")
    return [
      `The user took back your file changes since their message ${quoted(prompt, 200)}. These files are again as they were before it, or gone if you had made them: ${paths || "none"}.`,
      ...(stayed ? [`These stay as they are now: ${stayed}.`] : []),
      reread,
    ].join("\n");
  const changed =
    scope === "chat" ? [paths, stayed].filter(Boolean).join(", ") : stayed;
  if (!changed) return undefined;
  return `The user went back to this point of the conversation. Some files were changed after it and were not taken back: ${changed}. ${reread}`;
}
