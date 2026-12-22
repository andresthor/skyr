import { expect, test } from "vitest";
import { writesGitHistory } from "../src/shells/git.js";

test.each([
  "git commit -m 'fix: it'",
  "git push",
  "git pull --rebase",
  "git push>/tmp/out.log 2>&1",
  "cd x && git -C y commit",
  "git add -A; git -c user.name=me merge main",
  "GIT_EDITOR=true git rebase --continue",
  "git --no-pager -C 'my dir' push origin HEAD",
  'git -C "$(git rev-parse --show-toplevel)" commit',
  "git -C $(git rev-parse --show-toplevel) commit",
  "git -C ${repo} push",
  "timeout 60 git push",
  "/usr/bin/git push",
  "if true; then git push; fi",
  "(cd x; git push)",
  "{ git push; }",
  "echo $(git push 2>&1)",
  'echo "done: $(git push)"',
  "git \\\n  commit -m x",
  "git status\ngit push",
  "git commit -F - <<'EOF'\nit's done\nEOF",
  "cat > n.md <<'EOF'\nIt's done\nEOF\ngit add n.md && git commit -m 'docs: n'",
  "# don't skip hooks\ngit commit -m 'fix: x'",
  "bash -c 'git push'",
  'timeout 60 /bin/sh -lc "cd x && git commit -m y"',
])("%j writes git history", (command) => {
  expect(writesGitHistory(command)).toBe(true);
});

test.each([
  "git status",
  "git log --grep commit",
  "git stash push",
  "git diff && pnpm test",
  "echo 'git push'",
  'grep -r "git commit" .',
  "./push-git.sh commit",
  "bash soak.sh",
  "bash -c 'git status'",
  "",
])("%j does not", (command) => {
  expect(writesGitHistory(command)).toBe(false);
});
