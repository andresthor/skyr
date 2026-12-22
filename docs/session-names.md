# Session names

A session with no name gets one after its first finished task, at most five words. The footer and
`/resume` show it, and `/name` changes it. A name set by you or anything else is never replaced,
also one set while the call runs.

There is one try each time a session is opened. An aborted or failed run does not count; a failed
naming call does, and says nothing. A session that had tasks before Pi started and still has no name
is named after its next finished task.

## What is sent, and what it costs

The session's model gets the first prompt and the last answer, each cut to about 1,000 characters,
with reasoning off, or at its lowest on a model that always reasons. The call is recorded as a
`usage` entry of kind `session_name`, so it counts in the session's spend; below Pi 1.8 it goes
unrecorded. It is made in the terminal UI only: not in print, JSON or RPC mode, or in subagents.
