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

## What goes back

A file goes back only if every change to it since the agent first touched it was the agent's, by
`edit`, `write` or `bash`. Everything else stays as it is and is listed with the reason:

- **You edited it after the agent did.** The whole file stays, the agent's part included.
- **It came from git:** a command that moved HEAD or the stash, such as `git pull` or
  `git stash pop`.
- **It was ignored, unreadable or in a nested repo** at some point since.
- **It may have been moved in** from an ignored folder or from outside the repo, so it could be the
  only copy.
- **An edit of it was cut short,** so nobody can tell what it wrote.

A file you edited before the agent did goes back to your version. Work by subagents and background
jobs counts as not the agent's, so it stays. After a rewind you can go back
further, but not forward again.

## What it can't tell or bring back

- **A file you save while a `bash` call runs** counts as the agent's. The box lists files changed
  by commands under their own heading, so check those. The same goes for a file you save while
  another extension's dialog holds up a call that you then approve.
- A file moved in from another disk looks like a new one, so it is removed.
- Ignored files, files outside the repo, commits, branches and the stash are never touched.
- A deleted file comes back with default permissions; only the executable bit is saved.
- It works in a git repo and in the terminal UI, while the agent is idle. In other folders only the
  chat goes back.

## Where the files are kept

In a git store of skyr's own, `<agentDir>/skyr/rewind`, readable by you alone. The repo's `.git` is
only read. A store serves every session in the same work tree for 14 days, and is deleted 14 days
after its last use; prompts from before that can still take the chat back.

The first look at a repo hashes every file, so in a big one it may take a few seconds. A prompt
waits at most 5 s for it, and prompts sent before it is done have no files to go back to. If saving
ever fails or takes over 5 s, you get one notice and the session goes on without it.
