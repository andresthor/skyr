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

## History across sessions

↑ also reaches the prompts sent in this folder's earlier sessions, `pi -p` runs included, after this session's own
prompts: the newest 100, which is as many as Pi's editor keeps. They are read from the 50 most
recently written session files, skipping any over 8 MiB; a session directory you share between folders counts theirs too.

