#!/usr/bin/env bash
set -euo pipefail
cd /mnt/c/Users/lmj-m/.codex/worktrees/suite-v5/next-injective-git
workspace=$PWD
export PATH="$workspace/out/linux-tools/node_modules/node-linux-x64/bin:/usr/bin:/bin"
export ESBUILD_BINARY_PATH="$workspace/out/linux-tools/node_modules/@esbuild/linux-x64/bin/esbuild"
export IGIT_V5_BIN="$workspace/out/linux-amd64/bin"
export IGIT_V5_ANVIL="$workspace/out/linux-tools/node_modules/@foundry-rs/anvil-linux-amd64/bin/anvil"
export PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/igit-v5-playwright"
CGO_ENABLED=0 go -C cli build -trimpath -o ../out/linux-amd64/bin/ ./cmd/igit ./cmd/git-remote-igit ./cmd/evm-key-import-demo
node web/node_modules/playwright/cli.js install --only-shell chromium
node --test web/experiments/suite-v5/mode1.test.mjs
