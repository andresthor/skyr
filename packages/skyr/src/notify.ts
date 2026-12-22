/**
 * Rings when a long piece of work is over: the terminal bell and an OSC 9 notification, once the
 * agent has settled and no subagent or shell is still running. `"notify": false` in `skyr.json`
 * turns it off.
 */
import { basename } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { BarHandle, BarSource } from "./chrome/bar.js";
import { readSkyrSection } from "./config.js";
import { canDraw } from "./ui/caps.js";
import { sanitize } from "./ui/text.js";

/** Shorter work is still being watched. */
const LONG_MS = 30_000;
/**
 * How long nothing may follow before the work is over: an answer that arrives at the end of a turn
 * starts the next one only afterwards, and a shell's end waits for the watcher's next look.
 */
const QUIET_MS = 3_000;

export interface BackgroundWork {
  /** `bar`, remembering what is attached to it. Hand this to whatever runs work. */
  readonly bar: BarHandle;
  running(): boolean;
  /** Calls `changed` when a row appears, changes or goes. */
  onChange(changed: () => void): void;
}

/** The bar already hears of every live subagent and shell, so it is where to ask. */
export function trackWork(bar: BarHandle): BackgroundWork {
  const sources = new Set<BarSource>();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  return {
    bar: {
      ...bar,
      attach(source) {
        sources.add(source);
        const unsubscribe = source.subscribe(changed, () => {});
        const detach = bar.attach(source);
        return () => {
          sources.delete(source);
          unsubscribe();
          detach();
        };
      },
    },
    running: () => [...sources].some((source) => source.rows().length > 0),
    onChange: (listener) => {
      listeners.add(listener);
    },
  };
}

function ring(cwd: string): void {
  const where = sanitize(basename(cwd));
  process.stdout.write(`\u0007\u001b]9;pi is done in ${where}\u0007`);
}

export function registerNotify(pi: ExtensionAPI, work: BackgroundWork): void {
  // When the work the user waits on began; kept while background jobs outlast the agent
  let since: number | undefined;
  // The session to ring in, from its first settle until it goes
  let at: ExtensionContext | undefined;
  let quiet: NodeJS.Timeout | undefined;
  const hush = () => clearTimeout(quiet);

  const finish = async (ctx: ExtensionContext) => {
    if (since === undefined || !ctx.isIdle() || work.running()) return;
    const long = Date.now() - since >= LONG_MS;
    since = undefined;
    if (long && (await readSkyrSection("notify")) !== false) ring(ctx.cwd);
  };
  const expect = () => {
    hush();
    const ctx = at;
    if (since === undefined || !ctx) return;
    quiet = setTimeout(() => {
      // Outside any handler: a session replaced meanwhile throws here, with nothing to say
      finish(ctx).catch(() => {});
    }, QUIET_MS);
    quiet.unref?.();
  };
  // A job can end without another turn, which no event of Pi's tells
  work.onChange(expect);

  pi.on("session_start", async (_event, ctx) => {
    hush();
    since = undefined;
    at = undefined;
    const value = await readSkyrSection("notify");
    if (value !== undefined && typeof value !== "boolean")
      ctx.ui.notify("skyr.json: notify must be true or false", "warning");
  });
  pi.on("session_shutdown", () => {
    hush();
    at = undefined;
  });
  pi.on("input", (event) => {
    // A new message, not a steer into the run: whoever sent it is here now
    if (event.source === "interactive" && !event.streamingBehavior)
      since = undefined;
  });
  pi.on("agent_start", () => {
    hush();
    since ??= Date.now();
  });
  pi.on("agent_settled", (event, ctx) => {
    if (!canDraw(ctx)) return;
    at = ctx;
    // Esc was the user's own, so there is nothing to tell them
    if (event.aborted) since = undefined;
    expect();
  });
}
