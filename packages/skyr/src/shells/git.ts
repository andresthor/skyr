/** Finds the git steps that write history or publish it, which a call should not be freed from. */

const STEPS = new Set(["commit", "push", "pull", "merge", "rebase"]);
/** git's own options that take the next word as their value. */
const VALUED = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);

// A substitution's text is a group of its own, since it runs too
const TOKEN =
  /(?<escaped>\\[\s\S])|'(?<single>[^']*)'|"(?<double>(?:\\[\s\S]|[^"\\])*)"|\$\((?<paren>[^()]*)\)|`(?<tick>[^`]*)`|(?<param>\$\{[^}]*\})|(?<end>[;&|<>\n(){}])|(?<space>[^\S\n]+)|(?<plain>[\s\S])/g;

const SHELL = /^(?:.*\/)?(?:ba|da|k|z)?sh$/;

/**
 * Whether a shell `command` runs `git commit`, `push`, `pull`, `merge` or `rebase`, alone or as one step of
 * a longer line, behind a wrapper (`sudo`, `timeout 60`), in a substitution or a `sh -c` text. It
 * looks for the words rather than parsing the shell, so it can say yes to a line that only prints
 * them; a script or an alias that calls git is not seen.
 */
export const writesGitHistory = (command: string): boolean =>
  // Line by line too: an apostrophe in a comment or a heredoc opens a quote that is none
  [command, ...command.split("\n")].some(runsStep);

function runsStep(command: string): boolean {
  const lines: string[][] = [[]];
  let word: string | undefined;
  const endWord = () => {
    if (word !== undefined) lines.at(-1)?.push(word);
    word = undefined;
  };
  for (const { 0: raw, groups = {} } of command.matchAll(TOKEN)) {
    const { escaped, single, double, paren, tick, end, space } = groups;
    const inner =
      paren ?? tick ?? (/\$\(|`/.test(double ?? "") ? double : undefined);
    if (inner !== undefined && writesGitHistory(inner)) return true;
    if (space !== undefined || escaped === "\\\n") endWord();
    else if (end !== undefined) {
      endWord();
      lines.push([]);
    } else word = (word ?? "") + (escaped?.slice(1) ?? single ?? double ?? raw);
  }
  endWord();
  return lines.some((words) =>
    words.some((name, i) => {
      if (SHELL.test(name)) {
        const flag = words.findIndex((w, at) => at > i && /^-\w*c$/.test(w));
        return flag !== -1 && writesGitHistory(words[flag + 1] ?? "");
      }
      if (name !== "git" && !name.endsWith("/git")) return false;
      let at = i + 1;
      while (words[at]?.startsWith("-"))
        at += VALUED.has(words[at] ?? "") ? 2 : 1;
      return STEPS.has(words[at] ?? "");
    }),
  );
}
