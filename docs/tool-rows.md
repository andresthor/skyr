# Built-in tool rows

Pi's seven built-in tools, `read`, `write`, `edit`, `bash`, `grep`, `find` and `ls`, draw records in
the transcript: `✓ grep "pattern" src` with the count of matches and files (or lines, or entries)
and the time. A successful `bash` settles to its record: one short line of output shows on it
(`→ 435`), a longer output is counted (`4 lines`), and `ctrl+o` shows it. A running `bash` row
is its record alone, so a quick call never shows output that vanishes as it settles; `ctrl+o`
shows the last three lines so far. It has no clock: the working line carries the time. A failure
shows its reason; for `bash`, the output from the first line that names what
went wrong (an error, a failure, something missing), under a count of the lines above it, three
lines and a count of the rest, so npm's closing boilerplate does not hide the reason; with no such line, its last three lines. The
path of the full log, when Pi kept one, and `exit 2` stay in reach. `ctrl+o` shows the listing, the
file or the output, up to 400 lines and a count of the rest. An `edit` shows its diff under the
record: once its arguments are complete, the diff Pi computes from the file while the call runs;
after the result, the diff Pi saved, its changed lines only, six of them and a count, all of it with
its context under `ctrl+o`, with `+N −M` on the record. A result skyr does not recognise is drawn as
Pi's own row for it, with whatever colour Pi gives it: text for most tools, and its coloured card
for an edit.

## Blocks

The tool calls between two things you read as words draw as one block: a line at the left edge
that says what they did (`● Ran 3 commands, edited 2 files · 1 failed`), and their records under
it, with no blank rows between them. A block starts at an answer with text, at your message, at a
message skyr or another extension shows, or after an answer that ended in an error, and runs across
the assistant messages without text that follow, so a model that makes one call per message still
gets one block. The `●` is in the block's state: running while a call runs (the line ends in `…`),
done, some failed, or all failed. A call that moved work to the background counts as done: the
work reports back on its own. A block grows only while it fits half the terminal's height; the
calls after that start a block of their own, so its head line, which changes as its calls do,
usually stays on screen while it can change: a head line that changes above the screen makes Pi
redraw the whole screen and clear its scrollback.

Every answer starts with the same `●`, inside a heading or in place of a bullet list's first
marker; an answer that opens with a numbered list, code, a table or a quote is left as it is,
because the anchor would change it. Pi's `Thinking...` line for hidden thinking is not drawn. With
thinking shown (`ctrl+t`), thinking does not end a block, so a message's calls draw above its
thinking. The blocks cover skyr's own tools as well as Pi's; another extension's tool between two
calls, a call whose result skyr does not recognise, or a `read` that returned an image (Pi
draws the image under its own row) ends one block and starts the next. In
fullscreen with the mouse on, a click anywhere in a block expands its first call. An HTML export
draws each call alone. Added and removed diff lines sit on the success and error backgrounds,
collapsed and expanded, in the colour tier only. `{"ui": {"blocks": false}}` in
`<agentDir>/skyr.json` turns blocks, the answer's anchor and the hidden `Thinking...` line off,
from the next `/reload` or restart.

skyr restyles only Pi's own renderers, through Pi's public tool renderer resolver; another
extension's override of a built-in tool is left as it is. `{"ui": {"builtinRows": false}}` in
`<agentDir>/skyr.json` gives Pi's rows back, from the next `/reload` or restart.
