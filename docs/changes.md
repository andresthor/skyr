# What changed this session (`/changes`)

`/changes` lists every file that is different from when you sent the session's first message, also
the ones only a shell command touched. Pick one to see its diff. It works while the agent runs,
changes nothing and calls no model.

## Who changed it

| Heading | Holds |
| --- | --- |
| by the agent, and by you, a subagent or a background job | files with changes of both; a git command of the agent's counts as its change here |
| by the agent | its `edit`, `write` and `bash` calls |
| by a command of the agent's that also ran git | files from a pull, a checkout or a stash, and what the same `bash` call wrote |
| not by the agent: you, a subagent or a background job | your own edits, a subagent's, a background job's or another program's |

- **Whatever is written while a `bash` call runs** counts as the agent's, whoever wrote it.
- **A file back in an earlier state,** by [`/rewind`](rewind.md) or by hand, stands under who had
  changed it by then. One that is as it was at the start isn't listed.

## What it can't show

- Ignored files, files outside the repo and commits.
- **A file that was ignored, unreadable or in a nested repo** at the start or now is listed when it
  shows up on the other side, without a diff.
- **A folder that was a git repo of its own** when skyr saved the files is left out for the rest of
  the session, also once it no longer is one.
- A renamed file is listed twice: the old name as deleted, the new one as new.
- Binary files have no diff, nor does a file whose diff is over 4 MB. One over 5,000 lines or 300,000
  characters is cut, and so is a line over 1,000 characters; the changed words are marked only in
  smaller diffs.
- It compares with the copies `/rewind` keeps, so it needs a git repo and the terminal UI. In a
  session resumed after more than 14 days it starts at your first message since, and in a big repo at
  the first one sent after skyr had looked at all files. The first line of the box says since when.

## Keys

Up, Down, Page Up and Page Down move, Enter opens the diff, and Esc goes back, then closes.
