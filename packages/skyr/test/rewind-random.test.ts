// What a rewind takes off the disk stays within reach: random sequences of agent and user changes,
// rewinds and undos, checked after every step. REWIND_SEED=<n> plays one sequence again.
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { expect, test } from "vitest";
import type { RewindPlan } from "../src/rewind/plan.js";
import { rewindsIn } from "../src/rewind/taken.js";
import { oidOfText } from "./rewind-fake-store.js";
import { session } from "./rewind-play.js";

const STEPS = 16;
/** `d` is a file in some sequences and a folder in others; `lib/` is ignored at times. */
const PATHS = ["a.js", "b.js", "d", "d/x.js", "d/y.js", "lib/z.js", "lib/w"];

/** Mulberry32: the same numbers for the same seed, everywhere. */
function randomFrom(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const below = (n: number) => Math.floor(next() * n);
  return {
    below,
    chance: (share: number) => next() < share,
    pick: <T>(items: readonly T[]): T => items[below(items.length)] as T,
  };
}

async function play(seed: number, fake: boolean): Promise<void> {
  const random = randomFrom(seed);
  const s = await session(
    { "a.js": "const start = a;\n", "d/x.js": "const start = x;\n" },
    () => {},
    { fake },
  );
  const log: string[] = [];
  const points = [await s.point()];

  const onDisk = () =>
    new Map(
      (readdirSync(s.repo, { recursive: true }) as string[])
        .filter(
          (path) =>
            !/(^|\/)\.git(\/|$)/.test(path) && lstatSync(s.at(path)).isFile(),
        )
        .map((path) => [path, readFileSync(s.at(path), "utf8")]),
    );
  /** Whoever writes a path may replace a folder there, or a file that is in the way of one. */
  const write = (path: string, text: string) => {
    for (let dir = dirname(path); dir !== "."; dir = dirname(dir))
      if (existsSync(s.at(dir)) && !lstatSync(s.at(dir)).isDirectory())
        rmSync(s.at(dir));
    if (existsSync(s.at(path)) && lstatSync(s.at(path)).isDirectory())
      rmSync(s.at(path), { recursive: true });
    mkdirSync(dirname(s.at(path)), { recursive: true });
    writeFileSync(s.at(path), text);
  };
  let written = 0;
  const textBy = (who: string, path: string) => {
    if (random.chance(0.05)) return "";
    const fresh = `${who} wrote line ${++written};\n`;
    const old = onDisk().get(path);
    const common = random.chance(0.3) ? "import common from here;\n" : "";
    return old !== undefined && random.chance(0.6)
      ? `${old}${fresh}`
      : `${common}${fresh}`;
  };
  const change = (who: string) => {
    const files = [...onDisk().keys()];
    const path = random.pick(PATHS);
    const from = files.length > 0 ? random.pick(files) : undefined;
    const kind = random.below(8);
    if (from === undefined || kind < 3) {
      write(path, textBy(who, path));
      return `writes ${path}`;
    }
    if (kind === 3) {
      rmSync(s.at(from));
      return `deletes ${from}`;
    }
    if (kind === 4) {
      write(".gitignore", random.chance(0.5) ? "lib/\n" : "# none\n");
      return "changes .gitignore";
    }
    if (kind === 5) {
      chmodSync(s.at(from), 0o755);
      return `makes ${from} executable`;
    }
    const to = `${random.pick(["a.js", "b.js", "lib/z.js", "new"])}`;
    if (to === from) return "does nothing";
    write(to, "");
    if (kind === 6) copyFileSync(s.at(from), s.at(to));
    else renameSync(s.at(from), s.at(to));
    return `${kind === 6 ? "copies" : "moves"} ${from} to ${to}`;
  };

  /** Every content that a rewind or an undo took off the disk. */
  const taken = new Set<string>();
  /** What rewinds and undos wrote, by path: all that an undo may replace. */
  const put = new Set<string>();
  const restore = async (plan: RewindPlan, undo: boolean) => {
    // The user goes on typing while the box is open
    const raced = random.chance(0.15);
    if (raced) log.push(`  meanwhile the user ${change("user")}`);
    const cut = random.chance(0.1) ? random.below(3) : undefined;
    if (cut !== undefined) log.push(`  Pi dies after ${cut} files`);
    const before = onDisk();
    const { back, kept } = await s.restore(plan, cut);
    const after = onDisk();
    const contents = new Set(after.values());
    log.push(`  back: ${back}; kept: ${kept}`);
    const saved = new Set(
      rewindsIn(s.records)
        .at(-1)
        ?.files.flatMap(({ after }) => (after ? [after.oid] : [])),
    );
    for (const [path, text] of before) {
      if (undo && after.get(path) !== text)
        expect(put, `the undo replaced ${path}`).toContain(`${path}\0${text}`);
      if (after.get(path) !== text) taken.add(text);
      if (contents.has(text)) continue;
      expect(saved, `${path} went without a record`).toContain(oidOfText(text));
      expect(await s.store.missing([oidOfText(text)])).toEqual([]);
    }
    for (const path of back) {
      const text = after.get(path);
      if (text !== undefined) put.add(`${path}\0${text}`);
    }
    if (undo && !raced && cut === undefined)
      expect(back, "all that was offered came back").toHaveLength(
        plan.back.length,
      );
  };

  const step = async () => {
    const kind = random.below(10);
    if (kind < 2) {
      const files = PATHS.filter((path) => random.chance(0.3) && path !== "d");
      const free = files.filter(
        (path) =>
          !existsSync(s.at(dirname(path))) ||
          lstatSync(s.at(dirname(path))).isDirectory(),
      );
      log.push(`the agent edits ${free}`);
      await s.edits(
        Object.fromEntries(free.map((path) => [path, textBy("agent", path)])),
      );
    } else if (kind < 4)
      await s.runs(() => void log.push(`the agent ${change("agent")}`));
    else if (kind < 6) log.push(`the user ${change("user")}`);
    else if (kind === 6) {
      log.push("a prompt");
      points.push(await s.point());
    } else if (kind < 9) {
      const n = random.below(points.length);
      log.push(`rewind to prompt ${n}`);
      const plan = await s.plan(points[n]);
      if (plan.back.length > 0) await restore(plan, false);
    } else {
      const offers = await s.offers();
      if (offers.length === 0) return;
      const n = random.below(offers.length);
      log.push(`undo ${n} of ${offers.length}`);
      await restore(offers[n]?.plan ?? { back: [], kept: [] }, true);
    }
  };

  try {
    for (let n = 0; n < STEPS; n++) {
      await step();
      const contents = new Set(onDisk().values());
      const offered = new Set(
        (await s.offers()).flatMap(({ plan }) =>
          plan.back.flatMap(({ before }) => (before ? [before.oid] : [])),
        ),
      );
      for (const text of taken)
        if (!contents.has(text))
          expect(offered, `out of reach: ${text}`).toContain(oidOfText(text));
    }
  } catch (error: unknown) {
    throw new Error(`REWIND_SEED=${seed}\n${log.join("\n")}`, { cause: error });
  }
}

const asked = Number(process.env.REWIND_SEED);
const seeds = (count: number) =>
  asked ? [asked] : Array.from({ length: count }, (_, i) => i + 1);

test("nothing a rewind takes gets out of reach, and an undo replaces only what a rewind put there", async () => {
  for (const seed of seeds(250)) await play(seed, true);
}, 60_000);

test("nor on the real store", async () => {
  await Promise.all(seeds(4).map((seed) => play(seed, false)));
}, 60_000);
