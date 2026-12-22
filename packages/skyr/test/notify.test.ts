import { writeFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import type { BarRow, BarSource } from "../src/chrome/bar.js";
import { registerNotify, trackWork } from "../src/notify.js";
import { scratchDir } from "./session.js";

type Handler = (event: unknown, ctx: unknown) => unknown;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** notify on a host that records what reaches the terminal. */
function notifier(mode = "tui") {
  const dir = scratchDir("notify");
  vi.stubEnv("PI_CODING_AGENT_DIR", dir);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const out: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((text) => {
    out.push(String(text));
    return true;
  });
  const handlers = new Map<string, Handler>();
  const rows: BarRow[] = [];
  let changed = () => {};
  const work = trackWork({ attach: () => () => {} } as never);
  work.bar.attach({
    rows: () => rows,
    subscribe: (listener: () => void) => {
      changed = listener;
      return () => {};
    },
  } as unknown as BarSource);
  registerNotify(
    {
      on: (name: string, handler: Handler) => handlers.set(name, handler),
    } as never,
    work,
  );
  let idle = true;
  const ctx = {
    mode,
    hasUI: true,
    cwd: "/work/skyr",
    isIdle: () => idle,
    ui: { notify() {} },
  };
  const emit = async (name: string, event: object = {}) => {
    await handlers.get(name)?.(event, ctx);
  };
  /** Long enough for the bell, and for the config read before it. */
  const quiet = async () => {
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.importActual("../src/config.js");
    await new Promise((done) => setImmediate(done));
  };
  return {
    out,
    rows,
    emit,
    quiet,
    busy(next: boolean) {
      idle = !next;
    },
    /** The last job ends, as the bar hears it. */
    end() {
      rows.length = 0;
      changed();
    },
    /** One agent run of `seconds`, settled and then left alone. */
    async run(seconds: number, aborted = false) {
      await emit("agent_start");
      await vi.advanceTimersByTimeAsync(seconds * 1000);
      await emit("agent_settled", { aborted });
      await quiet();
    },
  };
}

test("a long run rings once when it settles, with the folder in the notification", async () => {
  const n = notifier();
  await n.run(40);
  expect(n.out).toEqual(["\u0007\u001b]9;pi is done in skyr\u0007"]);
  await n.run(5);
  expect(n.out).toHaveLength(1);
});

test("a short run, a run stopped with Esc and a run no one watches a terminal for stay quiet", async () => {
  const n = notifier();
  await n.run(10);
  await n.run(40, true);
  expect(n.out).toEqual([]);
  const rpc = notifier("rpc");
  await rpc.run(40);
  expect(rpc.out).toEqual([]);
});

test("nothing rings while a background job runs, and the wait counts once it is done", async () => {
  const n = notifier();
  n.rows.push({ id: "1" } as BarRow);
  await n.run(20);
  expect(n.out).toEqual([]);
  await vi.advanceTimersByTimeAsync(60_000);
  n.rows.length = 0;
  await n.run(2);
  expect(n.out).toHaveLength(1);
});

test("an answer that starts another turn after the settle rings at that turn's end only", async () => {
  const n = notifier();
  await n.emit("agent_start");
  await vi.advanceTimersByTimeAsync(40_000);
  await n.emit("agent_settled", { aborted: false });
  await n.emit("agent_start");
  await n.quiet();
  expect(n.out).toEqual([]);
  await n.emit("agent_settled", { aborted: false });
  await n.quiet();
  expect(n.out).toHaveLength(1);
});

test("a job the user stops rings nothing, and leaves no clock behind", async () => {
  const n = notifier();
  n.rows.push({ id: "1" } as BarRow);
  await n.run(40);
  n.end();
  await n.quiet();
  expect(n.out).toEqual([]);
  await vi.advanceTimersByTimeAsync(3_600_000);
  await n.run(2);
  expect(n.out).toEqual([]);
});

test("a new message starts the clock again, a steer does not", async () => {
  const n = notifier();
  n.rows.push({ id: "1" } as BarRow);
  await n.run(40);
  n.rows.length = 0;
  await n.emit("input", { source: "interactive" });
  await n.run(2);
  expect(n.out).toEqual([]);
  await n.emit("agent_start");
  await vi.advanceTimersByTimeAsync(40_000);
  await n.emit("input", { source: "interactive", streamingBehavior: "steer" });
  await n.emit("agent_settled", { aborted: false });
  await n.quiet();
  expect(n.out).toHaveLength(1);
});

test("notify false in skyr.json keeps it quiet", async () => {
  const n = notifier();
  writeFileSync(
    `${process.env.PI_CODING_AGENT_DIR}/skyr.json`,
    '{"notify":false}',
  );
  await n.run(40);
  expect(n.out).toEqual([]);
});

test("a job that ends and reports rings once, a compaction in between or not", async () => {
  for (const compacting of [false, true]) {
    const n = notifier();
    n.rows.push({ id: "1" } as BarRow);
    await n.run(40);
    n.busy(compacting);
    n.end();
    // The report turn follows at once, or only when the compaction is over
    if (compacting) await n.quiet();
    if (compacting) await n.quiet();
    n.busy(false);
    await n.run(2);
    expect(n.out).toHaveLength(1);
    vi.restoreAllMocks();
  }
});
