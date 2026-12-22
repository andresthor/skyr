/** What a handler on one of Pi's file tools needs to know about a call. */
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** False once another extension has replaced the tool: its paths need not be files here. */
export const isPiTool = (pi: ExtensionAPI, name: string): boolean =>
  pi
    .getAllTools()
    .some((tool) => tool.name === name && tool.sourceInfo.source === "builtin");

/** The absolute path a `path` argument names, with the `@` and `~` Pi accepts. */
export function targetOf(raw: unknown, cwd: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  // As Pi reads a path: odd spaces as spaces, and `file://` URLs
  const path = raw
    .replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ")
    .replace(/^@/, "");
  if (path === "") return undefined;
  if (path.startsWith("file://")) {
    try {
      return fileURLToPath(path);
    } catch {
      return undefined; // A URL with a host names no file here
    }
  }
  if (path === "~" || path.startsWith("~/"))
    return join(homedir(), path.slice(1));
  return resolve(cwd, path);
}
