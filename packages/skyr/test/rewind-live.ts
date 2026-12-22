// A real Pi session over real files, driven through the boxes of /rewind and /changes.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type FauxResponseFactory,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { type Mounted, panelHost } from "./panel-host.js";
import { parentSession, textOf } from "./session.js";

export const edit = (path: string, oldText: string, newText: string) =>
  fauxToolCall("edit", { path, edits: [{ oldText, newText }] });
export const write = (path: string, content: string) =>
  fauxToolCall("write", { path, content });
export const bash = (command: string) => fauxToolCall("bash", { command });

/** `steps` in order: calls make a turn, `undefined` ends the run. */
export function script(
  ...steps: (ReturnType<typeof fauxToolCall>[] | undefined)[]
): FauxResponseFactory {
  let n = 0;
  return () => fauxAssistantMessage(steps[n++] ?? "done");
}

export async function started(
  respond: FauxResponseFactory,
  extensions: ExtensionFactory[] = [],
  git = true,
) {
  let host = panelHost();
  const parent = await parentSession({
    git,
    mode: "tui",
    respond,
    extensions,
    ui: {
      custom: ((...args: Parameters<typeof host.ui.custom>) =>
        host.ui.custom(...args)) as typeof host.ui.custom,
    },
  });
  const { session } = parent;
  const unused = async () => ({ cancelled: true });
  session.extensionRunner.bindCommandContext({
    waitForIdle: async () => {},
    newSession: unused,
    fork: unused,
    switchSession: unused,
    reload: async () => {},
    navigateTree: (id, options) => session.navigateTree(id, options),
  });
  const at = (path: string) => join(parent.cwd, path);
  return {
    ...parent,
    put: (path: string, text: string) => writeFileSync(at(path), text),
    read: (path: string) =>
      existsSync(at(path)) ? readFileSync(at(path), "utf8") : undefined,
    /** Runs `command` and hands its box to `drive`; resolves to the last notice once it closed. */
    async box(
      command: "/rewind" | "/changes",
      drive: (box: Mounted) => Promise<void> | void,
    ) {
      host = panelHost();
      const settled = session.prompt(command);
      await drive(await host.opened);
      await settled;
      return parent.notices.at(-1);
    },
    /** The texts the model is sent for the next prompt. */
    async nextRequest() {
      await session.prompt("next");
      return parent.requests.at(-1)?.messages.map(textOf) ?? [];
    },
  };
}
