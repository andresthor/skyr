#!/bin/bash
# Fast checks a change must pass before it's done: the commit gate (lint, typecheck) plus the test
# files the branch touched (a changed helper or fixture alone runs none). Left to the merge gate: the
# whole `pnpm test`.
cd "$(git rev-parse --show-toplevel)" || exit 1

failed=()
run() {
  echo "== $*"
  "$@" || failed+=("$*")
}

base=$(git merge-base HEAD origin/main 2>/dev/null || git rev-parse HEAD)
tests=()
while IFS= read -r f; do
  [ -f "$f" ] && tests+=("${f#packages/skyr/}")
done < <({ git diff --name-only "$base"; git ls-files -o --exclude-standard; } | sort -u | grep -E '^packages/skyr/test/.*\.test\.ts$')

run pnpm -s lint
run pnpm -s typecheck
if [ ${#tests[@]} -gt 0 ]; then
  run pnpm -s -C packages/skyr exec vitest run "${tests[@]}"
fi

if [ ${#failed[@]} -gt 0 ]; then
  echo
  echo "Failed:"
  printf '  %s\n' "${failed[@]}"
  exit 1
fi
echo "All checks pass."
