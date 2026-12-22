/** The in-process child runner behind the Runner seam, plus the runner selection for sessions. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  ExtensionFactory,
  ModelRegistry,
} from "@earendil-works/pi-coding-agent";
import { loadPi } from "../pi.js";
import { processRunner } from "./child/proc-runner.js";
import { runChildSession } from "./child/spec-session.js";
import type { ChildSpec, Runner } from "./child/types.js";

export type { ChildEvent, ChildResult, Runner } from "./child/types.js";

/** How the parent's providers name themselves for the copy; both runners agree on this. */
export type Providers = Pick<
  ModelRegistry,
  | "getRegisteredProviderIds"
  | "getRegisteredNativeProvider"
  | "getRegisteredProviderConfig"
>;

/**
 * `providers` are copied into each child's own model runtime, since the parent's is private;
 * `--api-key` keys and virtual models do not carry over. `registerTools` is the child's own
 * extension: Pi's and the user's extensions stay off unless `childExtensions` names them, and so do
 * skills and prompt templates that no named extension adds.
 */
function inProcessRunner(
  providers: Providers,
  registerTools: ExtensionFactory,
): Runner {
  return {
    async run(spec: ChildSpec, signal, onEvent, listen) {
      return runChildSession(spec, {
        providers,
        registerTools,
        signal,
        onEvent,
        ...(listen !== undefined ? { listen } : {}),
      });
    },
  };
}

/**
 * The child is a TypeScript entry whose sibling imports are .js specifiers naming .ts files,
 * exactly as Pi's own extension tree does. Pi loads those through jiti; the child's spawn
 * does the same with jiti resolved from Pi's own dependency graph — Node's own resolution,
 * so both a nested (pnpm) and a hoisted (installed release) layout land on it.
 */
async function childLoaderArgs(): Promise<string[]> {
  try {
    const pi = await loadPi();
    const req = createRequire(join(pi.getPackageDir(), "package.json"));
    const jitiPkg = req.resolve("jiti/package.json");
    const reg = join(dirname(jitiPkg), "lib", "jiti-register.mjs");
    if (existsSync(reg)) return ["--import", pathToFileURL(reg).href];
  } catch {
    // fall through: the probe fails, the in-process runner stays
  }
  return [];
}

/** One `--smoke` child: whether the child entry can load and speak the protocol. */
async function probeProcRunner(): Promise<boolean> {
  const entry = fileURLToPath(new URL("./child/main.ts", import.meta.url));
  const loader = await childLoaderArgs();
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), "skyr-probe-"));
    const child = spawn(process.execPath, [...loader, entry, "--smoke", dir], {
      stdio: "ignore",
    });
    const code = await new Promise<number | null>((resolve) =>
      child.once("exit", (c) => resolve(c ?? -1)),
    );
    if (code !== 0) return false;
    const raw = await readFile(join(dir, "result.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      "v" in parsed &&
      parsed.v === 1 &&
      "status" in parsed &&
      parsed.status === "done"
    );
  } catch {
    return false;
  } finally {
    if (dir !== undefined)
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Would a child, armed with the agent dir's own file config alone, run this model? Three
 * checks, all in the file runtime's own terms: the model resolves there, its provider holds
 * configured auth in the files (not a key injected only into the parent, like --api-key),
 * and the parent does not carry the provider as a registered live-object provider — live
 * objects cannot cross a process boundary, so the child would lose the registration. The
 * preflight fails soft: a call that always worked must never start failing here.
 */
async function canSpawnModelFor(
  providers: Providers,
  model: string,
): Promise<boolean> {
  try {
    const pi = await loadPi();
    const agentDir = pi.getAgentDir();
    const fileRuntime = await pi.ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
    });
    const filed = pi.resolveCliModel({
      cliModel: model,
      modelRuntime: fileRuntime,
    }).model;
    if (!filed) return false;
    if (!fileRuntime.hasConfiguredAuth(filed.provider)) return false;
    if (providers.getRegisteredNativeProvider(filed.provider) !== undefined)
      return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether a child can run as its own process here (POSIX only): one smoke probe, run on the
 * first call and shared by every call after it, concurrent ones included. Take one per session.
 */
export function spawnCheck(): () => Promise<boolean> {
  let verdict: Promise<boolean> | undefined;
  return () =>
    (verdict ??= probeProcRunner().then(
      (ok) => ok && process.platform !== "win32",
    ));
}

/**
 * A call's runner: the subprocess kind when `canSpawn` says the child entry can load and the
 * call's model runs in a child's file-only runtime; else the in-process kind. Records, abort
 * wiring and results flow through the same Runner seam whichever way the call lands.
 */
export function runnerFor(
  providers: Providers,
  registerTools: ExtensionFactory,
  canSpawn: () => Promise<boolean>,
): Runner {
  const inProcess = inProcessRunner(providers, registerTools);
  return {
    async run(spec, signal, onEvent, listen) {
      if (
        (await canSpawn()) &&
        (await canSpawnModelFor(providers, spec.model))
      ) {
        const entry = fileURLToPath(
          new URL("./child/main.ts", import.meta.url),
        );
        return processRunner(entry, { loader: await childLoaderArgs() }).run(
          spec,
          signal,
          onEvent,
          listen,
        );
      }
      return inProcess.run(spec, signal, onEvent, listen);
    },
  };
}
