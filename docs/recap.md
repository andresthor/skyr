# Recap

Opening a session whose last message is over an hour old, with `pi -c`, `--session` or `/resume`,
adds two lines to the transcript: what was done, and what comes next. They are drawn for you and
never sent to the model.

The session starts without waiting for them. A prompt sent before they arrive drops them, as does a
move in the session tree. A recap already shown for where the session ends is not made again.
`/reload` and `/fork` make none, and neither does a session that opens on another provider than it
was last on, which has not seen the conversation. Looking at an old session this way does not make
it the one `pi -c` opens next. A call that gives no usable lines shows nothing and is made again the
next time the session is opened.

## What is sent, and what it costs

The session's model gets the last eight messages with text, and the last prompt if none of those is
yours, each cut to about 1,000 characters, with reasoning off, or at its lowest on a model that
always reasons. The call is recorded as a `usage` entry of kind `recap`, so it counts in the
session's spend; below Pi 1.8 it goes unrecorded. It is made in the terminal UI only: not in print,
JSON or RPC mode, or in subagents.
