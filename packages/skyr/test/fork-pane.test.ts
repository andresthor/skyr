import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import { registerForkPane } from "../src/fork-pane.js";
import { scratchDir } from "./session.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

/** `/fork-pane` on a host that records what it runs and says. */
async function forkPane(
  o: {
    idle?: boolean;
    saved?: boolean;
    leaf?: string;
    code?: number;
    running?: boolean;
  } = {},
) {
  const dir = scratchDir("fork");
  const file = join(dir, "session.jsonl");
  if (o.saved ?? true) writeFileSync(file, "{}\n");
  const exec = vi.fn(async () => ({ code: o.code ?? 0, stderr: "no rex\n" }));
  const notices: string[] = [];
  let run: (args: string, ctx: unknown) => Promise<void> = async () => {};
  registerForkPane(
    {
      exec,
      registerCommand: (_name: string, c: { handler: typeof run }) => {
        run = c.handler;
      },
    } as never,
    { running: () => o.running ?? false },
  );
  await run("", {
    cwd: dir,
    isIdle: () => o.idle ?? true,
    sessionManager: {
      getSessionFile: () => file,
      getEntries: () => [{ id: "a" }, { id: "b" }],
      getLeafId: () => o.leaf ?? "b",
    },
    ui: { notify: (text: string) => notices.push(text) },
  });
  return { exec, notices, dir, file };
}

test("in Rex it splits beside this pane and forks the saved session there", async () => {
  vi.stubEnv("REX_BLOCK", "block:1");
  const { exec, notices, dir, file } = await forkPane();
  expect(notices).toEqual([]);
  const [command, args] = exec.mock.calls[0] as unknown as [string, string[]];
  expect(command).toBe("rex");
  expect(args.slice(0, 5)).toEqual(["split", "-b", "block:1", "--cwd", dir]);
  expect(args.slice(-2)).toEqual(["--fork", file]);
});

test("outside Rex, mid-run and before anything is saved it says why and runs nothing", async () => {
  vi.stubEnv("REX_BLOCK", "");
  const outside = await forkPane();
  expect(outside.notices[0]).toContain("not in one");
  vi.stubEnv("REX_BLOCK", "block:1");
  const busy = await forkPane({ idle: false });
  const unsaved = await forkPane({ saved: false });
  expect(busy.notices[0]).toContain("until the agent is done");
  expect(unsaved.notices[0]).toContain("nothing to fork");
  for (const { exec } of [outside, busy, unsaved])
    expect(exec).not.toHaveBeenCalled();
});

test("the pane's pi gets this one's limits and extensions, and nothing else of its command line", async () => {
  vi.stubEnv("REX_BLOCK", "block:1");
  const argv = process.argv;
  process.argv = [
    argv[0]!,
    "/$bunfs/root/pi",
    ..."-t read --no-mcp -e . --api-key secret --continue hello".split(" "),
  ];
  try {
    const { exec, dir } = await forkPane();
    const [, args] = exec.mock.calls[0] as unknown as [string, string[]];
    const pi = args.slice(args.indexOf("--") + 1, -2);
    expect(args).toContain(dir);
    expect(pi).toEqual([
      process.execPath,
      "-t",
      "read",
      "--no-mcp",
      "-e",
      process.cwd(),
    ]);
  } finally {
    process.argv = argv;
  }
});

test("after /tree, or when rex refuses, it says so", async () => {
  vi.stubEnv("REX_BLOCK", "block:1");
  const back = await forkPane({ leaf: "a" });
  expect(back.notices[0]).toContain("send one first");
  expect(back.exec).not.toHaveBeenCalled();
  const refused = await forkPane({ code: 1 });
  expect(refused.notices[0]).toBe(
    "/fork-pane: rex could not split (no rex); /fork forks here",
  );
});

/** What `/fork-pane` starts the pane with when this pi was given `args` and `env`. */
async function started(args: string[], env: Record<string, string> = {}) {
  vi.stubEnv("REX_BLOCK", "block:1");
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const argv = process.argv;
  process.argv = [argv[0]!, "/$bunfs/root/pi", ...args];
  try {
    const { exec } = await forkPane();
    const [, run] = exec.mock.calls[0] as unknown as [string, string[]];
    return {
      env: run.filter((_, i) => run[i - 1] === "--env"),
      flags: run.slice(run.indexOf("--") + 2, -2),
    };
  } finally {
    process.argv = argv;
  }
}

test("what walls a session off or keeps it offline goes to the pane", async () => {
  const names = [
    "CLAUDE_CONFIG_DIR",
    "PRIVATE_CLAUDE_DIR",
    "PRIVATE_STATE_DIR",
    "PI_OFFLINE",
    "SKYR_CHILD_EXTENSIONS",
  ];
  const { env } = await started(
    [],
    Object.fromEntries(names.map((n) => [n, "x"])),
  );
  expect(env).toEqual(expect.arrayContaining(names));
});

test("an extension's own flags go along, and nothing after a --", async () => {
  const { flags } = await started(
    "--agent-dir d --plan --ssh box --x=-v -- --no-mcp".split(" "),
  );
  expect(flags).toEqual(["--plan", "--ssh=box", "--x=-v"]);
});

test("every flag this Pi keeps for a resume command reaches the pane", async () => {
  // Pi exports its parser but not the list of flags, so the names come from its source
  const source = readFileSync(
    new URL(
      "../node_modules/@earendil-works/pi-coding-agent/dist/cli/args.js",
      import.meta.url,
    ),
    "utf8",
  );
  const known = new Set(
    [...source.matchAll(/arg === "(-{1,2}[a-z-]+)"/g)].map((m) => m[1]!),
  );
  const kept = [...known].filter(
    (flag) => parseArgs([flag, "value"]).resumeFlags[0] === flag,
  );
  expect(kept).toContain("--no-mcp");
  for (const flag of kept) {
    const { flags } = await started([flag, "value"]);
    expect(flags[0], flag).toBe(flag);
  }
});

test("background work that stays behind is named", async () => {
  vi.stubEnv("REX_BLOCK", "block:1");
  const { notices } = await forkPane({ running: true });
  expect(notices).toEqual([
    "/fork-pane: background jobs stay here; the fork is not told when they end",
  ]);
});
