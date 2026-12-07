#!/usr/bin/env bash
set -euo pipefail
workspace=/mnt/c/Users/lmj-m/.codex/worktrees/suite-v5/next-injective-git
export PATH="$workspace/out/linux-tools/node_modules/node-linux-x64/bin:/usr/bin:/bin"
fixture=$(mktemp -d -t igit-v5-gates.XXXXXXXX)
cp -r "$workspace/scripts" "$fixture/"
bash "$fixture/scripts/migration-cutover-readiness-test.sh"
