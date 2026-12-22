/**
 * The child's own extension: skyr's web tools and what it adds to file tool results. The user's
 * extensions load only when `childExtensions` names them.
 */
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { registerNestedAgents } from "../../nested-agents.js";
import { registerEditHint } from "../../tools/edit-hint.js";
import { registerWebFetch } from "../../tools/web-fetch.js";
import { registerWebSearch } from "../../tools/web-search.js";

export const registerChildTools: ExtensionFactory = (pi) => {
  registerWebSearch(pi);
  registerWebFetch(pi);
  registerEditHint(pi);
  registerNestedAgents(pi);
};
