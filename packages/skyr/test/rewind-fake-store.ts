/**
 * The snapshot store without git, for tests that play thousands of steps. It knows one
 * `.gitignore`, in the root, whose lines are folders. `rewind-random.test.ts` plays some of its
 * sequences on the real store too, which is what keeps this one honest.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type FileState,
  type Sight,
  type Snapshot,
  type SnapshotStore,
  sameState,
} from "../src/rewind/snapshots.js";

export const oidOfText = (text: string | Buffer): string =>
  createHash("sha1")
    .update(`blob ${Buffer.byteLength(text)}\0`)
    .update(text)
    .digest("hex");

type Tree = ReadonlyMap<string, FileState>;

export function fakeStore(root: string): SnapshotStore {
  const blobs = new Map<string, Buffer>();
  const trees: Tree[] = [];
  const hiddenLists: ReadonlySet<string>[] = [];
  const treeOf = ({ tree }: Snapshot) => trees[Number(tree)] ?? new Map();
  const hiddenOf = ({ hidden }: Snapshot) =>
    hiddenLists[Number(hidden)] ?? new Set<string>();

  const hides = (snapshot: Snapshot, path: string) =>
    [...hiddenOf(snapshot)].some((folder) => path.startsWith(folder));

  function scan() {
    const rules = join(root, ".gitignore");
    const ignored =
      existsSync(rules) && lstatSync(rules).isFile()
        ? readFileSync(rules, "utf8").split("\n").filter(Boolean)
        : [];
    const tree = new Map<string, FileState>();
    const hidden = new Set<string>();
    const walk = (dir: string) => {
      for (const entry of readdirSync(join(root, dir), {
        withFileTypes: true,
      })) {
        const path = `${dir}${entry.name}`;
        if (entry.isDirectory()) {
          if (ignored.includes(`${path}/`)) hidden.add(`${path}/`);
          else walk(`${path}/`);
          continue;
        }
        const content = readFileSync(join(root, path));
        const oid = oidOfText(content);
        blobs.set(oid, content);
        const executable = lstatSync(join(root, path)).mode & 0o100;
        tree.set(path, { mode: executable ? "100755" : "100644", oid });
      }
    };
    walk("");
    return { tree, hidden };
  }

  return {
    id: "fake",
    root,
    async take() {
      const { tree, hidden } = scan();
      const same = trees.findIndex(
        (old) =>
          old.size === tree.size &&
          [...tree].every(([path, at]) => sameState(old.get(path) ?? null, at)),
      );
      return {
        // The kernel's clock for file times runs a few milliseconds behind
        at: Date.now() - 20,
        tree: String(same >= 0 ? same : trees.push(tree) - 1),
        hidden: String(hiddenLists.push(hidden) - 1),
        head: "",
      };
    },
    async changes(pairs) {
      return pairs.map(([from, to]) => {
        const [a, b] = [treeOf(from), treeOf(to)];
        const sight = (snapshot: Snapshot, tree: Tree, path: string): Sight =>
          tree.get(path) ?? (hides(snapshot, path) ? "unseen" : null);
        return [...new Set([...a.keys(), ...b.keys()])]
          .filter(
            (path) => !sameState(a.get(path) ?? null, b.get(path) ?? null),
          )
          .map((path) => ({
            path,
            before: sight(from, a, path),
            after: sight(to, b, path),
          }));
      });
    },
    lostHidden: async (from, to) =>
      [...hiddenOf(from)].some(
        (path) => !hiddenOf(to).has(path) && !existsSync(join(root, path)),
      ),
    lines: async (pairs) => pairs.map(() => []),
    peek: () => Promise.reject(new Error("the fake store has no peek")),
    patch: async () => {
      throw new Error("the fake store makes no diffs");
    },
    missing: async (oids) => oids.filter((oid) => !blobs.has(oid)),
    async blob(oid) {
      const content = blobs.get(oid);
      if (!content) throw new Error(`no blob ${oid}`);
      return content;
    },
    texts: async (oids) =>
      new Map(
        oids.flatMap((oid) => {
          const content = blobs.get(oid);
          return content ? [[oid, content.toString()] as const] : [];
        }),
      ),
    stashed: async () => [],
    contents: async (snapshot) =>
      new Set([...treeOf(snapshot).values()].map(({ oid }) => oid)),
    hides: async (snapshot, path) => hides(snapshot, path),
    async close() {},
  };
}
