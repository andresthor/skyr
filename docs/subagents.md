# Subagents

An agent is a markdown file. The frontmatter describes it; the body is added to its system
prompt.

```markdown
---
name: scout                  # optional; defaults to the file name
description: Finds code and explains how something works in this repository.
tools: read, grep, find, ls  # optional; Claude Code names such as Read or Glob also work
model: provider/model-id     # optional; anything `pi --model` accepts; defaults to the parent's
---
You are a scout. …
```

Pi looks for agents in `agents/` under its config dir (`~/.pi/agent/agents/` by default) and, in
a project Pi trusts, in `.claude/agents/` at the repo root (Claude Code's location) and in
`.pi/agents/`. A project agent replaces a user agent of the same name, and a `.pi/agents/` agent
replaces a `.claude/agents/` one.
Edits apply after `/reload`. An agent with a field skyr does not act on, such as Claude Code's
`disallowedTools` or another extension's, still loads; the field is named in a warning. Without
`tools`, an agent gets `read`, `grep`, `find`, `ls`, `bash`, `web_search` and `web_fetch`. Pi
lists the agents to the model.

A call runs one to eight tasks, each in its own subagent and each with its job in `prompt`: they run
in parallel and can't see each other's answers, and a foreground call returns once the last of them
ends, with every answer in task order. A call with a bad task runs none of them, and its error names
every bad task. A task needs no agent file: without `agent` it gets a general-purpose subagent with
Pi's own prompt, the default tools, the parent's model and working directory. On any task, `role`
(added to the system prompt), `tools`, `model` and `cwd` (an existing directory) override what the
agent file or the default gives. A call fails only when no task gave an answer.

A subagent whose tools include `edit` or `write` is a writer, and one writer runs per directory at
a time: a second one for the same directory, from the same call or another, waits until the first
ends. Writers in different directories, such as worktrees you made, run in parallel. A directory
other than the parent's takes its project trust from Pi's own record for it, then from the parent's
verdict. A writer task with no `cwd` runs in its own fresh git worktree (cut from HEAD, under the
session's directory) instead of queueing: its answer states the path and branch, its writes are
uncommitted there (usually untracked), and the note carries the inspect and commit-then-merge
recipes. Nothing deletes a worktree automatically; in a non-git directory a bare writer falls back
in-tree and its answer says so.

With `background: true` on the call, it returns at once and each task's answer arrives later as a
message that starts a new turn, once the parent is idle; answers that end while the parent is busy
arrive together. After you stop the parent with Esc, an answer is shown but starts no turn; the
model reads it with your next prompt. A foreground call moves to the background when you write a
message or press `alt+w` ([details](background-shells.md#freeing)): Esc stops its subagents before
that, not after. Esc does not stop a background subagent; `/subagents` opens the bar on the live
ones and `/subagents stop <id|slot|all>` stops them, one task at a time or all (a slot is the number
the bar shows, and a stop names what it stopped). A `/reload` stops background
subagents; the reloaded session receives one message naming each, so the model knows their answers
will not come. Quitting stops them too: [what a resumed session is told](background-shells.md#resuming). A call's row in the transcript is a record, `✓ agent "label"` with its turns, tokens,
time and id; several tasks get a header with their shared mark (`!` for a mix) and one record each
under it. An HTML export draws each finished skyr row (for the built-in tools, `grep` and `find`
only: Pi's export template draws the others itself) with its running head above it, because Pi
gives the export's call no sign of being finished. A bar above the editor shows what runs: nothing at rest; while subagents or shells
run, one line with a count per kind (`3 agents · 1 queued`, naming any state but running), the latest action and, while Pi itself is idle, the longest
running time (while it works, the working line's time is the one shown); a failed
background subagent or shell leads it, with its reason, until you open the bar. `alt+a` opens and
closes the bar and `alt+s` switches between its AGENTS and SHELLS tabs; `/subagents` and `/shells`
open the bar on their tab (on macOS `alt` needs Option-as-Meta; the commands always work). An open bar lists
each run with its slot number, latest action, turns, tools, time and id, dropping columns as the
pane narrows. It draws as many rows as the pane has room for and scrolls with ↑↓ (a "+N more"
line marks the side where rows are hidden); under 12 terminal rows or 44 columns it stays a pulse,
and `alt+a`, `alt+s`, `/subagents` and `/shells` list in a notice instead. With the bar open and the prompt empty, ↑ and ↓ (Pi's `tui.select.up`
and `tui.select.down`) move a highlight through the rows, and Esc (`app.interrupt`) closes the bar
when the agent is idle and still interrupts when something is. Enter (`tui.input.submit`) on a
highlighted row [looks inside it](#looking-inside); with no highlight or a draft in the box it is
Pi's as usual. Pi's idle check does not see a
running `!` command, so then Esc closes the bar first and a second Esc stops it; with a `!ls`
draft in the box and the bar open, the first Esc closes the bar instead of leaving bash mode. A
rebinding of those ids moves the keys, and a key the editor shares with them is the bar's while it
lists. ↑↓ stay the editor's when the bar has nothing to move, and under another extension's
editor (see [Editor](editor.md)) the bar has no keys of its own. The bar is drawn only in
Pi's terminal UI;
rpc clients and print mode get none, and there `/subagents` and `/shells` list in a notice. A
delivered message shows one record per subagent, with the first lines of its answer under it, or
why it gave none; expand it to read the rest. A background subagent's token usage is in the delivered message, not in the
footer.

The model reads each answer inside a `<subagent-answer>` block, foreground or delivered, whose
attributes carry the run's status, tokens and 8-char `id`; the subagent's own text can't open or
close a block, and harness notes (a spill file, a worktree) follow it. A background start names
the same id. A task with `continue: <id>` starts a second run on a finished subagent's
saved session — same agent, tools, model and directory, a fresh prompt. The ids are valid in
the current session only, and survive a `/reload`, a background subagent it stopped included; other
sessions can't continue from them.

A subagent runs in-process by default, but runs as its own process when (a) the child entry can
load (a jiti-backed TypeScript child, checked by a one shot smoke probe per session) and (b) the
call's model works from the agent dir's own `auth.json` + `models.json` — a model that only
resolves in the parent's runtime (faux, registered providers, `--api-key` keys) stays in-process.
Progress crosses back over a file protocol: a 500 ms heartbeat snapshot plus one final result.
Messages go the other way on the child's stdin, one JSON line each.
A stopped heart's bar row shows `stalled`; nothing kills a stalled child, the user decides
via `/subagents stop`. A child process that is killed reports no token usage. A crashed host's
finished answers are collected and delivered on the next session start; nothing keeps a stale
child crossing sessions. Pi saves a turn's tool results only once its slowest call ends, so a
hard kill before then loses answers that had already ended; their child session files stay on
disk.

`packages/skyr/examples/agents/` has three to copy: `scout`, `reviewer` and `web-researcher`.

### Writing to a running subagent

When the plan changes for work already running, the model writes to it with `tell_subagents`
(`to`: one or more ids, `message`), and you write with `/subagents tell <slot|id> <text>`. A
subagent reads the message before its next model call; one that arrives as it is finishing starts
one more turn, and that turn's answer is the run's; should that turn fail, or give no answer, the one it had
finished comes back, with a note that says so. Neither waits for the reading, which can take as long
as the subagent's current command. Each id gets one of:

- **landed**: the subagent's session took the message.
- **waiting**: a writer still queued behind another; it gets the message when it starts.
- **unconfirmed**: nothing came back within 10 s, as while it is still starting. It may yet read it.
- **finished**: it ended before taking the message. A task with `continue: <id>` can give it more
  work, when its session was saved.

The answer then has one note per message after its block: who wrote it, the text, and whether it was
read before the run ended; a `/reload` or a quit that stops the run drops those notes. A message
reported landed is read unless the run fails or is stopped. An id is matched as `/subagents stop`
matches it; one that names no subagent of this session fails the call and sends nothing. Only
subagents this session started can be reached, and they cannot write to each other.

### Looking inside

Enter on a highlighted row opens a box in the input's place, titled with the row's label and how it
stands, and closed with Esc or Enter; it never interrupts anything. A subagent's box shows its
prompt, then its steps from its session file: each tool call with its mark (running, done, failed,
stopped) and what it acts on, and its texts, a line each. Pi writes that file with the child's first
reply, so until then the box says `starting`; with `--no-session` nothing is saved and it says so.

A background shell's box shows the end of its log ([background shells](background-shells.md)). The
box opens at the end and follows new lines; scroll up (↑↓ and the page keys) and it holds as it was
until you return to the end. It reads at most the last 2 MiB of a session and 64 KiB of a log, and a
row that ends while its box is open stays readable there, its title saying how it ended. Failed rows
the bar still lists open too.

### Extensions in subagents

A subagent loads none of your extensions, so one that checks or blocks tool calls does not see
what a subagent does. To load some in every subagent, name their files in `SKYR_CHILD_EXTENSIONS`:
absolute paths, separated as in `PATH`.

```sh
SKYR_CHILD_EXTENSIONS=/path/to/guard.ts pi
```

Without the variable nothing changes. When a named extension can't be loaded or fails while it
starts, the subagent does not start and the model is told why; when a handler of it fails later,
the run ends as failed, whenever that is, though a failing `tool_call` handler blocks just its
call. Such an extension runs without a UI. It can't add tools an agent's `tools`
may name, but a tool it registers under a known name, such as `read`, replaces that one. Subagents
that run in-process share the extension's module with each other and with the parent, so it must keep
its state inside its factory function: one that clears a module variable in `session_shutdown`
clears it for all of them.
