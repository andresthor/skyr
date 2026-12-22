# Editor

While Pi works, the editor draws a working line above its top rule: a spinner that follows
what the agent does (a star pulse while it thinks, a line while a tool runs, sand while it waits
on subagents, a sparkle while Pi retries or compacts), Pi's working message, the time the run
has taken and the interrupt key. It does not name the running tool: that is its row's job, and a
quick call would flash its name and vanish. A dialog that waits
on you, such as a question, stops that time until you answer: it counts the agent's work, not
yours. Pi's own loader,
shown where skyr's editor is not installed, uses the same star pulse. `NO_COLOR` drops the
shimmer on the text, and `TERM=dumb` gets an ASCII line.

skyr installs this editor in every terminal session; [voice](voice.md), when its credentials
resolve, extends it. If another extension installs its own editor first, skyr leaves it: no
working line, and Pi's own loader shows. A `/reload` keeps a draft's text and refills ↑ history
with the session's prompts (not slash or `!` commands, nor prompts before a compaction), and
drops undo; a large paste comes back written out in full instead of as its `[paste #…]` marker.

## Parking a draft

`alt+p` puts what you have typed aside and clears the input; the editor's top rule says
`draft parked`. It comes back after your next message, into an empty input only and not under a dialog. A skill or
prompt template counts as a message; Pi's and extensions' own slash commands and `!` do not. On an empty input `alt+p` brings it back at once; on new text it swaps
the two. There is one parked draft, kept through `/new` and `/reload` and lost when Pi quits. A
large paste comes back written out in full. On Windows and WSL Pi already binds `alt+p`, so there
is no parking there.

## History across sessions

↑ also reaches the prompts sent in this folder's earlier sessions, `pi -p` runs included and a skill
as the `/skill:` command that was typed, after this session's own
prompts: the newest 100, which is as many as Pi's editor keeps. They are read from the 50 most
recently written session files, skipping any over 8 MiB; a session directory you share between folders counts theirs too.

