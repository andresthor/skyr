# Tools

`web_search` — searches through Tavily, then Exa, then Parallel, each taking over when the one
before fails; no key needed. `TAVILY_API_KEY`, `EXA_API_KEY` or `PARALLEL_API_KEY` moves that
service off its rate-limited free tier. Queries go to those services and may carry
conversation content.

`web_fetch` — fetches one URL as markdown; refuses private and local addresses.

## Pi's file tools

skyr adds to what `edit` and `read` return. It works in subagents too, and there is nothing to
configure.

- **A missed `edit`** keeps Pi's error and adds the closest lines with their numbers, or says the
  replacement is already in the file. It stays quiet when nothing is close, and on files over
  512 KiB.
- **A wrong path**, on `edit` or `read`, gets up to three similar names from the same folder.
- **A folder's own instructions:** the first `read` under a folder below the working one sends
  that folder's `AGENTS.md`, or `CLAUDE.md`, before the model's next turn. Once per branch of the
  session, in trusted projects only, never from `node_modules`. `--no-context-files` turns it off in the main
  session; subagents load context files either way, as Pi's own do.
