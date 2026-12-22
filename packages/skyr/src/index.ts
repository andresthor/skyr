/**
 * skyr: tools for Pi. Plain Pi loads the default export; a host that composes its own
 * extension calls `registerSkyr`.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerAdvisor } from "./advisor/index.js";
import { registerAskUser } from "./ask-user/index.js";
import { registerBtw } from "./btw/index.js";
import { registerChanges } from "./changes/index.js";
import { registerChrome } from "./chrome/index.js";
import { reportSkyrFile } from "./config.js";
import { registerContext } from "./context/index.js";
import { registerForkPane } from "./fork-pane.js";
import { createFront } from "./front.js";
import { registerNestedAgents } from "./nested-agents.js";
import { registerNotify, trackWork } from "./notify.js";
import { registerPeers } from "./peers/index.js";
import { loadPi } from "./pi.js";
import { registerRecap } from "./recap.js";
import { registerRewind } from "./rewind/index.js";
import { registerSaving } from "./rewind/saving.js";
import { registerSessionNames } from "./session-names.js";
import { registerShells } from "./shells/index.js";
import { identify } from "./shells/job.js";
import { createStartNotice } from "./start-notice.js";
import { registerSubagent } from "./subagent/index.js";
import { registerBuiltinRows } from "./tools/builtin-rows.js";
import { registerEditHint } from "./tools/edit-hint.js";
import { registerWebFetch } from "./tools/web-fetch.js";
import { registerWebSearch } from "./tools/web-search.js";
import { registerTranscript } from "./transcript.js";
import { registerVoice } from "./voice/index.js";

/**
 * Registers every skyr tool. The synchronous registrations come first. The promise settles once
 * the shells' `session_start` handler is in place; a session that starts before then keeps Pi's
 * own `bash`, and skyr serves it from the next session start.
 */
export async function registerSkyr(pi: ExtensionAPI): Promise<void> {
  reportSkyrFile(pi);
  const chrome = registerChrome(pi);
  const work = trackWork(chrome.bar);
  registerNotify(pi, work);
  const startNotice = createStartNotice(pi);
  const front = createFront(pi);
  const transcript = registerTranscript(pi);
  const { steps } = transcript;
  registerWebFetch(pi, steps);
  registerWebSearch(pi, steps);
  registerEditHint(pi);
  // A subagent loads context files whatever the parent's flags, so only this session asks
  if (!process.argv.some((a) => a === "--no-context-files" || a === "-nc"))
    registerNestedAgents(pi);
  registerVoice(pi, chrome.editor);
  registerSubagent(pi, work.bar, steps, startNotice, front);
  registerAskUser(pi, steps);
  registerAdvisor(pi, steps);
  registerBtw(pi);
  registerContext(pi);
  registerSessionNames(pi);
  registerRecap(pi);
  registerForkPane(pi, work);
  const piModule = await loadPi();
  await Promise.all([
    transcript.ready,
    registerBuiltinRows(pi, piModule, steps),
  ]);
  // Read in the factory, so the shells' `session_start` registers `bash` before its first await.
  // A ps that does not answer leaves Pi unidentified, so the shells step aside
  const self = (await identify(process.pid).catch(() => undefined))?.token;
  registerShells(pi, piModule, self, work.bar, steps, startNotice, front);
  startNotice.sendAfter();
  registerPeers(pi, self, steps);
  const saving = registerSaving(pi, piModule);
  registerRewind(pi, piModule, saving);
  registerChanges(pi, piModule, saving);
}

export default async function skyr(pi: ExtensionAPI): Promise<void> {
  await registerSkyr(pi);
}
