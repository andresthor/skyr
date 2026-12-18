# Review instructions

Failure in this repo means a user's Pi session breaks or hangs because skyr is loaded (every `pi` on an installed machine loads it), a subagent or background shell outlives its session, or a web tool sends something the user didn't ask for. That's always Important.

- A claim about behaviour needs a file and a line as evidence; a claim about Pi cites the pinned copy in `packages/skyr/node_modules/@earendil-works/pi-coding-agent`.
- If a bug is part of a pattern, say so, so every case gets fixed.
- When code needs a newer Pi than the peer floor in `packages/skyr/package.json`, check it degrades on the floor or raises the floor on purpose.
- When a child process, subagent or timer starts, check every exit path stops it, a cancelled turn included.
- When a message to or from a peer or vaka changes, check it is additive for the other side's previous release.
- Skip lockfiles, generated code, and anything `scripts/check.sh` already checks.
- Style and naming are a Nit. Report five of those at most.
