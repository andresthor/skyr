# Peers

Your interactive Pi sessions can message each other. The model gets two tools: `list_peers`
names the other live sessions, with their folder, whether they are busy, and whether they
accept, hold or refuse peer messages; `send_peer` queues a message for one of them, by name or by
the session id `list_peers` shows: the last 8 characters, since Pi's session ids start with the
time and sessions started together share their start. A session's name is its `/name`, else its
folder and the last four characters of its session id. A session named later still takes messages
sent to that folder name, unless another session has it as its given name.

A message from a peer reaches the model as a message from another agent, never as yours. It
names the sender and says it carries none of your authority. Only sessions running in a terminal
take part: print and JSON runs, a host over RPC such as tengi, and subagents neither list nor
receive anything.

## Claude Code sessions

Claude Code sessions on this machine take part through `skyr-peers`, an MCP server in this package
that Claude Code starts for each session. Install it once, for every session on Claude Code's
default profile (`~/.claude`):

```bash
claude mcp add -s user skyr-peers -- node /path/to/skyr/packages/skyr/bin/claude-peers.mjs
```

It runs this checkout's code, as Pi does, and needs Linux (`/proc`), `XDG_RUNTIME_DIR` and Node 22.15 or later. Its type-stripped sources are kept under `$XDG_RUNTIME_DIR/skyr-peers/js`, gone at logout. Every
Pi session already running needs one `/reload` to take part.

**From Claude Code.** The model gets `pi_list`, which names the live Pi sessions with their
folder, state and policy, and `pi_send`, which queues a message in one, by name or id. The Pi
session's policy, `/peers` and the limits below apply to it as to any peer; the message names
its sender as a Claude Code session. The server keeps its own limits, since it cannot see its
user type: 20 messages per 10 minutes, the same text to the same session refused for 10 minutes,
and a chain of 8 that carries on from the last Pi message for 10 minutes.

**From Pi.** `list_peers` also lists the Claude Code sessions that run the server, marked
`Claude Code`, with their folder and state (idle, busy, or running a shell command), and
`send_peer` reaches one by its name or id. The message goes to the session's own inbox socket, the
way one Claude Code session messages another, so Claude Code decides what happens to it by its own
rules for a sender it cannot verify: a session in auto mode reads it at its next step, or starts
a turn when idle; one that bypasses permissions holds it for its user; `crossSessionInbound` in
its settings changes either. Claude Code cannot answer with its own `SendMessage`, so the message
tells it to reply with `pi_send`.

**Who takes part.** Only an interactive Claude Code session that runs the server, on the default
profile: the server serves nothing to a `claude -p` run, an SDK session, or a session under another
`CLAUDE_CONFIG_DIR`, and a session without it is neither listed nor written to. A Pi started
under another Claude Code profile (`CLAUDE_CONFIG_DIR` set to anything but `~/.claude`, as a
private agent's is) takes no part in peers at all. Each Pi profile tells the server where its
sessions are, in `$XDG_RUNTIME_DIR/skyr-peers/roots/`; the server skips a profile inside a
tree the machine's folder guard protects, such as a private agent's config or work dir.

The line skyr writes to Claude Code's socket is not a documented format. After a Claude Code
update, `pnpm --filter @andresthor/skyr probe:claude` starts a throwaway `claude --model haiku`,
sends it one message and checks its transcript took it as a peer message; it fails, naming the
Claude Code version, when it did not.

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
