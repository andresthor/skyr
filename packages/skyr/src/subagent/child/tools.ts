/** The child's own extension: skyr's web tools. The user's load only when `childExtensions` names them. */
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { registerWebFetch } from "../../tools/web-fetch.js";
import { registerWebSearch } from "../../tools/web-search.js";

export const registerChildTools: ExtensionFactory = (pi) => {
  registerWebSearch(pi);
  registerWebFetch(pi);
};
