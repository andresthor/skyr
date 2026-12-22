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

## Telling you when it's done

After work of 30 s or more, skyr waits three quiet seconds and rings the terminal bell and sends an OSC 9 notification, once the
agent has settled and no subagent or shell is still running. A new message starts the clock again;
Esc rings nothing, and neither does a background job that ends without the agent
hearing of it again, such as a shell you stop yourself. It rings whether or not you are looking, since Pi does not say. While a shell
such as a dev server stays up, it does not ring. `"notify": false` in `skyr.json` turns it off.

## Fork into a pane

`/fork-pane` opens a Rex pane beside this one, running a fork of the session, once the agent is
idle. It needs `pi` to be running inside Rex; elsewhere it says so, and Pi's `/fork` forks in
place. The new `pi` gets the flags that limit or extend this one (tools, extensions, MCP, skills, themes,
system prompt, approval), extensions' own flags, its session folder, and the variables that keep it
offline or walled off from peers. After `/tree`, send a message before forking. Background jobs stay
with this pane: the fork is not told when they end.

