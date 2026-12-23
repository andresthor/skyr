# Going back (`/rewind`)

`/rewind` lists your prompts, newest first, with how much the agent changed for each. Pick one, and
the box shows every file that would go back and every file that stays. Nothing changes until you
press Enter there.

| Choice | Does |
| --- | --- |
| files and chat | the files are as that prompt found them, and the prompt is back in the editor |
| files only | the conversation stays |
| chat only | the files stay |

Where what the model remembers no longer matches the files, it gets a note that names them.

## Undoing a rewind

Before a rewind changes any file, it saves all of them as they are and notes that in the session. If
that fails, it changes nothing. So whatever a rewind took can come back, also when Pi died in the
middle of it, for as long as the saved copies are kept:

- **The first row of the list** undoes the last rewind. Undoing twice does it again.
- **Rows below your prompts** bring back what earlier rewinds took, as long as it is nowhere else on
  disk.
- **A file of yours is never overwritten.** Where something else has the name by now, the taken file
  comes back beside it, for example as `shop.rewound.js`.

Undoing a rewind has to save the files too. While that fails, for example because a huge new file
makes it too slow, the box says so above the list and why, and the saved copies stay.

Where the agent had turned a file into a folder of the same name, or the other way round, an undo
brings the files back under such new names as well. A file whose name is nearly 255 bytes long can
only come back once its old name is free.

The chat is not part of it, and the rows show only in the session the rewind was made in, or when
you resume that.

One line after each rewind says what went back, what was kept and why, and how to undo it.

## What goes back

A file goes back only if every change to it since the agent first touched it was the agent's, by
`edit`, `write` or `bash`. Everything else stays as it is and is listed with the reason:

- **You edited it after the agent did.** The whole file stays, the agent's part included.
- **It came from git:** a command that moved HEAD or the stash, such as `git pull` or
  `git stash pop`, or that took it out of a stash. That includes a file one `bash` call both wrote
  and committed.
- **It may have come from a repo inside this one:** a command that moved that repo's HEAD or stash left
  it in the repo's folder, or as a new file elsewhere. So a file there that the agent both wrote and
  committed in one `bash` call stays as the agent left it. This is about a folder that became a repo
  after skyr had saved files in it, by you or by the agent; the agent's other work there goes back.
- **It was ignored, unreadable or in a nested repo** at some point since.
- **It may have been moved in** from an ignored folder or from outside the repo, so it could be the
  only copy. A `bash` call that also removed an ignored file or folder keeps everything it wrote,
  because skyr can't tell what that held.
- **It holds something of yours that would be in no changed file afterwards,** a whole copy or a line,
  for example because the agent copied, renamed or split a file of yours. Where skyr can't tell, it
  keeps the file. So if the agent removed a file you had edited and not all of it is found again, or
  the file is over 4 MiB, the agent's new files from after your last edit of it stay.
- **An edit of it was cut short,** so nobody can tell what it wrote.

A file you edited before the agent did goes back to your version. Work by subagents and background
jobs counts as not the agent's, so it stays, unless it was done while a `bash` call ran.

## What it can't tell or bring back

Undoing the rewind brings back every file it took wrongly. In a repo where thousands of files changed,
comparing them can take a few seconds.

- **Whatever is written while a `bash` call runs** counts as the agent's, whether you, a subagent, a
  background job or another program wrote it. The box lists files changed by commands under their
  own heading, so check those. The same goes for a file you
  save while another extension's dialog holds up a call that you then approve.
- A file copied in from outside the repo looks like a new one, so it is removed, even if the
  original is gone by then. The same goes for one copied out of an ignored folder that is still there.
- Ignored files, files outside the repo, commits, branches and the stash are never touched.
- Lines of yours that the agent both moved to another file and changed go with that file, unless it
  removed yours altogether and the other file is new. So do files from a branch it merged with `--squash` and then deleted.
- When a file can't be put back, for example in a read-only folder, that rewind deletes no file.
- A deleted file comes back with default permissions; only the executable bit is saved.
- Empty folders are not saved: one the agent removed stays gone, and one it made stays. A folder
  that is empty once its files went back is removed, whoever made it.
- It works in a git repo and in the terminal UI, while the agent is idle. In other folders only the
  chat goes back.

## Where the files are kept

In a git store of skyr's own, `<agentDir>/skyr/rewind`, readable by you alone. The repo's `.git` is
only read. A store serves every session in the same work tree for 14 days, and is deleted 14 days
after its last use; prompts from before that can still take the chat back.

The store holds a compressed copy of every file that git doesn't ignore, and of each version a
snapshot saw since, so large files that are not ignored take their space again. A file that
`.gitignore` starts to name is not saved from then on.

The first look at a repo hashes every file, so in a big one it may take a few seconds. A prompt
waits at most 5 s for it, and prompts sent before it is done have no files to go back to. A first
look that takes over a minute is stopped, and not tried again for a day. If saving ever fails or
takes over 5 s, you get one notice and the session goes on without it.
