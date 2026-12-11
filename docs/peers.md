# Peers

Your interactive Pi sessions can message each other. The model gets two tools: `list_peers`
names the other live sessions, with their folder, whether they are busy, and whether they
accept, hold or refuse peer messages; `send_peer` queues a message for one of them, by name or by
the start of its session id. A session's name is its `/name`, else its folder and the first four
characters of its session id.

A message from a peer reaches the model as a message from another agent, never as yours. It
names the sender and says it carries none of your authority. Only sessions running in a terminal
take part: print and JSON runs, a host over RPC such as tengi, and subagents neither list nor
receive anything.

## What happens to a message that arrives

By default a session **holds** every peer message. A notice names the sender, the status line
counts what is held, and `/peers` walks through it: **Deliver**, **Drop** or **Keep held**, with
the text in front of you. A held message nobody reviews is dropped after 24 hours.

| Command | This session |
| --- | --- |
| `/peers` | shows held messages to deliver or drop, else its name and policy |
| `/peers accept` | delivers peer messages without asking |
| `/peers hold` | holds them for you (the default) |
| `/peers refuse` | deletes them on arrival; senders are told it refuses before they write |

The policy is recorded in the session, so it holds after `/reload` and when you resume it.

A delivered message starts a turn when the session is idle. During a run it goes in as context
the model reads before its next step, and a run that was about to end goes on for one more step
to read it. It never interrupts a tool call, never starts a turn behind an open dialog or while
compacting, and after you stop a run with Esc it waits for your next prompt instead of starting
the work again; that holds for a message you deliver from `/peers` meanwhile too.

## Limits

Two agents can answer each other forever. Every limit below resets when you type a prompt:

- a chain of peer messages stops at 8: a model asked to send the ninth is told to stop and
  report to you;
- a session sends at most 20 peer messages;
- a session takes at most 20 without asking; past that it holds the rest;
- the same text from the same sender within 10 minutes is refused.

A message is at most 20,000 characters; at most 20 messages are held; a sender stops when the
receiver has 50 it has not dealt with.

## Where it lives

`<agent dir>/skyr/peers/` (`~/.pi/agent/skyr/peers` by default), private to your user:
`sessions/` holds one record per live session, `inbox/<session id>/` one file per message, and
`error.log` what failed in the background. Each Pi profile has its own, so sessions under another
`PI_CODING_AGENT_DIR` do not see each other. A message survives `/reload`, a crash and a quit,
and is delivered when its session runs again; message files older than 7 days are deleted.

Any process running as your user can write into an inbox, so the sender's name is a label, not
a proof. Holding by default is what stands between a message and your agent's tools.
