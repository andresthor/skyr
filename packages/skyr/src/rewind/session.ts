/** The user's prompts in a session, with the file records that belong to each. */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../guards.js";
import type { Stretch } from "./plan.js";
import type { RewindRecord, UndoRecord } from "./recorder.js";
import type { Snapshot } from "./snapshots.js";

export const ENTRY = "skyr-rewind";

type Session = Pick<
  ExtensionContext["sessionManager"],
  "getEntries" | "getBranch"
>;
type Entry = ReturnType<Session["getEntries"]>[number];

export type StoredRecord = RewindRecord & { v: 1; store: string };

export interface PromptPoint {
  /** The prompt's session entry. */
  id: string;
  /** As sent, unsanitized. */
  text: string;
  /** Absent where the files were not saved for this prompt, or their store is gone. */
  files?: {
    snapshot: Snapshot;
    /** The agent's work for this prompt alone. */
    own: Stretch[];
    /** All of the agent's work since, on any branch, and every restore. */
    since: Stretch[];
  };
}

const isSnapshot = (value: unknown): value is Snapshot =>
  isRecord(value) &&
  Number.isFinite(value.at) &&
  [value.tree, value.hidden, value.head].every((x) => typeof x === "string") &&
  (value.partial === undefined || value.partial === true);

const isPaths = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((x) => typeof x === "string");

const isStretch = (value: unknown): value is Stretch =>
  isRecord(value) &&
  isSnapshot(value.from) &&
  isSnapshot(value.to) &&
  (value.by === "command" || isPaths(value.by)) &&
  (value.unclear === undefined || isPaths(value.unclear));

const isState = (value: unknown) =>
  value === null ||
  (isRecord(value) &&
    typeof value.mode === "string" &&
    typeof value.oid === "string");

const isReturn = (value: unknown) =>
  isRecord(value) &&
  typeof value.path === "string" &&
  isState(value.before) &&
  isState(value.after);

/** The entry's file record, when it has one of a shape this version knows. */
export function recordOf(entry: Entry | undefined): StoredRecord | undefined {
  if (entry?.type !== "custom" || entry.customType !== ENTRY) return undefined;
  const data = entry.data;
  if (!isRecord(data) || data.v !== 1 || typeof data.store !== "string")
    return undefined;
  const known =
    data.type === "point"
      ? isSnapshot(data.snapshot)
      : data.type === "undo"
        ? isSnapshot(data.snapshot) &&
          Array.isArray(data.files) &&
          data.files.every(isReturn)
        : (data.type === "work" || data.type === "restore") &&
          isStretch(data.stretch);
  return known ? (data as unknown as StoredRecord) : undefined;
}

const isPrompt = (entry: Entry) =>
  entry.type === "message" && entry.message.role === "user";

function textOf(entry: Entry): string {
  if (entry.type !== "message" || entry.message.role !== "user") return "";
  const { content } = entry.message;
  if (typeof content === "string") return content;
  return content
    .map((part) => (part.type === "text" ? part.text : "[image]"))
    .join(" ");
}

/**
 * The prompts on the active branch, newest first. Only records in `store` count; a missing one
 * makes the work it was about the user's.
 */
export function promptsOf(
  session: Session,
  store: string | undefined,
): PromptPoint[] {
  const own = (entry: Entry | undefined) => {
    const record = recordOf(entry);
    return record?.store === store ? record : undefined;
  };
  // In the order written, whatever the branch: the files have one history, the chat has many
  const entries = session.getEntries();
  const position = new Map(entries.map(({ id }, i) => [id, i]));
  const branch = session.getBranch();
  const found: PromptPoint[] = [];
  branch.forEach((entry, i) => {
    if (!isPrompt(entry)) return;
    const prompt: PromptPoint = { id: entry.id, text: textOf(entry) };
    found.unshift(prompt);
    // Other extensions may have added an entry between the point and its prompt
    let at = i - 1;
    while (branch[at]?.type === "custom" && own(branch[at])?.type !== "point")
      at--;
    const point = own(branch[at]);
    if (point?.type !== "point") return;
    const start = position.get(branch[at]?.id ?? "") ?? entries.length;
    // After going back, a prompt that got no point of its own follows an earlier prompt's
    const first = entries.slice(start).find(isPrompt);
    if (first?.id !== entry.id) return;
    const next = branch.findIndex((later, j) => j > i && isPrompt(later));
    prompt.files = {
      snapshot: point.snapshot,
      own: branch
        .slice(i, next < 0 ? undefined : next)
        .map(own)
        .flatMap((r) => (r?.type === "work" ? [r.stretch] : [])),
      since: entries
        .slice(start)
        .map(own)
        .flatMap((r) =>
          r?.type === "work" || r?.type === "restore" ? [r.stretch] : [],
        ),
    };
  });
  return found;
}

/** The latest rewind of the files, on any branch of the chat, when `store` holds it. */
export function lastRewind(
  session: Pick<Session, "getEntries">,
  store: string,
): UndoRecord | undefined {
  const rewinds = session
    .getEntries()
    .map(recordOf)
    .flatMap((r) => (r?.type === "undo" ? [r] : []));
  const last = rewinds.at(-1);
  return last?.store === store ? last : undefined;
}
