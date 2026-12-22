/**
 * A parked draft: `alt+p` puts the input's text aside, and it comes back after the next message
 * is sent. One draft, held for the life of the process, so a `/new` or `/reload` keeps it.
 */
import { readFileSync } from "node:fs";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { canDraw } from "../ui/caps.js";

const STASH_KEY = "alt+p";

interface Slot {
  draft?: string;
}

/**
 * Where Pi binds `alt+p` itself (Windows and WSL), registering it only earns a conflict warning at
 * every start. As Pi's `useWindowsKeybindings`, which it does not export.
 */
function piHoldsKey(): boolean {
  if (process.platform !== "linux") return process.platform === "win32";
  const { WSL_DISTRO_NAME, WSL_INTEROP, WSLENV } = process.env;
  if (WSL_DISTRO_NAME || WSL_INTEROP || WSLENV) return true;
  return /microsoft|wsl/i.test(kernelRelease());
}

const kernelRelease = (): string => {
  try {
    return readFileSync("/proc/version", "utf8");
  } catch {
    return "";
  }
};

type Input = Pick<ExtensionContext["ui"], "getEditorText" | "setEditorText">;

// Pi loads extensions afresh for every session; the process's own object outlives that
const holder = globalThis as { [key: symbol]: Slot | undefined };
const SLOT = Symbol.for("skyr.parked-draft");

/** Parks the input's text, swapping with a draft already parked; on an empty input, brings it back. */
function toggle(slot: Slot, ui: Input): void {
  const typed = ui.getEditorText();
  const parked = slot.draft;
  if (typed.trim() === "" && parked === undefined) return;
  slot.draft = typed.trim() === "" ? undefined : typed;
  // Also redraws the rule, so the mark follows
  ui.setEditorText(parked ?? "");
}

export interface Stash {
  parked(): boolean;
}

/** `covered` says whether a dialog or box stands where the input is. */
export function registerStash(
  pi: ExtensionAPI,
  covered: (ui: ExtensionContext["ui"]) => boolean,
): Stash {
  if (piHoldsKey()) return { parked: () => false };
  holder[SLOT] ??= {};
  const slot: Slot = holder[SLOT];
  pi.registerShortcut(STASH_KEY, {
    description:
      "Park the draft until after your next message, or take it back",
    handler: async (ctx) => {
      if (canDraw(ctx)) toggle(slot, ctx.ui);
    },
  });
  pi.on("input", (event, ctx) => {
    if (event.source !== "interactive" || slot.draft === undefined) return;
    // Once Pi is done with the submit, so nothing it does to the input lands on the draft
    setImmediate(() => {
      try {
        // Pi puts the input's old text back when a box in its place closes
        if (slot.draft === undefined || covered(ctx.ui)) return;
        if (ctx.ui.getEditorText() !== "") return;
        ctx.ui.setEditorText(slot.draft);
        slot.draft = undefined;
      } catch {
        // The session was replaced meanwhile; the draft stays parked for the next send
      }
    });
  });
  return { parked: () => slot.draft !== undefined };
}
