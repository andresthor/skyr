/** Plays a session of the agent's and the user's changes on real files, through the real recorder. */
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  planRewind,
  planUndo,
  type RewindPlan,
  type Stretch,
} from "../src/rewind/plan.js";
import { createRecorder, type UndoRecord } from "../src/rewind/recorder.js";
import { restoreFiles } from "../src/rewind/restore.js";
import { gitRepo, opened, put, scratchDir } from "./rewind.js";

/** A repo holding `files`, with the chosen point right after they were written. */
export async function session(
  files: Record<string, string> = {},
  prepare: (repo: string) => void = () => {},
) {
  const repo = gitRepo("rewind-repo-");
  put(repo, files);
  prepare(repo);
  const store = await opened(scratchDir("rewind-agent-"), repo);
  const start = await store.take();
  const stretches: Stretch[] = [];
  let undoable: UndoRecord | undefined;
  const recorder = createRecorder(
    store,
    repo,
    (record) => {
      if (record.type === "undo") undoable = record;
      else if (record.type !== "point") stretches.push(record.stretch);
    },
    (cause) => {
      throw cause;
    },
  );
  const at = (path: string) => join(repo, path);
  const restore = async (plan: RewindPlan) => {
    const done = await recorder.during(plan.back, () =>
      restoreFiles(store, plan.back, repo),
    );
    return {
      back: [...done.restored].sort(),
      kept: [...plan.kept, ...done.kept].map(({ path }) => path).sort(),
    };
  };
  const plan = async () => {
    await recorder.flush();
    return planRewind(store, start, stretches, await store.take());
  };
  return {
    repo,
    at,
    store,
    stretches,
    plan,
    /** The agent's edit tool writes these files; `meanwhile` is what you save as it does. */
    async edits(
      changed: Record<string, string>,
      { how = "done" as "done" | "failed", meanwhile = {} } = {},
    ) {
      for (const path of Object.keys(changed))
        await recorder.begin({ id: path, writes: { path }, nested: false });
      put(repo, { ...changed, ...meanwhile });
      for (const path of Object.keys(changed)) await recorder.end(path, how);
      await recorder.flush();
    },
    /** The agent's shell runs `work`. */
    async runs(work: () => void) {
      await recorder.begin({ id: "run", writes: "command", nested: false });
      work();
      await recorder.end("run", "done");
      await recorder.flush();
    },
    read: (path: string) =>
      existsSync(at(path)) ? readFileSync(at(path), "utf8") : undefined,
    rewind: async () => restore(await plan()),
    /** Takes every change back, whoever made it: the worst a rewind could get wrong. */
    async rewindAll() {
      const [changes = []] = await store.changes([[start, await store.take()]]);
      return restore({
        back: changes.map(({ path, before, after }) => ({
          path,
          before: before === "unseen" ? null : before,
          after: after === "unseen" ? null : after,
          byCommand: false,
        })),
        kept: [],
      });
    },
    /** Every file outside `.git`: its path, mode and content. */
    disk: () =>
      (readdirSync(repo, { recursive: true }) as string[])
        .filter((path) => !/(^|\/)\.git(\/|$)/.test(path))
        .sort()
        .flatMap((path) => {
          const stats = lstatSync(at(path));
          return stats.isDirectory()
            ? []
            : [`${path} ${stats.mode} ${readFileSync(at(path), "utf8")}`];
        }),
    async undo() {
      if (!undoable) throw new Error("no rewind to undo");
      return restore(await planUndo(store, undoable, await store.take()));
    },
  };
}
