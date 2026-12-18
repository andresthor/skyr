# Peers

Your interactive Pi sessions can message each other. The model gets two tools: `list_peers`
names the other live sessions, with their folder, whether they are busy, and whether they
accept, hold or refuse peer messages; `send_peer` queues a message for one of them, by name or by
the session id `list_peers` shows: the last 8 characters, since Pi's session ids start with the
time and sessions started together share their start. A session's name is its `/name`, else its
folder and the last four characters of its session id.

A message from a peer reaches the model as a message from another agent, never as yours. It
names the sender and says it carries none of your authority. Only sessions running in a terminal
take part: print and JSON runs, a host over RPC such as tengi, and subagents neither list nor
receive anything.

## What happens to a message that arrives

By default a session **holds** every peer message. A notice names the sender, the status line
counts what is held, and `/peers` walks through it: **Deliver**, **Drop** or **Keep held**, with
the text in front of you. A message longer than 1,500 characters or 30 lines opens in full first
(**Read it all**), since Deliver sends all of it. A held message nobody reviews is dropped after
24 hours.

| Command | This session |
| --- | --- |
| `/peers` | shows held messages to deliver or drop, else its name and policy |
| `/peers accept` | delivers peer messages without asking |
| `/peers hold` | holds them for you (the default) |
| `/peers refuse` | deletes them on arrival; senders are told it refuses before they write |

The policy is recorded in the session, so it holds after `/reload` and when you resume it, and
moving in `/tree` takes the policy of the point you move to. Switching to hold or refuse also
holds or deletes what was accepted but not yet delivered.

A delivered message starts a turn when the session is idle. During a run it goes in as context
the model reads before its next step, and a run that was about to end goes on for one more step
to read it. It never interrupts a tool call, never starts a turn behind an open dialog or while
compacting, or while a prompt you just typed is on its way, and after you stop a run with Esc
it waits for your next prompt instead of starting the work again; that holds for a message you
deliver from `/peers` meanwhile too.

## Limits

Two agents can answer each other forever. These limits reset when you type a prompt, or send one
to the session from [vaka](https://github.com/andresthor/vaka)'s page, which names each such
message on Pi's event bus (`vaka:user-message`) just before it hands it to Pi; that needs vaka's
extension from andresthor/vaka#106 on, installed in the Pi profile, and a mark lasts 5 s. A message another
extension sends resets nothing unless it names it on that channel too; the limits guard against
agents answering each other, not against the extensions you load:

- a chain of peer messages stops at 8: a model asked to send the ninth is told to stop and
  report to you;
- a session sends at most 20 peer messages;
- a session takes at most 20 without asking; past that it holds the rest.

The same text from the same sender within 10 minutes is refused, typed prompt or not. The sender
refuses its own repeat before it writes, even when the receiver refused the first copy for
another reason. A repeat can still reach the receiver (the sender reloaded meanwhile, or the
receiver took the first one late); it is dropped there, and the receiving session's user is
told. A sender only learns that a message was queued, never whether it was delivered.

A message is at most 20,000 characters; at most 20 messages are held; a sender stops when the
receiver has 50 it has not dealt with.

## Where it lives

`<agent dir>/skyr/peers/` (`~/.pi/agent/skyr/peers` by default), private to your user:
`sessions/` holds one record per live session, `inbox/<session id>/` one file per message, and
`error.log` what failed in the background. Each Pi profile has its own, so sessions under another
`PI_CODING_AGENT_DIR` do not see each other. A message survives `/reload`, a crash and a quit,
and is delivered when its session runs again; message files older than 7 days are deleted.

## What it protects, and what it does not

Holding by default stops what arrives through `send_peer` from reaching your agent's tools
until you have read it. It is not a wall against your own user account: every process running
as you, and so every agent with a shell, can write into an inbox directly, choose the sender's
name and the chain count, or edit a session file. The sender's name is a label, not a proof, and
the hop limit counts only honest senders.
