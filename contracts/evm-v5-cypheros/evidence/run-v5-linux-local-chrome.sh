#!/usr/bin/env bash
set -euo pipefail
cd /mnt/c/Users/lmj-m/.codex/worktrees/suite-v5/next-injective-git
workspace=$PWD
export PATH="$workspace/out/linux-tools/node_modules/node-linux-x64/bin:/usr/bin:/bin"
export ESBUILD_BINARY_PATH="$workspace/out/linux-tools/node_modules/@esbuild/linux-x64/bin/esbuild"
export IGIT_V5_BIN="$workspace/out/linux-amd64/bin"
export IGIT_V5_ANVIL="$workspace/out/linux-tools/node_modules/@foundry-rs/anvil-linux-amd64/bin/anvil"
export IGIT_V5_CHROMIUM=$(node -e 'require("./out/linux-tools/node_modules/@sparticuz/chromium").executablePath().then(console.log)')
node --test web/experiments/suite-v5/mode1.test.mjs
