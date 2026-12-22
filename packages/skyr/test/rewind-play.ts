/** Plays a session of the agent's and the user's changes on real files, through the real recorder. */
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  planRewind,
  type RewindPlan,
  type Stretch,
} from "../src/rewind/plan.js";
import { createRecorder, type RewindRecord } from "../src/rewind/recorder.js";
import { restoreFiles } from "../src/rewind/restore.js";
import { offersOf, rewindsIn } from "../src/rewind/taken.js";
import { gitRepo, opened, put, scratchDir } from "./rewind.js";
import { fakeStore } from "./rewind-fake-store.js";

/** A repo holding `files`, with the chosen point right after they were written. */
export async function session(
  files: Record<string, string> = {},
  prepare: (repo: string) => void = () => {},
  { fake = false } = {},
) {
  const repo = fake ? scratchDir("rewind-plain-") : gitRepo("rewind-repo-");
  put(repo, files);
  prepare(repo);
  const store = fake
    ? fakeStore(repo)
    : await opened(scratchDir("rewind-agent-"), repo);
  const start = await store.take();
  const stretches: Stretch[] = [];
  const records: RewindRecord[] = [];
  const recorder = createRecorder(
    store,
    repo,
    (record) => {
      records.push(record);
      if (record.type === "work" || record.type === "restore")
        stretches.push(record.stretch);
    },
    (cause) => {
      throw cause;
    },
  );
  const at = (path: string) => join(repo, path);
  /** `diesAfter` cuts it off once that many files are done. */
  const restore = async (plan: RewindPlan, diesAfter?: number) => {
    const files = plan.back.slice(0, diesAfter);
    const cut = new Error("Pi died");
    let done: Awaited<ReturnType<typeof restoreFiles>> | undefined;
    await recorder
      .during(plan.back, async () => {
        done = await restoreFiles(store, files, repo);
        if (diesAfter !== undefined) throw cut;
        return done;
      })
      .catch((error: unknown) => {
        if (error !== cut) throw error;
      });
    return {
      back: [...(done?.restored ?? [])].sort(),
      kept: [...plan.kept, ...(done?.kept ?? [])].map((k) => k.path).sort(),
    };
  };
  const plan = async (point = { snapshot: start, done: 0 }) => {
    await recorder.flush();
    const since = stretches.slice(point.done);
    return planRewind(store, point.snapshot, since, await store.take());
  };
  const offers = async () =>
    offersOf(store, rewindsIn(records), await store.take());
  return {
    repo,
    at,
    store,
    stretches,
    records,
    plan,
    offers,
    restore,
    /** A prompt to go back to later, for `plan`. */
    async point() {
      await recorder.flush();
      return { snapshot: await store.take(), done: stretches.length };
    },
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
      const [offer] = await offers();
      if (!offer?.whole) throw new Error("no rewind to undo");
      return restore(offer.plan);
    },
  };
}
