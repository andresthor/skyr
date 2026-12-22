# Side questions (`/btw`)

`/btw what does take() return?` asks the session's model a question on the side, also while the
agent works. A box opens in place of the input editor and the answer streams into it. Neither the
question nor the answer enters the conversation, and the agent's run goes on. `/btw` with no text
opens the box with its input line ready.

## Keys

| Key | Does |
| --- | --- |
| `f` | opens an input line for a follow-up, once no answer is running; Enter asks |
| `c` | copies the latest answer |
| Up, Down, Page Up, Page Down | scroll, when the box is full; it takes at most half the terminal's rows |
| Esc | leaves the input line; else closes the box and stops a call in flight |

The box's questions and answers are gone once it closes. It needs the terminal UI and a selected
model.

## What is sent, and to whom

The question goes to the session's model and provider, with the conversation as the chat would
send it, then the box's earlier questions and answers. The model is told to answer from what it
has and that it cannot use tools; a reply that only calls a tool is reported, not run. A call still
running is sent with its output so far. With `images.blockImages` set, no image is sent. What other extensions
change in the chat's requests as they are sent is not applied.

## Cost and cache

The request starts with the chat's own messages, at the chat's model and thinking level, so a
provider's prompt cache can serve most of it. The cache can still miss: when a tool hides its
declaration from requests (`codemode`, or peer messaging while it is off), after a change an
extension makes to requests, or with custom thinking budgets. Each call is recorded in the session
as a `usage` entry of kind `btw`, so it counts in the session's spend; below Pi 1.8 it goes
unrecorded.
