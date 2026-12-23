<h3 align="center">
  skyr
</h3>

<p align="center">
  Extensions for the <a href="https://www.npmjs.com/package/@earendil-works/pi-coding-agent">Pi coding agent</a> — web tools, subagents, voice dictation, background shells and a readier terminal UI.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@earendil-works/pi-coding-agent">
    <img src="https://img.shields.io/badge/Pi-%E2%89%A5%201.5.2-8bd5ca?style=for-the-badge&colorA=363a4f" alt="Pi ≥ 1.5.2"/>
  </a>
  &nbsp;
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/license-MIT-f5a97f?style=for-the-badge&colorA=363a4f" alt="License: MIT"/>
  </a>
</p>

<p align="center">
  <!-- hero screenshot: theme-aware <picture> block goes here -->
  <picture></picture>
</p>

*Skýr* — Icelandic for clear, sharp. Without the accent, the yoghurt: made by stirring a
spoonful of the last batch into the next.

A Pi package: tools and a terminal UI that every session of the Pi coding agent loads. Pi runs
the TypeScript source directly, so there is nothing to build.

## Features

- **Web tools** — `web_fetch` returns one URL as markdown and refuses private and local addresses; `web_search` tries Tavily, then Exa, then Parallel, each taking over when the one before fails, with no key needed.
- **Subagents from markdown** — an agent is a markdown file; up to eight tasks run in parallel or in the background, and a writer without a directory gets its own fresh git worktree.
- **Nothing is lost to a timeout** — a `bash` call still running at 120 s becomes a background job, `bash_stop` and `/shells` manage it, and the model is told when it ends.
- **Writing frees the session** — send a message, or press `alt+w`, while a command or subagents run: they move to the background and you get your answer now.
- **Fewer rereads** — a failed `edit` comes back with the closest lines, and a folder's own `AGENTS.md` arrives with the first `read` under it. [More](docs/tools.md#pis-file-tools).
- **Peer messaging** — your interactive sessions message each other with `list_peers` and `send_peer`; messages are held for you by default, and `/peers` delivers or drops them.
- **`ask_user`** — questions with options in place of the input editor, up to four at once, with a Review tab and a receipt that survives a resume.
- **`/btw`** — ask a side question, also while the agent works; the answer opens in a box and never enters the conversation.
- **`/rewind`** — go back to an earlier prompt with the files as they were then, shell changes included; a file you edited since stays as it is and is named.
- **`/changes`** — every file changed this session, by the agent's tools, by a shell command or by you, each with its diff.
- **Sessions you can find again** — a session names itself after its first task, and one left for over an hour opens with two lines: what was done and what comes next.
- **`/context`** — what fills the context window, part by part, down to each context file and tool.
- **Dictation** — `ctrl+space` dictates into the input editor: interims follow the cursor as ghost text, commits land at the cursor, and text is never auto-sent.
- **Advisor** — a stronger model reviews the session before the agent commits to an approach or declares a task done, once `skyr.json` names one.
- **A three-line footer** — context meter, turns and cost, cache hit rate, and per-provider spend for the day and the month.
- **Restyled built-in rows** — diffs on `edit` records, output tails on `bash` records, `ctrl+o` expands.

&nbsp;

## Quick start

```sh
git clone https://github.com/andresthor/skyr.git
pi install ./skyr/packages/skyr      # every `pi` from then on loads it
```

Needs Pi 1.5.2 or later. To try it without installing:

```sh
pi -e ./skyr/packages/skyr          # for one run
```

Edits to the source apply on the next start.

&nbsp;

## What's inside

Tools the model gets:

| Tool | What it does | Details |
| --- | --- | --- |
| `web_search` | searches the web, cascading providers, no key needed | [docs/tools.md](docs/tools.md) |
| `web_fetch` | fetches one URL as markdown; refuses private and local addresses | [docs/tools.md](docs/tools.md) |
| `subagent`, `tell_subagents` | hands tasks to agents defined in markdown files; tasks run in parallel or in the background, and can be written to while they run | [docs/subagents.md](docs/subagents.md) |
| `bash`, `bash_stop` | Pi's own `bash` plus background jobs that outlive their timeout | [docs/background-shells.md](docs/background-shells.md) |
| `ask_user` | asks you a question in place of the input editor and waits | [docs/ask-user.md](docs/ask-user.md) |
| `advisor` | asks a stronger model for a second opinion, once configured | [docs/advisor.md](docs/advisor.md) |
| `list_peers`, `send_peer` | lists your other live sessions and messages one; `/peers` reviews what arrives | [docs/peers.md](docs/peers.md) |

What changes on your screen:

| Piece | What it does | Details |
| --- | --- | --- |
| Done bell | a bell and a desktop notification after 30 s or more of work, once nothing runs in the background | [docs/tools.md](docs/tools.md#telling-you-when-its-done) |
| Editor | a working line with a spinner, the run's time and the interrupt key; `alt+p` parks a draft; ↑ reaches earlier sessions' prompts | [docs/editor.md](docs/editor.md) |
| `/fork-pane` | forks the session into a Rex pane beside this one | [docs/tools.md](docs/tools.md#fork-into-a-pane) |
| Voice | `ctrl+space` or `/voice` dictates into the input editor | [docs/voice.md](docs/voice.md) |
| Side questions | `/btw <question>` answers in a box in place of the input editor; `f` follows up, `c` copies | [docs/btw.md](docs/btw.md) |
| Rewind | `/rewind` takes the files, the chat or both back to an earlier prompt, and lists every file first | [docs/rewind.md](docs/rewind.md) |
| Changes | `/changes` lists the files changed this session under who changed them; Enter shows the diff | [docs/changes.md](docs/changes.md) |
| Session names | a short name after the first finished task, never over one you gave | [docs/session-names.md](docs/session-names.md) |
| Recap | two lines when you open a session left for over an hour | [docs/recap.md](docs/recap.md) |
| Context | `/context` shows the total and an estimate for each part | [docs/context.md](docs/context.md) |
| Bar | one line above the editor with every live subagent and shell; `/subagents` and `/shells` open it, Enter on a row shows its steps or log | [docs/subagents.md](docs/subagents.md) |
| Footer | context meter, turns and cost, token totals, per-provider spend | [docs/footer.md](docs/footer.md) |
| Built-in tool rows | restyled records for Pi's seven built-in tools | [docs/tool-rows.md](docs/tool-rows.md) |

Hosts building their own Pi distribution can embed skyr with `await registerSkyr(pi)` — see
[docs/embedding.md](docs/embedding.md).

&nbsp;

## Configuration

Everything lives in `<agentDir>/skyr.json` — `<agentDir>` is the agent dir Pi runs,
`~/.pi/agent` by default. Most keys apply from the next session:

```json
{
  "advisor": { "model": "corti/corti-s1-beta" },
  "voice": { "language": "en-US", "keyterms": ["TypeScript"] },
  "ui": { "footer": true, "builtinRows": true, "blocks": true }
}
```

- [`advisor`](docs/advisor.md) — off until a model is named; every call sends the whole branch to that model's provider.
- [`voice`](docs/voice.md) — language, keyterms, replacements and Corti formatting rules; `CORTI_*` credentials come from the environment.
- `notify` — `false` stops the bell and notification after [long work](docs/tools.md#telling-you-when-its-done).
- [`ui`](docs/footer.md) — give Pi's footer, rows and transcript back with `false` values. See also [built-in rows and blocks](docs/tool-rows.md).

&nbsp;

## Developing

<details>
<summary>Commands and scratch configs</summary>

```sh
pnpm install
pnpm test        # vitest across packages
pnpm typecheck
pnpm lint        # biome, knip, bin/craft-check.mjs
pnpm format      # biome: apply its fixes
```

To try changes without touching your own `~/.pi`, run Pi against a separate config dir —
`bin/experimental`, `lib/pi-profile.sh` and `pi -ne` are covered in
[docs/developing.md](docs/developing.md).

</details>

&nbsp;

## License

MIT — see [LICENSE](LICENSE).
