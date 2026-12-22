# What fills the context (`/context`)

`/context` opens a box in place of the input editor: how much of the model's context window is in
use, and what it is made of. It also works while the agent runs. It shows the session as it was
when you asked, calls no model and needs the terminal UI.

## The total and the parts

The total is Pi's own, as its footer shows it: the last reply's reported usage, plus Pi's estimate
of what came after. It is unknown before the first request and right after a compaction, and the
box then shows the estimates alone. The top line also has the free space, the window less the total.

The parts are estimates, marked `~`, at four characters a token and 1,200 tokens an image:

| Part | Holds |
| --- | --- |
| system prompt | the prompt without the context files and skills; it includes the one-line tool list |
| tools | the tool declarations |
| context files | one row for each file |
| skills | the list of skills the model can load |
| your messages | what you typed, and `!` commands and their output |
| extension messages | what extensions added: peer messages, finished subagent runs |
| answers | the model's text, thinking and tool calls |
| tool results | one row for each tool, largest first |
| images, compaction summary, branch summary | when the session holds any |
| other | the total less the parts above |

The parts and `other` add up to the total, and each share is of the tokens in use, not of the
window. When the estimates come to more than the total, there is
no `other`, and the box says by how much they are over.

## Where the estimates can be off

They are read from the session, not from the request as it leaves. So they miss what an extension
changes on the way out, a system prompt an extension forces for one run, images held back by
`images.blockImages`, and tool declarations that requests leave out (`codemode`, or peer messaging
while it is off).

## Keys

Up, Down, Page Up and Page Down scroll when the box is full; Esc closes it.
