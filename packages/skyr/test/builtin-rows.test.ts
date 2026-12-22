import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  ExtensionAPI,
  ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { loadPi } from "../src/pi.js";
import { editRenderers } from "../src/tools/builtin/files.js";
import { grepView } from "../src/tools/builtin/search.js";
import { registerBuiltinRows } from "../src/tools/builtin-rows.js";
import { registerTranscript } from "../src/transcript.js";
import { Steps } from "../src/ui/steps.js";
import { scratchDir } from "./session.js";
import {
  BUILTIN_TOOLS,
  type BuiltinTool,
  builtinHost,
  CORPUS,
  exportedRows,
  htmlRender,
  piExport,
  piRenderers,
  piScreen,
  type RowResult,
  realTool,
  resolveChain,
  toolRowHost,
  WIDTHS_SWEEP,
} from "./ui.js";

type Resolver = Parameters<ExtensionAPI["registerToolRenderer"]>[0];

type Handler = (event: never, ctx: never) => unknown;

/** skyr's registration against a stand-in for the part of `pi` it uses; `emit` fires what it subscribed to. */
async function registeredWithEvents() {
  const resolvers: Resolver[] = [];
  const handlers = new Map<string, Handler[]>();
  const pi = {
    registerToolRenderer: (r: Resolver) => resolvers.push(r),
    registerMarkdownTransformer: () => {},
    on: (event: string, handler: Handler) =>
      handlers.set(event, [...(handlers.get(event) ?? []), handler]),
  } as never;
  const transcript = registerTranscript(pi);
  await transcript.ready;
  await registerBuiltinRows(pi, await loadPi(), transcript.steps);
  const emit = (event: string, payload: unknown, ctx?: unknown) => {
    for (const handler of handlers.get(event) ?? [])
      handler(payload as never, ctx as never);
  };
  return { resolvers, emit };
}

async function registered(): Promise<Resolver[]> {
  return (await registeredWithEvents()).resolvers;
}

let clock = 0;

/** An assistant message holding these tool calls, after some words unless `words` is empty. */
const assistantWith = (ids: string[], words = "looking") => ({
  role: "assistant",
  timestamp: ++clock,
  content: [
    ...(words ? [{ type: "text", text: words }] : []),
    { type: "thinking", thinking: "hmm" },
    ...ids.map((id) => ({ type: "toolCall", id, name: "grep", arguments: {} })),
  ],
});

const userSays = (text: string) => ({
  role: "user",
  timestamp: ++clock,
  content: text,
});
const resultOf = (id: string) => ({
  role: "toolResult",
  toolCallId: id,
  timestamp: ++clock,
  content: [],
});

/** A session context whose branch is these entries. */
const branchOf = (...messages: unknown[]) => ({
  sessionManager: {
    getBranch: () => messages.map((message) => ({ type: "message", message })),
  },
  mode: "tui",
  ui: { setHiddenThinkingLabel() {} },
});

const setUi = (ui: unknown) =>
  writeFileSync(
    join(process.env.PI_CODING_AGENT_DIR as string, "skyr.json"),
    JSON.stringify({ ui }),
  );

const plain = (lines: readonly string[]) => lines.map(stripTerminalSequences);

function tree() {
  const cwd = scratchDir("rows");
  mkdirSync(join(cwd, "src"));
  writeFileSync(
    join(cwd, "src/a.ts"),
    "const a = 1;\nconst needle = 2;\nconst b = 3;\n",
  );
  writeFileSync(join(cwd, "src/b.ts"), "needle here\n");
  return cwd;
}

const SEARCH_CASES: [BuiltinTool, Record<string, unknown>][] = [
  ["grep", { pattern: "needle", path: "src" }],
  ["find", { pattern: "*.ts", path: "src" }],
  ["ls", { path: "src" }],
];

describe("grep, find and ls rows", () => {
  test("render through Pi's real component with realistic args and results: running, finished, failed, collapsed, expanded", async () => {
    const cwd = tree();
    for (const [name, args] of SEARCH_CASES) {
      const host = await builtinHost(name, args, await registered());
      expect(plain(host.lines(80))[1]).toMatch(
        new RegExp(`^ • ${name} {1,7}\\S`),
      );
      host.update(await realTool(name, args, cwd));
      const collapsed = plain(host.lines(80));
      expect(collapsed).toHaveLength(2);
      expect(collapsed[1]).toMatch(new RegExp(`^ ✓ ${name} `));
      host.expand(true);
      const expanded = plain(host.lines(80));
      expect(expanded[1]).toBe(collapsed[1]);
      expect(expanded.slice(2).every((l) => l.startsWith("   │ "))).toBe(true);
      expect(expanded.length).toBeGreaterThan(2);
    }
    const failing = await builtinHost(
      "ls",
      { path: "nope" },
      await registered(),
    );
    failing.update(await realTool("ls", { path: "nope" }, cwd));
    expect(plain(failing.lines(80))[1]).toMatch(
      /^ × ls {7}nope +Path not found/,
    );
  });

  test("a grep row counts matches and files, and a nothing-found result says so", async () => {
    const cwd = tree();
    const grep = async (args: Record<string, unknown>) => {
      const host = await builtinHost("grep", args, await registered());
      host.update(await realTool("grep", args, cwd));
      return plain(host.lines(100))[1] ?? "";
    };
    expect(await grep({ pattern: "needle" })).toMatch(/2 matches · 2 files/);
    expect(await grep({ pattern: "needle", path: "src/a.ts" })).toMatch(
      /1 match · 1 file/,
    );
    expect(await grep({ pattern: "zzz" })).toMatch(/no matches/);
    // Context lines have another shape, so any count would be a guess
    expect(await grep({ pattern: "needle", context: 1 })).not.toMatch(/match/);
    expect(await grep({ pattern: "e", limit: 1, glob: "*.ts" })).toMatch(
      /1 match · 1 file · truncated/,
    );
  });

  test("find and ls count entries, say so when empty, and drop a limit notice from the count", async () => {
    const cwd = tree();
    mkdirSync(join(cwd, "empty"));
    const row = async (
      name: BuiltinTool,
      args: Record<string, unknown>,
    ): Promise<string> => {
      const host = await builtinHost(name, args, await registered());
      host.update(await realTool(name, args, cwd));
      return plain(host.lines(100))[1] ?? "";
    };
    expect(await row("find", { pattern: "*.ts" })).toMatch(/2 files/);
    expect(await row("find", { pattern: "*.zz" })).toMatch(/no files/);
    expect(await row("find", { pattern: "*.ts", limit: 1 })).toMatch(
      /1 file · truncated/,
    );
    expect(await row("ls", { path: "src" })).toMatch(/2 entries/);
    expect(await row("ls", { path: "empty" })).toMatch(/empty/);
    expect(await row("ls", { path: "src", limit: 1 })).toMatch(
      /1 entry · truncated/,
    );
  });

  test("an unknown details shape renders Pi's row: header and body, indented by outputPad, no card; an extra unknown key still draws the record", async () => {
    const host = await builtinHost(
      "grep",
      { pattern: "needle" },
      await registered(),
    );
    host.update({
      content: [{ type: "text", text: "src/a.ts:2: const needle = 2;" }],
      details: { matchLimitReached: "lots" },
    });
    const lines = plain(host.lines(80));
    expect(lines.join("\n")).not.toContain("✓");
    expect(lines.join("\n")).toContain("grep");
    expect(lines.join("\n")).toContain("src/a.ts:2: const needle = 2;");
    // outputPad 1 on every drawn line, and no card colour
    for (const line of lines.filter((l) => l !== ""))
      expect(line.startsWith(" ")).toBe(true);
    expect(host.lines(80).join("")).not.toContain("\u001b[48");
    host.update({
      content: [{ type: "text", text: "src/a.ts:2: const needle = 2;" }],
      details: { somethingNew: 1 },
    });
    expect(plain(host.lines(80))[1]).toMatch(/^ ✓ grep/);
  });

  test("the setting is read before registerBuiltinRows returns: false registers no resolver, true registers one", async () => {
    setUi({ builtinRows: false });
    expect(await registered()).toHaveLength(0);
    setUi({ builtinRows: true });
    expect(await registered()).toHaveLength(1);
    setUi(undefined);
    expect(await registered()).toHaveLength(1);
  });

  test("with the setting false Pi's renderers are what the chain resolves, by identity", async () => {
    setUi({ builtinRows: false });
    const base = await piRenderers("grep");
    expect(resolveChain(await registered(), "grep", () => base)).toBe(base);
    setUi(undefined);
  });

  test("a foreign override is returned by identity and never restyled, a copy of Pi's with one function swapped is not recognised, and undefined from next() is returned", async () => {
    const [resolver] = await registered();
    const pi = await piRenderers("grep");
    const foreign: ToolRenderers = {
      ...pi,
      renderCall: () => ({ invalidate() {}, render: () => ["x"] }),
    };
    expect(resolver?.("grep", () => foreign)).toBe(foreign);
    expect(resolver?.("grep", () => undefined)).toBeUndefined();
    expect(resolver?.("grep", () => pi)).not.toBe(pi);
    const other = await piRenderers("read");
    // a tool with no view, whatever its renderers are, and a name every object has
    expect(resolver?.("subagent", () => other)).toBe(other);
    expect(resolver?.("constructor", () => other)).toBe(other);
    for (const tool of BUILTIN_TOOLS) {
      const own = await piRenderers(tool);
      const swapped = {
        ...own,
        renderResult: () => ({ invalidate() {}, render: () => [] }),
      };
      expect(resolver?.(tool, () => swapped)).toBe(swapped);
      expect(resolver?.(tool, () => own)).not.toBe(own);
    }
  });

  test("the resolver calls next() once", async () => {
    const [resolver] = await registered();
    let calls = 0;
    const pi = await piRenderers("find");
    resolver?.("find", () => {
      calls++;
      return pi;
    });
    expect(calls).toBe(1);
  });

  test("rendering the same row three times, with expand and invalidate between, does not throw, for a record and for a fallback", async () => {
    const cwd = tree();
    for (const details of [undefined, { matchLimitReached: "lots" }]) {
      const host = await builtinHost(
        "grep",
        { pattern: "needle" },
        await registered(),
      );
      const result = await realTool("grep", { pattern: "needle" }, cwd);
      host.update({ ...result, details });
      for (let i = 0; i < 3; i++) {
        host.expand(i % 2 === 0);
        host.invalidate();
        expect(() => host.lines(60)).not.toThrow();
      }
    }
  });

  test("a restyled row never crashes Pi's renderer at 20, 40 and 86 columns in every phase, with hostile pattern, path, glob and output", async () => {
    const resolvers = await registered();
    for (const text of CORPUS) {
      for (const [name, args] of [
        ["grep", { pattern: text, path: text, glob: text }],
        ["find", { pattern: text, path: text }],
        ["ls", { path: text }],
      ] as const) {
        const host = await builtinHost(name, args, resolvers);
        const results: RowResult[] = [
          { content: [{ type: "text", text: `${text}\n${text}` }] },
          {
            content: [{ type: "text", text: `${name}: ${text}\n${text}` }],
            isError: true,
            durationMs: 31_000,
          },
          {
            content: [{ type: "text", text }],
            details: { matchLimitReached: 5 },
          },
        ];
        for (const width of [20, 40, 86]) {
          const screen = (h: ReturnType<typeof host.lines>) =>
            piScreen({ invalidate() {}, render: () => h }, width);
          expect(screen(host.lines(width)).crash).toBeUndefined();
          for (const result of results) {
            host.update(result);
            for (const expand of [false, true]) {
              host.expand(expand);
              const lines = host.lines(width);
              for (const line of lines)
                expect(visibleWidth(line)).toBeLessThanOrEqual(width);
              const drawn = screen(lines);
              expect(drawn.firstFrameCrash).toBeUndefined();
              expect(drawn.crash).toBeUndefined();
            }
          }
        }
      }
    }
  });

  test("the view is total over any width from 0 to 200", async () => {
    const host = await builtinHost(
      "grep",
      { pattern: "needle" },
      await registered(),
    );
    host.update({ content: [{ type: "text", text: "a.ts:1: needle" }] });
    for (const width of WIDTHS_SWEEP)
      for (const line of host.lines(width))
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
  });

  test("an export draws grep and find without a throw, with the running head above the finished record", async () => {
    const cwd = tree();
    const calls = await Promise.all(
      (
        [
          ["grep", { pattern: "needle" }],
          ["find", { pattern: "*.ts" }],
        ] as const
      ).map(async ([name, args]) => ({
        name,
        args: { ...args },
        result: await realTool(name, args, cwd),
      })),
    );
    const html = await piExport(async (pi) => {
      const transcript = registerTranscript(pi);
      await transcript.ready;
      await registerBuiltinRows(pi, await loadPi(), transcript.steps);
    }, calls);
    const rows = exportedRows(html);
    // call-0 is the grep and call-1 the find; the template draws no others here
    expect(Object.keys(rows)).toEqual(["call-0", "call-1"]);
    for (const row of Object.values(rows)) {
      expect(row.callHtml).toContain("•");
      expect(row.resultHtmlExpanded).toContain("✓");
    }
  });
});

describe("grepView", () => {
  const settled = (text: string, details?: unknown) => ({
    content: [{ type: "text", text }],
    details,
    isError: false,
  });
  const facts = (text: string, details?: unknown, args = {}) =>
    grepView({
      args: { pattern: "x", ...args },
      settled: settled(text, details),
      state: {},
      memo: {},
      expanded: false,
    })?.head.facts.map((f) => f.text);

  test("counts matches and files with the notice stripped, absent with context, absent when the text is not Pi's shape", () => {
    const notice =
      "\n\n[100 matches limit reached. Use limit=200 for more, or refine pattern]";
    expect(
      facts(`a.ts:1: x\na.ts:4: x\nb.ts:2: x${notice}`, {
        matchLimitReached: 100,
      }),
    ).toEqual(["3 matches", "2 files", "truncated"]);
    expect(facts("a.ts:1: x", undefined, { context: 2 })).toEqual([]);
    expect(facts("something else entirely")).toEqual([]);
    expect(facts("a.ts:1: x\nstray line")).toEqual([]);
  });

  test("a match line that merely looks like a notice is not stripped when nothing was cut", () => {
    expect(facts("a.ts:1: x\n\n[b]")).toEqual([]);
  });
});

describe("bash rows", () => {
  const text = (value: string): RowResult["content"] => [
    { type: "text", text: value },
  ];
  const row = async (args: Record<string, unknown>) =>
    builtinHost("bash", args, await registered());

  test("collapsed, a running row is one line however much it prints and stays one line when it settles; expanded, it follows the last three lines; no interval starts", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const host = await row({ command: "make", timeout: 30 });
    host.start();
    expect(plain(host.lines(80))[1]).toMatch(/^ • bash {5}make +timeout 30s$/);
    host.update({ content: text("one\ntwo\n\nthree\nfour\nfive\n") }, true);
    expect(plain(host.lines(80)).slice(1)).toEqual([
      expect.stringMatching(/^ • bash {5}make +timeout 30s$/),
    ]);
    host.expand(true);
    expect(plain(host.lines(80)).slice(1)).toEqual([
      expect.stringMatching(/^ • bash {5}make/),
      "   │ three",
      "   │ four",
      "   │ five",
    ]);
    host.expand(false);
    expect(vi.getTimerCount()).toBe(0);
    host.update({
      content: text("six\nseven\neight\nnine\n"),
      durationMs: 1200,
    });
    // Settled, a success folds to its record, its output counted; expanded shows it
    expect(plain(host.lines(80)).slice(1)).toEqual([
      expect.stringMatching(/^ ✓ bash {5}make +4 lines · 1\.2s$/),
    ]);
    host.expand(true);
    expect(plain(host.lines(80)).slice(2)).toEqual([
      "   │ six",
      "   │ seven",
      "   │ eight",
      "   │ nine",
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  test("a success that printed one short line says it on the record", async () => {
    const cwd = tree();
    const host = await row({ command: "grep -c x" });
    host.update(await realTool("bash", { command: "echo 435" }, cwd));
    const lines = plain(host.lines(80));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatch(/^ ✓ bash {5}grep -c x +→ 435/);
  });

  test("one line too wide to say on the record is counted in the singular, by columns, not characters", async () => {
    const cwd = tree();
    for (const printed of ["x".repeat(41), "表".repeat(30)]) {
      const host = await row({ command: "print" });
      host.update(await realTool("bash", { command: `echo ${printed}` }, cwd));
      expect(plain(host.lines(120))[1]).toMatch(/ 1 line$/);
    }
  });

  test("under TERM=dumb the short output on the record is led by an ASCII arrow", async () => {
    vi.stubEnv("TERM", "dumb");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const cwd = tree();
    const host = await row({ command: "grep -c x" });
    host.update(await realTool("bash", { command: "echo 435" }, cwd));
    const line = plain(host.lines(80))[1] ?? "";
    expect(line).toContain("-> 435");
    expect(line).not.toMatch(/[^\x20-\x7e]/);
  });

  test("a quiet success settles to one line, with no tail to keep", async () => {
    const cwd = tree();
    const host = await row({ command: "true" });
    host.update(await realTool("bash", { command: "true" }, cwd));
    expect(plain(host.lines(80))).toHaveLength(2);
    expect(plain(host.lines(80))[1]).toMatch(/^ ✓ bash {5}true/);
  });

  test("the tail is sanitized and never wider than the pane", async () => {
    const host = await row({ command: "make" });
    host.update(
      {
        content: text(
          `${CORPUS.slice(6, 14).join("\n")}\n${"x".repeat(300)}\n漢字`,
        ),
      },
      true,
    );
    for (const width of [20, 40, 86]) {
      const lines = host.lines(width);
      expect(lines.length).toBeLessThanOrEqual(5);
      expect(lines.join("")).not.toContain("\u001b[2J");
      expect(lines.join("")).not.toContain("\u001b]");
      for (const line of lines)
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    }
  });

  test("Pi's partial renderResult never runs, even on the fallback path, so its interval never starts", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const host = await row({ command: "make" });
    host.start();
    host.update({ content: text("so far") }, true);
    host.update({ content: text("so far") }, true);
    expect(vi.getTimerCount()).toBe(0);
    // an unknown shape in the final result: Pi's components draw it
    host.update({
      content: text("out"),
      details: { truncation: "no" },
    });
    expect(plain(host.lines(80)).join("\n")).toContain("out");
    expect(vi.getTimerCount()).toBe(0);
  });

  test("the exit code comes from Pi's own status line, and an output that contains that sentence mid-text is not misread", async () => {
    const cwd = tree();
    const host = await row({ command: "x" });
    host.update(
      await realTool(
        "bash",
        { command: "echo 'Command exited with code 9'; echo more; exit 2" },
        cwd,
      ),
    );
    const lines = plain(host.lines(80));
    expect(lines[1]).toMatch(/^ × bash {5}x +exit 2$/);
    expect(lines[2]).toBe("   │ Command exited with code 9");
    const ok = await row({ command: "x" });
    ok.update(
      await realTool(
        "bash",
        { command: "echo 'Command exited with code 9'" },
        cwd,
      ),
    );
    expect(plain(ok.lines(80))[1]).toMatch(
      /^ ✓ bash .*→ Command exited with code 9/,
    );
  });

  test("a failed row with no line naming the reason shows its last three lines and a count of the rest; expanded shows all", async () => {
    const cwd = tree();
    const host = await row({ command: "seq" });
    host.update(await realTool("bash", { command: "seq 1 8; exit 2" }, cwd));
    expect(plain(host.lines(80)).slice(2)).toEqual([
      "   │ … 5 more lines",
      "   │ 6",
      "   │ 7",
      "   │ 8",
    ]);
    host.expand(true);
    expect(
      plain(host.lines(80))
        .slice(2)
        .map((l) => l.slice(5)),
    ).toEqual(["1", "2", "3", "4", "5", "6", "7", "8"]);
  });

  test("a failed row starts at the line naming what went wrong, not at the boilerplate after it", async () => {
    const host = await row({ command: "npm run lint" });
    host.update({
      content: text(
        [
          'npm error Missing script: "lint"',
          "npm error",
          "npm error Did you mean this?",
          "npm error   npm link # Symlink a package folder",
          "npm error",
          "npm error To see a list of scripts, run:",
          "npm error   npm run",
          "",
          "Command exited with code 1",
        ].join("\n"),
      ),
      isError: true,
    });
    const lines = plain(host.lines(80)).slice(2);
    expect(lines[0]).toBe('   │ npm error Missing script: "lint"');
    expect(lines.at(-1)).toBe("   │ … 4 more lines");
  });

  test("a failed row that starts at its reason counts the lines above it, and still shows three lines of the reason", async () => {
    const host = await row({ command: "make" });
    host.update({
      content: text(
        [
          "building a",
          "building b",
          "error: b.c:3 undefined x",
          "  in b.c",
          "  at line 3",
          "make: *** [b] Error 1",
          "",
          "Command exited with code 2",
        ].join("\n"),
      ),
      isError: true,
    });
    const lines = plain(host.lines(80)).slice(2);
    expect(lines.slice(0, 4)).toEqual([
      "   │ … 2 earlier lines",
      "   │ error: b.c:3 undefined x",
      "   │   in b.c",
      "   │   at line 3",
    ]);
    host.expand(true);
    expect(plain(host.lines(80))[2]).toBe("   │ building a");
  });

  test("a failed rail of 1000 lines hides the same count collapsed and expanded, and keeps the log path in reach", async () => {
    const output = Array.from({ length: 1000 }, (_, i) => `l${i + 1}`).join(
      "\n",
    );
    const host = await row({ command: "seq" });
    host.update({
      content: text(`${output}\n\nCommand exited with code 2`),
      details: { fullOutputPath: "/tmp/full.log" },
      isError: true,
    });
    const collapsed = plain(host.lines(80)).slice(2);
    expect(collapsed).toEqual([
      "   │ … 997 more lines",
      "   │ l998",
      "   │ l999",
      "   │ l1000",
      "   │ log /tmp/full.log",
    ]);
    host.expand(true);
    const expanded = plain(host.lines(80)).slice(2);
    expect(expanded).toHaveLength(400 + 1 + 1);
    expect(expanded.at(-2)).toBe("   │ … 600 more lines");
    expect(expanded.at(-1)).toBe("   │ log /tmp/full.log");
  });

  test("an expanded rail stops at 400 lines and counts the rest", async () => {
    const cwd = tree();
    const host = await row({ command: "seq" });
    host.update(await realTool("bash", { command: "seq 1 900; exit 2" }, cwd));
    host.expand(true);
    const lines = plain(host.lines(80));
    expect(lines).toHaveLength(2 + 400 + 1);
    expect(lines.at(-1)).toBe("   │ … 500 more lines");
  });

  test("aborted, timed out and truncated results draw their own explanation", async () => {
    const cwd = tree();
    const timed = await row({ command: "sleep 5" });
    timed.update(
      await realTool("bash", { command: "sleep 5", timeout: 1 }, cwd),
    );
    expect(plain(timed.lines(80))[1]).toMatch(/× bash.*timed out after 1s/);
    const aborted = await row({ command: "x" });
    aborted.update({
      content: text("partial\n\nCommand aborted"),
      isError: true,
    });
    expect(plain(aborted.lines(80))[1]).toMatch(/^ ■ bash {5}x +aborted$/);
    const big = await row({ command: "seq" });
    big.update(await realTool("bash", { command: "seq 1 5000" }, cwd));
    expect(plain(big.lines(100))[1]).toMatch(/✓ bash.*truncated/);
    big.expand(true);
    const expanded = plain(big.lines(100));
    expect(expanded.some((l) => l.includes("   │ log "))).toBe(true);
    expect(expanded.join("\n")).not.toContain("Showing lines");
  });

  test.each([
    [undefined, "moved to the background"],
    ["typed", "moved: you wrote"],
    ["key", "moved by you"],
    ["unheard of", "moved to the background"],
  ])(
    "a job moved by %s draws as the shells' running record with its id",
    async (movedBy, why) => {
      const host = await row({ command: "pnpm dev" });
      host.update({
        content: text(
          "Still running after 10 s; moved to the background as job 707a40cb",
        ),
        details: {
          job: {
            id: "707a40cb",
            command: "pnpm dev",
            cwd: "/x",
            log: "/x/out.log",
            startedAt: 1,
            status: "running",
          },
          movedBy,
          "tengi:task": { source: "x", id: "707a40cb" },
        },
      });
      expect(plain(host.lines(80))[1]).toMatch(
        new RegExp(`^ • bash & +pnpm dev +${why} +707a40cb$`),
      );
    },
  );

  test("an unknown details shape draws Pi's row, and a hostile command and output never crash Pi's renderer at 20, 40 and 86 columns", async () => {
    const resolvers = await registered();
    for (const value of CORPUS) {
      const host = await builtinHost(
        "bash",
        { command: value, timeout: 3 },
        resolvers,
      );
      const results: RowResult[] = [
        { content: text(`${value}\n${value}`) },
        {
          content: text(`${value}\n\nCommand exited with code 2`),
          isError: true,
        },
        { content: text(value), details: { truncation: 3 } },
        {
          content: text(value),
          details: { truncation: { truncated: true }, fullOutputPath: value },
        },
      ];
      for (const width of [20, 40, 86]) {
        const screen = (lines: readonly string[]) =>
          piScreen({ invalidate() {}, render: () => lines }, width);
        host.update({ content: text(value) }, true);
        expect(screen(host.lines(width)).crash).toBeUndefined();
        for (const result of results) {
          host.update(result);
          for (const expand of [false, true, false]) {
            host.expand(expand);
            host.invalidate();
            const lines = host.lines(width);
            for (const line of lines)
              expect(visibleWidth(line)).toBeLessThanOrEqual(width);
            const drawn = screen(lines);
            expect(drawn.firstFrameCrash).toBeUndefined();
            expect(drawn.crash).toBeUndefined();
          }
        }
      }
    }
  });
});

const ESC = String.fromCharCode(27);
const BACKGROUND = new RegExp(`${ESC}\\[(?:4[0-8]|10[0-7])`);
const COLOUR = new RegExp(`${ESC}\\[(?:3[0-8]|4[0-8]|9\\d|10[0-7])`);

describe("read, write and edit rows", () => {
  const text = (value: string): RowResult["content"] => [
    { type: "text", text: value },
  ];

  test("a read shows its range and line count, a truncated one says so, and a missing file fails with its reason", async () => {
    const cwd = tree();
    const read = async (args: Record<string, unknown>) => {
      const host = await builtinHost("read", args, await registered());
      host.update(await realTool("read", args, cwd));
      return plain(host.lines(100))[1] ?? "";
    };
    expect(await read({ path: "src/a.ts" })).toMatch(
      /^ ✓ read {5}src\/a\.ts +3 lines$/,
    );
    expect(await read({ path: "src/a.ts", offset: 2, limit: 1 })).toMatch(
      /^ ✓ read {5}src\/a\.ts:2-2 +1 line$/,
    );
    expect(await read({ path: "src/a.ts", offset: 2 })).toMatch(
      /src\/a\.ts:2- +/,
    );
    expect(await read({ path: "nope.ts" })).toMatch(
      /^ × read {5}nope\.ts +ENOENT/,
    );
    writeFileSync(join(cwd, "big.txt"), "line\n".repeat(5000));
    expect(await read({ path: "big.txt" })).toMatch(/2000 lines · truncated/);
  });

  test("an image read says image, and a read of binary-looking text draws sanitized lines", async () => {
    const host = await builtinHost(
      "read",
      { path: "a.png" },
      await registered(),
    );
    host.update({
      content: [
        { type: "text", text: "Read image file [image/png]" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ] as never,
    });
    expect(plain(host.lines(80))[1]).toMatch(/^ ✓ read {5}a\.png +image$/);
    const binary = await builtinHost("read", { path: "b" }, await registered());
    binary.update({ content: text("\u0000\u001b[2J\u0007ok\n‮evil\n") });
    binary.expand(true);
    const lines = binary.lines(80);
    expect(lines.join("")).not.toContain("\u001b[2J");
    expect(plain(lines).join("\n")).toContain("ok");
  });

  test("a SKILL.md or AGENTS.md read is a plain record", async () => {
    for (const path of ["skills/x/SKILL.md", "AGENTS.md"]) {
      const host = await builtinHost("read", { path }, await registered());
      host.update({ content: text("# a\nb\n") });
      expect(plain(host.lines(80))[1]).toMatch(
        new RegExp(`^ ✓ read {5}${path.replace(".", "\\.")} +2 lines$`),
      );
    }
  });

  test("a write counts the lines it was given, none while the arguments stream, and its failure has its reason; expanded shows the content", async () => {
    const cwd = tree();
    const args = { path: "src/w.ts", content: "a\nb\nc\n" };
    const host = await builtinHost(
      "write",
      { path: "src/w.ts" },
      await registered(),
    );
    expect(plain(host.lines(80))[1]).toMatch(/^ • write {4}src\/w\.ts$/);
    host.streamArgs(args);
    host.update(await realTool("write", args, cwd));
    expect(plain(host.lines(80))[1]).toMatch(
      /^ ✓ write {4}src\/w\.ts +3 lines$/,
    );
    host.expand(true);
    expect(plain(host.lines(80)).slice(2)).toEqual([
      "   │ a",
      "   │ b",
      "   │ c",
    ]);
    const failed = await builtinHost("write", args, await registered());
    failed.update({
      content: text("write: EACCES: permission denied"),
      isError: true,
    });
    expect(plain(failed.lines(80))[1]).toMatch(
      /^ × write {4}src\/w\.ts +EACCES/,
    );
  });

  test("an expanded write stops at 400 lines and counts the rest", async () => {
    const content = "x\n".repeat(5000);
    const host = await builtinHost(
      "write",
      { path: "w", content },
      await registered(),
    );
    host.update({ content: text("Successfully wrote to w") });
    host.expand(true);
    const lines = plain(host.lines(80));
    expect(lines).toHaveLength(2 + 400 + 1);
    expect(lines.at(-1)).toBe("   │ … 4600 more lines");
  });

  const editArgs = (path: string) => ({
    path,
    edits: [{ oldText: "two", newText: "2" }],
  });
  const fileWith = (body: string) => {
    const path = join(scratchDir("edit"), "a.ts");
    writeFileSync(path, body);
    return path;
  };

  test("a live preview appears under the running head once the arguments are complete, and the settled diff replaces it", async () => {
    const path = fileWith("one\ntwo\nthree\n");
    const host = await builtinHost("edit", editArgs(path), await registered());
    host.streamArgs(editArgs(path));
    expect(plain(host.lines(100))).toHaveLength(2);
    host.argsComplete();
    await vi.waitFor(() =>
      expect(plain(host.lines(100)).length).toBeGreaterThan(2),
    );
    const running = plain(host.lines(100));
    expect(running[1]).toMatch(/^ • edit {5}/);
    expect(running.slice(2).join("\n")).toContain("-2 two");
    expect(running.slice(2).join("\n")).toContain("+2 2");
    host.update(await realTool("edit", editArgs(path), dirname(path)));
    const done = plain(host.lines(100));
    expect(done[1]).toMatch(/^ ✓ edit {5}.*\+1 −1$/);
    expect(done.slice(2).join("\n")).toContain("+2 2");
  });

  test("a new theme re-colours a settled diff, and a repaint under the same theme does not colour it again", async () => {
    vi.stubEnv("TERM", "xterm");
    vi.stubEnv("NO_COLOR", "");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    let theme = "dark";
    const renderDiff = vi.fn((diff: string) => `<${theme}>${diff}`);
    const host = toolRowHost(
      editRenderers(
        await piRenderers("edit"),
        renderDiff,
        new Steps(() => false),
      ),
      { path: "a.ts" },
    );
    host.update({
      content: [{ type: "text", text: "ok" }],
      details: { diff: "-1 a\n+1 b" },
    });
    // Expanded, so every line of the fake colouring shows
    host.expand(true);
    expect(host.lines(80).join("\n")).toContain("<dark>-1 a");
    host.lines(80);
    expect(renderDiff).toHaveBeenCalledTimes(1);
    theme = "light";
    host.invalidate();
    expect(host.lines(80).join("\n")).toContain("<light>-1 a");
  });

  test("a preview error draws nothing under the head", async () => {
    const path = fileWith("one\n");
    const host = await builtinHost("edit", editArgs(path), await registered());
    host.argsComplete();
    // The failing preview emits nothing observable (only invalidate, which the host's no-op ui drops), so 100 ms is the bound.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(plain(host.lines(100))).toHaveLength(2);
  });

  test("the settled row counts +N −M from the diff, collapsed shows six lines and a count, expanded all", async () => {
    const diff = [
      ...Array.from({ length: 4 }, (_, i) => `-${i + 1} old ${i}`),
      ...Array.from({ length: 6 }, (_, i) => `+${i + 1} new ${i}`),
      " 11 same",
      " 12 same",
    ].join("\n");
    const host = await builtinHost(
      "edit",
      { path: "a.ts" },
      await registered(),
    );
    host.update({ content: text("ok"), details: { diff, patch: "" } });
    const collapsed = plain(host.lines(80));
    expect(collapsed[1]).toMatch(/\+6 −4$/);
    // Collapsed, only the changed lines: ten of them, six shown
    expect(collapsed).toHaveLength(2 + 6 + 1);
    expect(collapsed.at(-1)).toBe("   │ … 4 more lines");
    expect(collapsed.join("\n")).not.toContain("same");
    host.expand(true);
    expect(plain(host.lines(80))).toHaveLength(2 + 12);
  });

  test("an edit whose details lack a diff draws Pi's row, and a failed edit its reason", async () => {
    const host = await builtinHost(
      "edit",
      { path: "a.ts" },
      await registered(),
    );
    host.update({
      content: text("Successfully replaced"),
      details: { patch: "x" },
    });
    expect(plain(host.lines(80)).join("\n")).not.toContain("✓");
    const failed = await builtinHost(
      "edit",
      { path: "a.ts" },
      await registered(),
    );
    failed.update({
      content: text("Could not find the text in a.ts"),
      isError: true,
    });
    expect(plain(failed.lines(80))[1]).toMatch(
      /^ × edit {5}a\.ts +Could not find/,
    );
  });

  test("in colour, an added and a removed line each sit on a band as wide as the rail, and a context line on none", async () => {
    const host = await builtinHost(
      "edit",
      { path: "a.ts" },
      await registered(),
    );
    host.update({
      content: text("ok"),
      details: { diff: "-1 a\n+1 b\n 2 c" },
    });
    host.expand(true);
    const lines = host.lines(80);
    const at = (needle: string) =>
      lines.find((line) => stripTerminalSequences(line).includes(needle)) ?? "";
    expect(at("-1 a")).toMatch(BACKGROUND);
    expect(at("+1 b")).toMatch(BACKGROUND);
    expect(at(" 2 c")).not.toMatch(BACKGROUND);
    // The band runs to the rail's end, not just under the text
    expect(visibleWidth(at("+1 b"))).toBe(80 - 1);
  });

  test("collapsed, Pi colours the whole diff, context and all, so it pairs only lines that are side by side; the row then shows the changed lines", async () => {
    vi.stubEnv("TERM", "xterm");
    vi.stubEnv("NO_COLOR", "");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    // Pi's renderDiff pairs a lone removed line with the added line right after it
    const renderDiff = vi.fn((diff: string) => diff);
    const host = toolRowHost(
      editRenderers(
        await piRenderers("edit"),
        renderDiff,
        new Steps(() => false),
      ),
      { path: "a.ts" },
    );
    host.update({
      content: text("ok"),
      details: { diff: "-1 alpha one\n 2 kept\n+3 alpha two" },
    });
    // The bands pad each line to the rail's width
    const collapsed = plain(host.lines(80))
      .slice(2)
      .map((line) => line.trimEnd());
    expect(renderDiff).toHaveBeenCalledWith(
      "-1 alpha one\n 2 kept\n+3 alpha two",
    );
    expect(collapsed).toEqual(["   │ -1 alpha one", "   │ +3 alpha two"]);
  });

  test("NO_COLOR and TERM=dumb emit no escape and no background from an edit row", async () => {
    const diff = "-1 a\n+1 b\n 2 c";
    const draw = async () => {
      const host = await builtinHost(
        "edit",
        { path: "a.ts" },
        await registered(),
      );
      host.update({ content: text("ok"), details: { diff } });
      host.expand(true);
      return host.lines(80).join("\n");
    };
    for (const [name, value] of [
      ["NO_COLOR", "1"],
      ["TERM", "dumb"],
    ] as const) {
      vi.stubEnv(name, value);
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const drawn = await draw();
      expect(drawn).not.toMatch(BACKGROUND);
      if (name === "TERM") expect(drawn).not.toContain("\u001b");
      // NO_COLOR keeps bold and drops colour
      else expect(drawn).not.toMatch(COLOUR);
      vi.unstubAllEnvs();
    }
  });

  test("a hostile path, content and diff never crash Pi's renderer at 20, 40 and 86 columns", async () => {
    const resolvers = await registered();
    for (const value of CORPUS) {
      const cases: [BuiltinTool, Record<string, unknown>, RowResult[]][] = [
        [
          "read",
          { path: value, offset: 3, limit: 9 },
          [
            { content: text(`${value}\n${value}`) },
            { content: text(value), details: { truncation: 1 } },
          ],
        ],
        [
          "write",
          { path: value, content: value },
          [{ content: text("Successfully wrote") }],
        ],
        [
          "edit",
          { path: value, edits: [] },
          [
            {
              content: text("ok"),
              details: { diff: `-1 ${value}\n+1 ${value}\n 2 ${value}` },
            },
            { content: text(`edit: ${value}`), isError: true },
          ],
        ],
      ];
      for (const [name, args, results] of cases) {
        const host = await builtinHost(name, args, resolvers);
        for (const width of [20, 40, 86]) {
          for (const result of [{ content: text("") }, ...results]) {
            host.update(result);
            for (const expand of [false, true]) {
              host.expand(expand);
              host.invalidate();
              const lines = host.lines(width);
              for (const line of lines)
                expect(visibleWidth(line)).toBeLessThanOrEqual(width);
              const drawn = piScreen(
                { invalidate() {}, render: () => lines },
                width,
              );
              expect(drawn.firstFrameCrash).toBeUndefined();
              expect(drawn.crash).toBeUndefined();
            }
          }
        }
      }
    }
  });
});

describe("the fallback and the edges of the new rows", () => {
  const text = (value: string): RowResult["content"] => [
    { type: "text", text: value },
  ];

  test("an unknown details shape draws Pi's own row for every tool, without our record", async () => {
    const odd = { truncation: "no", diff: 3, patch: 1, matchLimitReached: "x" };
    const cases: [BuiltinTool, Record<string, unknown>, RegExp][] = [
      ["read", { path: "a.ts" }, /read/],
      ["write", { path: "a.ts", content: "x" }, /write/],
      ["bash", { command: "make" }, /make/],
      ["grep", { pattern: "needle" }, /grep/],
      ["find", { pattern: "*.ts" }, /find/],
      ["ls", { path: "src" }, /ls/],
    ];
    for (const [name, args, header] of cases) {
      const host = await builtinHost(name, args, await registered());
      host.update({
        content: text("OUTPUT"),
        details: name === "write" ? "odd" : odd,
      });
      // Pi's read and write rows keep their output behind ctrl+o
      host.expand(true);
      const lines = plain(host.lines(80));
      expect(lines.join("\n"), name).not.toMatch(/[✓×]/);
      expect(lines.join("\n"), name).toMatch(header);
      // Pi's write row shows the content it was given, not the result
      expect(lines.join("\n"), name).toContain(
        name === "write" ? "x" : "OUTPUT",
      );
    }
    // Pi's edit keeps its own card, background and all, because it is Pi's content
    const edit = await builtinHost(
      "edit",
      { path: "a.ts" },
      await registered(),
    );
    edit.update({ content: text("done"), details: { patch: "x" } });
    expect(plain(edit.lines(80)).join("\n")).not.toContain("✓");
    expect(edit.lines(80).join("")).toContain(`${ESC}[48`);
  });

  test("a thrown bash failure with cut output drops Pi's notice from the rail and says truncated", async () => {
    const host = await builtinHost(
      "bash",
      { command: "seq" },
      await registered(),
    );
    host.update({
      content: text(
        "4001\n4002\n\n[Showing lines 4001-5000 of 5000. Full output: /tmp/x.log]\n\nCommand aborted",
      ),
      isError: true,
    });
    host.expand(true);
    const lines = plain(host.lines(100));
    expect(lines[1]).toMatch(/aborted · truncated$/);
    expect(lines.join("\n")).not.toContain("Showing lines");
    expect(lines.slice(2)).toEqual(["   │ 4001", "   │ 4002"]);
  });

  test("a file tool's head has no subject until its path has streamed in", async () => {
    for (const name of ["read", "write", "edit"] as const) {
      const host = await builtinHost(name, {}, await registered());
      expect(plain(host.lines(80))[1]).toMatch(new RegExp(`^ • ${name} *$`));
      host.streamArgs({ path: "src/a.ts" });
      expect(plain(host.lines(80))[1]).toMatch(/src\/a\.ts$/);
    }
  });

  test("an edit's diff rail stops at 400 lines and counts the rest", async () => {
    const diff = Array.from(
      { length: 900 },
      (_, i) => `+${i + 1} line ${i}`,
    ).join("\n");
    const host = await builtinHost(
      "edit",
      { path: "a.ts" },
      await registered(),
    );
    host.update({ content: text("ok"), details: { diff } });
    host.expand(true);
    const lines = plain(host.lines(80));
    expect(lines).toHaveLength(2 + 400 + 1);
    expect(lines.at(-1)).toBe("   │ … 500 more lines");
  });
});

describe("rows of one model step", () => {
  /** The rows of `ids`, each settled with a real grep, drawn top to bottom as Pi's chat stacks them. */
  async function stacked(
    resolvers: Resolver[],
    ids: readonly string[],
    cwd: string,
  ) {
    const args = { pattern: "needle", path: "src" };
    const hosts = await Promise.all(
      ids.map((toolCallId) =>
        builtinHost("grep", args, resolvers, { toolCallId }),
      ),
    );
    const result = await realTool("grep", args, cwd);
    for (const host of hosts) host.update(result);
    // Pi paints every row each frame; a row joins its block when it paints, so the second frame shows the blocks
    return (width: number) => {
      hosts.flatMap((h) => h.lines(width));
      return plain(hosts.flatMap((h) => h.lines(width)));
    };
  }

  test("a run in one step draws as one block: one blank row above, a head line saying what it did, the records indented under it", async () => {
    const cwd = tree();
    const { resolvers, emit } = await registeredWithEvents();
    emit("message_update", { message: assistantWith(["s1", "s2", "s3"]) });
    const lines = (await stacked(resolvers, ["s1", "s2", "s3"], cwd))(80);
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe("");
    expect(lines[1]).toBe(" ● Searched 3 patterns");
    for (const line of lines.slice(2)) expect(line).toMatch(/^ {3}✓ grep /);
  });

  test("a lone call in its stretch is a block of one, with its head line", async () => {
    const cwd = tree();
    const { resolvers, emit } = await registeredWithEvents();
    emit("message_end", { message: assistantWith(["l1"]) });
    const lines = (await stacked(resolvers, ["l1"], cwd))(80);
    expect(lines.slice(0, 2)).toEqual(["", " ● Searched 1 pattern"]);
    expect(lines[2]).toMatch(/^ {3}✓ grep /);
  });

  test("rows of different steps keep a blank row between them", async () => {
    const cwd = tree();
    const { resolvers, emit } = await registeredWithEvents();
    emit("message_end", { message: assistantWith(["a1"]) });
    emit("message_end", { message: assistantWith(["b1"]) });
    const lines = (await stacked(resolvers, ["a1", "b1"], cwd))(80);
    expect(lines.filter((line) => line === "")).toHaveLength(2);
  });

  test("a call skyr does not draw splits the run: the rows on either side draw alone", async () => {
    const cwd = tree();
    const { resolvers, emit } = await registeredWithEvents();
    emit("message_update", { message: assistantWith(["f1", "foreign", "f3"]) });
    const lines = (await stacked(resolvers, ["f1", "f3"], cwd))(80);
    expect(lines.filter((line) => line === "")).toHaveLength(2);
  });

  test("a row whose step was never indexed draws alone", async () => {
    const cwd = tree();
    const { resolvers } = await registeredWithEvents();
    const lines = (await stacked(resolvers, ["u1", "u2"], cwd))(80);
    expect(lines.filter((line) => line === "")).toHaveLength(2);
  });

  test("session_start indexes the branch already saved, so a resumed session's step is one block", async () => {
    const cwd = tree();
    const { resolvers, emit } = await registeredWithEvents();
    emit(
      "session_start",
      {},
      branchOf({ role: "user", content: "go" }, assistantWith(["r1", "r2"])),
    );
    const lines = (await stacked(resolvers, ["r1", "r2"], cwd))(80);
    expect(lines.filter((line) => line === "")).toHaveLength(1);
    expect(lines).toHaveLength(4);
  });

  test("a new session forgets the old index: its rows draw alone until they are indexed again", async () => {
    const cwd = tree();
    const { resolvers, emit } = await registeredWithEvents();
    emit("message_end", { message: assistantWith(["o1", "o2"]) });
    emit("session_start", {}, branchOf());
    const lines = (await stacked(resolvers, ["o1", "o2"], cwd))(80);
    expect(lines.filter((line) => line === "")).toHaveLength(2);
  });

  test("messages without words continue the stretch: calls one message each, results between, draw as one block", async () => {
    const cwd = tree();
    const { resolvers, emit } = await registeredWithEvents();
    emit(
      "session_start",
      {},
      branchOf(
        userSays("go"),
        assistantWith(["c1"]),
        resultOf("c1"),
        assistantWith(["c2"], ""),
        resultOf("c2"),
        assistantWith(["c3"], ""),
      ),
    );
    const lines = (await stacked(resolvers, ["c1", "c2", "c3"], cwd))(80);
    expect(lines).toHaveLength(5);
    expect(lines.filter((line) => line === "")).toHaveLength(1);
  });

  test("words between calls, or a user message, start a new stretch", async () => {
    const cwd = tree();
    const { resolvers, emit } = await registeredWithEvents();
    emit(
      "session_start",
      {},
      branchOf(
        assistantWith(["w1"]),
        assistantWith(["w2"], "now the tests"),
        userSays("and then"),
        assistantWith(["w3"], ""),
      ),
    );
    const lines = (await stacked(resolvers, ["w1", "w2", "w3"], cwd))(80);
    expect(lines.filter((line) => line === "")).toHaveLength(3);
  });

  test("a streaming message that gains words after its first update starts its own stretch", async () => {
    const cwd = tree();
    const { resolvers, emit } = await registeredWithEvents();
    emit("message_end", { message: assistantWith(["g1"]) });
    const streaming = assistantWith(["g2"], "");
    emit("message_update", { message: streaming });
    const said = {
      ...streaming,
      content: [{ type: "text", text: "next" }, ...streaming.content],
    };
    emit("message_update", { message: said });
    const lines = (await stacked(resolvers, ["g1", "g2"], cwd))(80);
    expect(lines.filter((line) => line === "")).toHaveLength(2);
  });

  /** Rows of `ids`, each a settled grep, and a frame that paints the given rows in order. */
  async function rowsOf(resolvers: Resolver[], ids: readonly string[]) {
    const cwd = tree();
    const args = { pattern: "needle", path: "src" };
    const result = await realTool("grep", args, cwd);
    const hosts = new Map<string, Awaited<ReturnType<typeof builtinHost>>>();
    for (const toolCallId of ids) {
      const host = await builtinHost("grep", args, resolvers, { toolCallId });
      host.update(result);
      hosts.set(toolCallId, host);
    }
    return (shown: readonly string[] = ids, width = 80) =>
      plain(shown.flatMap((id) => hosts.get(id)?.lines(width) ?? []));
  }

  test("a block stops growing at the terminal's height, so its head line stays on screen; the calls after it start a block of their own", async () => {
    const { resolvers, emit } = await registeredWithEvents();
    emit("message_end", {
      message: assistantWith(["h1", "h2", "h3", "h4", "h5"]),
    });
    const rows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
    Object.defineProperty(process.stdout, "rows", {
      value: 8,
      configurable: true,
    });
    onTestFinished(() => {
      if (rows) Object.defineProperty(process.stdout, "rows", rows);
      else Reflect.deleteProperty(process.stdout, "rows");
    });
    const frame = await rowsOf(resolvers, ["h1", "h2", "h3", "h4", "h5"]);
    frame();
    const lines = frame();
    const heads = lines.filter((line) => line.startsWith(" ● "));
    expect(heads).toHaveLength(2);
    // Half of eight rows: a head and three records, then the rest
    expect(lines.indexOf(heads[1] ?? "")).toBe(1 + 1 + 3 + 1);
  });

  test("a row that joins after its lead painted asks Pi once for the frame in which the lead draws it", async () => {
    const { resolvers, emit } = await registeredWithEvents();
    emit("message_end", { message: assistantWith(["q1", "q2"]) });
    const cwd = tree();
    const args = { pattern: "needle", path: "src" };
    const result = await realTool("grep", args, cwd);
    const asked = { q1: 0, q2: 0 };
    const hosts = await Promise.all(
      (["q1", "q2"] as const).map(async (toolCallId) => {
        const host = await builtinHost("grep", args, resolvers, {
          toolCallId,
          requestRender: () => {
            asked[toolCallId]++;
          },
        });
        host.update(result);
        return host;
      }),
    );
    for (let frame = 0; frame < 4; frame++)
      for (const host of hosts) host.lines(80);
    expect(asked).toEqual({ q1: 0, q2: 1 });
  });

  test("a custom message Pi does not show leaves the block whole", async () => {
    const { resolvers, emit } = await registeredWithEvents();
    emit("message_end", { message: assistantWith(["d1"]) });
    emit("message_end", {
      message: {
        role: "custom",
        display: false,
        content: "x",
        timestamp: ++clock,
      },
    });
    emit("message_end", { message: assistantWith(["d2"], "") });
    const frame = await rowsOf(resolvers, ["d1", "d2"]);
    frame();
    expect(frame().filter((line) => line.startsWith(" ● "))).toHaveLength(1);
  });

  test("a session switch indexes after the rows are drawn, and the next frame still draws the blocks", async () => {
    const { resolvers, emit } = await registeredWithEvents();
    const frame = await rowsOf(resolvers, ["v1", "v2"]);
    frame();
    emit(
      "session_start",
      {},
      branchOf(userSays("go"), assistantWith(["v1", "v2"])),
    );
    frame();
    const lines = frame();
    expect(lines.filter((line) => line.startsWith(" ● "))).toHaveLength(1);
    expect(lines.filter((line) => line === "")).toHaveLength(1);
  });

  test("a lead Pi no longer draws, as after a compaction, leaves the rows after it to draw themselves", async () => {
    const { resolvers, emit } = await registeredWithEvents();
    emit("message_end", { message: assistantWith(["k1", "k2", "k3"]) });
    const frame = await rowsOf(resolvers, ["k1", "k2", "k3"]);
    frame();
    frame();
    frame(["k2", "k3"]);
    const kept = frame(["k2", "k3"]);
    expect(kept.filter((line) => line.startsWith(" ● "))).toHaveLength(1);
    expect(kept.filter((line) => /^ {3}✓ grep /.test(line))).toHaveLength(2);
  });

  test("a row the host draws leaves the block, and its result still shows", async () => {
    const { resolvers, emit } = await registeredWithEvents();
    emit("message_end", { message: assistantWith(["o1", "o2"]) });
    const cwd = tree();
    const args = { pattern: "needle", path: "src" };
    const ours = await builtinHost("grep", args, resolvers, {
      toolCallId: "o1",
    });
    ours.update(await realTool("grep", args, cwd));
    const theirs = await builtinHost("grep", args, resolvers, {
      toolCallId: "o2",
    });
    theirs.update({
      content: [{ type: "text", text: "src/a.ts:2: needle" }],
      details: { matchLimitReached: "lots" },
    });
    const frame = () => plain([...ours.lines(80), ...theirs.lines(80)]);
    frame();
    const lines = frame();
    expect(lines.join("\n")).toContain("src/a.ts:2: needle");
    // The host's row stands apart, after its own blank row
    expect(lines.filter((line) => line === "")).toHaveLength(2);
  });

  test("a read that returned an image stands apart from the block, so Pi's image sits under its own record", async () => {
    const { resolvers, emit } = await registeredWithEvents();
    emit("message_end", { message: assistantWith(["i1", "i2"]) });
    const cwd = tree();
    const args = { pattern: "needle", path: "src" };
    const search = await builtinHost("grep", args, resolvers, {
      toolCallId: "i1",
    });
    search.update(await realTool("grep", args, cwd));
    const image = await builtinHost("read", { path: "a.png" }, resolvers, {
      toolCallId: "i2",
    });
    image.update({
      content: [
        { type: "text", text: "Read image file [image/png]" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ] as never,
    });
    const frame = () => plain([...search.lines(80), ...image.lines(80)]);
    frame();
    const lines = frame();
    // The grep's block counts only the grep, and the read draws alone at the left edge
    expect(lines.filter((line) => line.startsWith(" ● "))).toEqual([
      " ● Searched 1 pattern",
    ]);
    expect(lines.some((line) => /^ ✓ read {5}a\.png +image$/.test(line))).toBe(
      true,
    );
  });

  test("an export through Pi's own exporter draws each call alone, and the live block it shares ids with is unchanged", async () => {
    const { resolvers, emit } = await registeredWithEvents();
    emit("message_end", { message: assistantWith(["call-1", "call-2"]) });
    const frame = await rowsOf(resolvers, ["call-1", "call-2"]);
    frame();
    const before = frame();
    expect(before.filter((line) => line.startsWith(" ● "))).toHaveLength(1);
    const pis = await piRenderers("grep");
    const definition = resolveChain(resolvers, "grep", () => pis);
    if (!definition) throw new Error("no grep renderers");
    const exported = htmlRender(
      definition,
      { pattern: "needle" },
      { content: [{ type: "text", text: "src/a.ts:2: needle" }] },
    );
    expect(exported.call).toBeDefined();
    expect(exported.call).not.toContain("●");
    expect(exported.call).toContain("grep");
    expect(frame()).toEqual(before);
  });

  test("a message shown between calls, saved as a custom message, ends the block", async () => {
    const { resolvers, emit } = await registeredWithEvents();
    emit(
      "session_start",
      {},
      {
        ...branchOf(assistantWith(["m1"])),
        sessionManager: {
          getBranch: () => [
            { type: "message", message: assistantWith(["m1"]) },
            {
              type: "custom_message",
              display: true,
              customType: "x",
              content: "done",
            },
            { type: "message", message: assistantWith(["m2"], "") },
          ],
        },
      },
    );
    const frame = await rowsOf(resolvers, ["m1", "m2"]);
    frame();
    expect(frame().filter((line) => line.startsWith(" ● "))).toHaveLength(2);
  });

  test("with ui.blocks false every row draws alone and nothing else of Pi's is changed", async () => {
    setUi({ blocks: false });
    onTestFinished(() => setUi({}));
    const { resolvers, emit } = await registeredWithEvents();
    emit("message_end", { message: assistantWith(["b1", "b2"]) });
    const frame = await rowsOf(resolvers, ["b1", "b2"]);
    frame();
    const lines = frame();
    expect(lines.some((line) => line.includes("●"))).toBe(false);
    expect(lines.filter((line) => line === "")).toHaveLength(2);
  });

  test("expanding a block that is on screen draws every member expanded in the very next frame", async () => {
    const { resolvers, emit } = await registeredWithEvents();
    emit("message_end", { message: assistantWith(["e1", "e2"]) });
    const cwd = tree();
    const args = { pattern: "needle", path: "src" };
    const result = await realTool("grep", args, cwd);
    const hosts = await Promise.all(
      ["e1", "e2"].map(async (toolCallId) => {
        const host = await builtinHost("grep", args, resolvers, {
          toolCallId,
        });
        host.update(result);
        return host;
      }),
    );
    const frame = () => plain(hosts.flatMap((h) => h.lines(80)));
    frame();
    const collapsed = frame();
    // ctrl+o expands every row at once, and Pi rebuilds each row's component
    for (const host of hosts) host.expand(true);
    const lines = frame();
    const records = lines.flatMap((line, i) =>
      /^ {3}✓ grep /.test(line) ? [i] : [],
    );
    expect(records).toHaveLength(2);
    expect(lines.length).toBeGreaterThan(collapsed.length);
    // The second record has its own rail under it, not only the lead
    expect(lines.length - 1).toBeGreaterThan(records[1] ?? 0);
  });

  test("expanding a run draws each member's rail under its own record, in call order", async () => {
    const cwd = tree();
    const { resolvers, emit } = await registeredWithEvents();
    emit("message_update", { message: assistantWith(["x1", "x2"]) });
    const args = { pattern: "needle", path: "src" };
    const hosts = await Promise.all(
      ["x1", "x2"].map((toolCallId) =>
        builtinHost("grep", args, resolvers, { toolCallId }),
      ),
    );
    const result = await realTool("grep", args, cwd);
    for (const host of hosts) {
      host.update(result);
      host.expand(true);
    }
    hosts.flatMap((h) => h.lines(80));
    const lines = plain(hosts.flatMap((h) => h.lines(80)));
    const heads = lines.flatMap((line, i) =>
      /^ {3}✓ grep /.test(line) ? [i] : [],
    );
    expect(heads).toHaveLength(2);
    expect(lines.filter((line) => line === "")).toHaveLength(1);
    // Each record's rail sits between it and the next record
    expect((heads[1] ?? 0) - (heads[0] ?? 0)).toBeGreaterThan(1);
  });
});
