#!/usr/bin/env node
// skyr-peers, the MCP server that lets Claude Code sessions message Pi sessions. Claude Code
// starts it per session: `claude mcp add -s user skyr-peers -- node <path to this file>`.
import { createHash, randomBytes } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Stripped sources are kept per file version: Node's own type stripping costs about 30 MB in
// every one of these servers, the cache only in the first after a change
const runtime = process.env.XDG_RUNTIME_DIR;
let cache = runtime ? join(runtime, "skyr-peers", "js") : undefined;
try {
  if (cache) mkdirSync(cache, { recursive: true, mode: 0o700 });
} catch {
  // without a cache every server strips the types itself; the server says why it is off, if it is
  cache = undefined;
}

registerHooks({
  resolve(specifier, context, next) {
    // skyr's sources import each other as `./x.js`
    if (
      specifier.startsWith(".") &&
      specifier.endsWith(".js") &&
      context.parentURL?.endsWith(".ts")
    )
      return next(`${specifier.slice(0, -3)}.ts`, context);
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!cache || !url.startsWith("file:") || !url.endsWith(".ts"))
      return next(url, context);
    const path = fileURLToPath(url);
    const { mtimeMs, size } = statSync(path);
    const key = createHash("sha256")
      .update(`${path}\0${mtimeMs}\0${size}`)
      .digest("hex");
    const kept = join(cache, `${key}.js`);
    let source;
    try {
      source = readFileSync(kept, "utf8");
    } catch {
      source = stripTypeScriptTypes(readFileSync(path, "utf8"));
      try {
        const tmp = `${kept}.${randomBytes(6).toString("hex")}.tmp`;
        writeFileSync(tmp, source, { mode: 0o600 });
        renameSync(tmp, kept);
      } catch {
        // a full or read-only runtime dir only costs the next server the stripping again
      }
    }
    return { format: "module", source, shortCircuit: true };
  },
});

const { serve } = await import("../src/peers/mcp.ts");
serve();
