/**
 * skyr serves `bash` in place of Pi's, built from Pi's own definition so a call behaves as
 * Pi's does, plus one thing: a call still running at the limit, or when the user writes, keeps
 * running as a background job, and `bash_stop` ends one.
 *
 * It registers in `session_start`, after every extension has loaded, and only when Pi's own
 * `bash` is the one in effect: Pi lets the first registration of a name win and never lets a
 * tool be taken back out, so the checks come before the first registration.
 */
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  BashToolDetails,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import type { BarHandle } from "../chrome/bar.js";
import { type Front, isMovedBy, type MovedBy } from "../front.js";
import type { PiModule } from "../pi.js";
import type { StartNotice } from "../start-notice.js";
import { publishTasks, type TaskRef } from "../tengi.js";
import { canDraw } from "../ui/caps.js";
import {
  failedRow,
  messageComponent,
  plainRow,
  type Row,
  type ToolView,
  toolRenderers,
} from "../ui/row.js";
import type { Steps } from "../ui/steps.js";
import { sanitize } from "../ui/text.js";
import { Moved, movingOperations } from "./exec.js";
import { writesGitHistory } from "./git.js";
import { identify } from "./job.js";
import { createShellSession, snapshotOf, stopHandedOver } from "./session.js";
import {
  active,
  isShellSnapshot,
  type ShellSnapshot,
  taskItems,
} from "./store.js";
import { barRow, jobLook, listingLines, shellRow } from "./view.js";

const POSIX_SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

/** web_fetch is registered synchronously in every load, so its path names skyr's own load. */
const ANCHOR_TOOL = "web_fetch";

/** The `~` and `file://` forms Pi accepts for `shellPath`, resolved as Pi does. */
function expandShellPath(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  if (path.startsWith("file://")) return fileURLToPath(path);
  return path;
}

function onPath(name: string): boolean {
  return (process.env.PATH ?? "")
    .split(delimiter)
    .some((dir) => dir !== "" && existsSync(join(dir, name)));
}

/** Why skyr must leave `bash` to Pi, or undefined when it can serve it. */
function stepAsideCause(
  pi: ExtensionAPI,
  piParameters: string[],
  shellPath: string | undefined,
  self: string | undefined,
): string | undefined {
  const tools = pi.getAllTools();
  const bash = tools.find((t) => t.name === "bash");
  const own = tools.find((t) => t.name === ANCHOR_TOOL)?.sourceInfo.path;
  if (
    bash &&
    bash.sourceInfo.source !== "builtin" &&
    bash.sourceInfo.path !== own
  )
    return `another extension provides bash (${bash.sourceInfo.path})`;
  const expected = ["command", "timeout"];
  if (
    piParameters.length !== expected.length ||
    !expected.every((name) => piParameters.includes(name))
  )
    return `this Pi's bash takes ${piParameters.join(", ")}, not command and timeout`;
  if (shellPath && !POSIX_SHELLS.has(basename(shellPath)))
    return `shellPath names ${basename(shellPath)}, which is not a POSIX shell`;
  if (!onPath("ps")) return "ps is not on PATH";
  if (self === undefined) return "ps cannot identify this Pi process";
  return undefined;
}

const MESSAGE_TYPE = "skyr.shell";
const TASK_SOURCE = "skyr/shells";
const PREVIEW_LINES = 12;
const DEFAULT_LIMIT_MS = 120_000;
const DEFAULT_GRACE_MS = 5_000;
/** A command this young is likely to end by itself before a message behind it matters. */
const DEFAULT_FREE_AFTER_MS = 3_000;

const BackgroundParam = Type.Optional(
  Type.Boolean({
    description:
      "Run the command as a background job and return at once. Use it for servers, watchers and builds whose result you don't need now. A message tells you when it ends. `timeout`, if set, ends the job after that many seconds.",
  }),
);

const StopParams = Type.Object({
  id: Type.String({ description: "The 8-character job id." }),
});

/** Test seams of `wireShells`; production passes none. */
export interface ShellsDeps {
  /** Milliseconds a call may run in the foreground before it moves. */
  limitMs?: number;
  /** Milliseconds between SIGTERM and SIGKILL when a job is stopped. */
  graceMs?: number;
  /** Milliseconds a call runs before a message the user typed moves it. */
  freeAfterMs?: number;
  identify?: typeof identify;
}

/** The ledger record of a stop: the job asked about, then how it ended. */
function stopRow({
  args,
  settled,
  expanded,
}: ToolView<Static<typeof StopParams>>): Row {
  const head = {
    verb: "stop",
    subject: [typeof args.id === "string" ? sanitize(args.id) : ""],
    subjectKind: "text",
  } as const;
  if (!settled) return { head: { ...head, mark: "running", facts: [] } };
  if (settled.isError) return failedRow(head, settled, "bash_stop");
  if (!isShellSnapshot(settled.details))
    return plainRow(head, settled, "bash_stop");
  return shellRow(settled.details, { verb: "stop", expanded });
}

type Route = "plain" | "stay" | "move" | "start";

/**
 * How a call runs. A nested call (`toolCallId` has a `/`) is Pi's own; `background` starts a job
 * at once; every other call moves at the limit, unless its `timeout` ends it within the limit:
 * then only the user moves it. Once moved, a `timeout` is the job's deadline. Throws for a nested
 * `background` call, which has no result to carry a job.
 * @internal
 */
export function routeOf(
  call: {
    toolCallId: string;
    timeout: number | undefined;
    background?: boolean | undefined;
  },
  limitMs: number,
): Route {
  if (call.toolCallId.includes("/")) {
    if (call.background)
      throw new Error(
        "bash: background is not available inside another tool's call; run the command without background, or call bash directly.",
      );
    return "plain";
  }
  if (call.background) return "start";
  if (call.timeout !== undefined && call.timeout <= limitMs / 1000)
    return "stay";
  return "move";
}

const LATER =
  "You will be told automatically when it ends: do not sleep, poll or re-read the log to wait.";
const CARRY_ON =
  "Keep working on anything that does not depend on it; if nothing does, end your turn.";

/** What the model reads of its call that became a job. */
function movedText({ job, tail, by }: Moved, limitMs: number): string {
  const log = join(job.dir, "out.log");
  const ran = `${Math.round((Date.now() - job.startedAt) / 1000)} s`;
  const as = `as job ${job.id} in ${job.cwd}`;
  const stop = `Stop it with bash_stop {"id":"${job.id}"}.`;
  const text = {
    start: `Started in the background: moved to the background ${as}. Output goes to ${log}; programs may buffer output, so an empty log may only mean nothing was flushed. ${LATER} ${stop}`,
    limit: `Still running after ${limitMs / 1000} s; moved to the background ${as}. Full log: ${log}. ${LATER} ${CARRY_ON} ${stop}`,
    typed: `The user wrote to you while this ran, so after ${ran} it moved to the background, still running, ${as}. Full log: ${log}. Answer the user's message now. ${LATER} ${stop}`,
    key: `The user moved this to the background after ${ran}, still running, ${as}. Full log: ${log}. ${LATER} ${CARRY_ON} ${stop}`,
  }[by];
  return tail.trim() ? `${tail.trimEnd()}\n\n${text}` : text;
}

/**
 * Serves `bash` and `bash_stop` from `session_start`, unless the mode, the host or the
 * settings leave `bash` to Pi. A step-aside warns the user and registers neither tool.
 */
export function registerShells(
  pi: ExtensionAPI,
  piModule: PiModule,
  self: string | undefined,
  bar: BarHandle,
  steps: Steps,
  startNotice: StartNotice,
  front: Front,
): void {
  wireShells(pi, piModule, self, bar, steps, startNotice, front);
}

/**
 * `registerShells` with its test seams.
 * @internal
 */
export function wireShells(
  pi: ExtensionAPI,
  piModule: PiModule,
  self: string | undefined,
  bar: BarHandle,
  steps: Steps,
  startNotice: StartNotice,
  front: Front,
  deps: ShellsDeps = {},
): void {
  const limitMs = deps.limitMs ?? DEFAULT_LIMIT_MS;
  const graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;
  const freeAfterMs = deps.freeAfterMs ?? DEFAULT_FREE_AFTER_MS;
  // Bumped at every session start and shutdown: a call that began in an earlier one never moves.
  let generation = 0;
  let serving = false;

  // Only added to the active set, never removed: Pi drops its pending restored tools when a
  // tool leaves it.
  const activateBashStop = () => {
    const names = pi.getActiveTools();
    if (names.includes("bash") && !names.includes("bash_stop"))
      pi.setActiveTools([...names, "bash_stop"]);
  };

  pi.registerMessageRenderer(MESSAGE_TYPE, (message, options, theme) =>
    messageComponent(
      theme,
      message,
      options,
      PREVIEW_LINES,
      (_text, expanded) => {
        const { details } = message;
        return Array.isArray(details) &&
          details.length > 0 &&
          details.every(isShellSnapshot)
          ? details.map((job) => shellRow(job, { verb: "bash", expanded }))
          : undefined;
      },
    ),
  );

  let session: ReturnType<typeof createShellSession> | undefined;
  let detachBar: (() => void) | undefined;

  pi.registerCommand("shells", {
    description:
      "Open the bar on this session's background jobs; `/shells stop <id|[$]slot|all>` stops them",
    handler: async (args, ctx) => {
      if (!session) {
        ctx.ui.notify("shells: background shells are off", "warning");
        return;
      }
      const [verb, target] = args.trim().split(/\s+/);
      if (verb === "stop") {
        const slot = bar.slotTarget("shells", target ?? "");
        if (slot && !("id" in slot)) {
          ctx.ui.notify(
            `shells: ${slot.reason}; running: ${slot.running || "none"}`,
            "warning",
          );
          return;
        }
        ctx.ui.notify(
          await session.stopByUser(slot?.id ?? target ?? ""),
          "info",
        );
        return;
      }
      // A pane too small to list the tab gets the listing, which names the ids
      if (canDraw(ctx) && bar.open("shells") === undefined) return;
      ctx.ui.notify(
        listingLines(session.jobs(), Date.now()).join("\n"),
        "info",
      );
    },
  });

  pi.on("session_start", async (event, ctx: ExtensionContext) => {
    generation += 1;
    const born = generation;
    const root = join(piModule.getAgentDir(), "skyr", "shells");
    // Jobs a /reload handed to this Pi must not outlive the shells that own them
    const releaseHandedOver = async () => {
      // No session serves the list now, so nothing else would clear what the last one showed
      publishTasks(pi.events, TASK_SOURCE, []);
      if (self !== undefined) await stopHandedOver(root, self, graceMs);
    };
    if (
      ctx.mode === "print" ||
      ctx.mode === "json" ||
      process.platform === "win32"
    )
      return releaseHandedOver();

    const settings = pi.getSettings();
    const shellPath = settings.shellPath
      ? expandShellPath(settings.shellPath)
      : undefined;
    const options = { commandPrefix: settings.shellCommandPrefix, shellPath };
    const base = piModule.createBashToolDefinition(ctx.cwd, options);

    let cause = stepAsideCause(
      pi,
      Object.keys(base.parameters.properties),
      shellPath,
      self,
    );
    if (!cause && self !== undefined) {
      // Where a call's shell writes its pid; without it no call could move.
      const pending = join(root, ".pending");
      try {
        mkdirSync(pending, { recursive: true });
      } catch (error: unknown) {
        cause = `${pending} cannot be created (${error instanceof Error ? error.message : String(error)})`;
      }
    }
    // `self` is undefined only with a cause saying so
    if (cause || self === undefined) {
      ctx.ui.notify(
        `skyr: background shells are off because ${cause ?? "ps cannot identify this Pi process"}; bash is left as it is.`,
        "warning",
      );
      return releaseHandedOver();
    }

    const sessionId = ctx.sessionManager.getSessionId();
    const own = createShellSession({
      root,
      owner: self,
      sessionId,
      reload: event.reason === "reload",
      graceMs,
      pi: piModule,
      send: (text, jobs, { triggerTurn }) => {
        const how = { triggerTurn: triggerTurn && !front.stopped() };
        if (startNotice.add({ text, details: jobs, ...how })) return;
        pi.sendMessage(
          {
            customType: MESSAGE_TYPE,
            content: [{ type: "text", text }],
            display: true,
            details: jobs,
          },
          how,
        );
      },
      isIdle: () => ctx.isIdle(),
    });
    session = own;
    serving = true;
    const publish = () =>
      publishTasks(pi.events, TASK_SOURCE, taskItems(own.jobs()));
    own.subscribe(publish);
    detachBar?.();
    detachBar = bar.attach({
      tab: "shells",
      rows: () => own.jobs().filter(active).map(barRow),
      subscribe: (changed, failed) => {
        const reported = new Set<string>();
        return own.subscribe(() => {
          for (const job of own.jobs())
            if (job.status === "failed" && !reported.has(job.id)) {
              reported.add(job.id);
              failed(barRow(job));
            }
          changed();
        });
      },
      look: (row) => {
        const job = () => own.jobs().find((j) => sanitize(j.id) === row.id);
        const found = job();
        return found && jobLook(found, job);
      },
    });

    pi.registerTool({
      ...base,
      description: `${base.description} A call still running after ${limitMs / 1000} s, or when the user writes to you meanwhile, keeps running as a background job, and you are told when it ends; for anything you expect to run long, set \`background: true\`.`,
      parameters: Type.Object({
        ...base.parameters.properties,
        background: BackgroundParam,
      }),
      // Built per call, from the settings read at session start, so each call is Pi's own code path.
      async execute(id, params, signal, onUpdate, callCtx) {
        const route = routeOf(
          {
            toolCallId: id,
            timeout: params.timeout,
            background: params.background,
          },
          limitMs,
        );
        const operations =
          route !== "plain"
            ? movingOperations({
                ops: piModule.createLocalBashOperations({ shellPath }),
                limitMs: route === "stay" ? undefined : limitMs,
                hold: (move) =>
                  writesGitHistory(params.command)
                    ? () => {}
                    : front.hold(move, freeAfterMs),
                root,
                sessionId,
                command: params.command,
                background: route === "start",
                truncateTail: piModule.truncateTail,
                owner: () => (born === generation ? own.owner() : undefined),
                identify: deps.identify ?? identify,
                onMoved: (job) => own.track(job),
                onExited: (job) => own.exited(job),
              })
            : undefined;
        try {
          return await piModule
            .createBashToolDefinition(callCtx.cwd, { ...options, operations })
            .execute(id, params, signal, onUpdate, callCtx);
        } catch (error: unknown) {
          if (!(error instanceof Moved)) throw error;
          const { job, by } = error;
          // No structuredContent although outputSchema is inherited: codemode's calls come through
          // ctx.executeTool with nested ids, which never move, so it never sees this result.
          // Pi's bash details keys are all optional, so this still reads as a bash result's details.
          const details: BashToolDetails & {
            job: ShellSnapshot;
            movedBy?: MovedBy;
            "tengi:task": TaskRef;
          } = {
            job: snapshotOf(job),
            ...(isMovedBy(by) ? { movedBy: by } : {}),
            "tengi:task": { source: TASK_SOURCE, id: job.id },
          };
          return {
            content: [{ type: "text", text: movedText(error, limitMs) }],
            details,
          };
        }
      },
    });
    pi.registerTool({
      name: "bash_stop",
      label: "bash_stop",
      description:
        "Stop a background job: SIGTERM to its process group, then SIGKILL after 5 s; returns how it ended. Stopping a job that has already ended is not an error. You never need it to wait, because a job reports its own end.",
      parameters: StopParams,
      // Unannotated, Pi's gates treat a tool as destructive and open-world and may ask each time.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      // Active only alongside `bash`, so a tool set without it gains nothing; activated below.
      defaultActive: false,
      async execute(_id, params: Static<typeof StopParams>) {
        const { text, job } = await own.stopJob(params.id);
        return { content: [{ type: "text", text }], details: job };
      },
      ...toolRenderers<Static<typeof StopParams>>(stopRow, undefined, steps),
    });
    activateBashStop();
    if (!(await own.start()).running) startNotice.nothingRuns("shells");
    // A closing session never publishes its stops, so this clears what /new or /resume left listed
    publish();
  });

  // A /compact drops what the model knew of the jobs that still run
  pi.on("session_compact", () => session?.rollCall());

  // /tree restores the active tools from the branch's transcript, which may lack bash_stop.
  pi.on("session_tree", () => {
    if (serving) activateBashStop();
  });

  pi.on("session_shutdown", async (event) => {
    generation += 1;
    serving = false;
    const ending = session;
    session = undefined;
    detachBar?.();
    detachBar = undefined;
    await ending?.stop({ handOver: event.reason === "reload" });
  });
}
