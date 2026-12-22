#!/bin/bash
# Starts pokernow-bot (launchd: local.pokernow-bot). Installs its one dependency first if it's missing (a fresh checkout).
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH" # launchd starts with a minimal PATH; Homebrew's node is here
cd "$(dirname "$0")"
NODE="$(command -v node || true)"; [ -n "$NODE" ] || NODE=/opt/homebrew/bin/node
NPM="$(command -v npm || true)"; [ -n "$NPM" ] || NPM=/opt/homebrew/bin/npm
# (Re)install when node_modules is missing or package-lock.json changed since the last install (repo-sync pulled it).
if [ ! -d node_modules/playwright-core ] || ! cmp -s package-lock.json node_modules/.installed-lock; then
  "$NPM" ci --no-audit --no-fund && cp package-lock.json node_modules/.installed-lock
fi
exec "$NODE" bot.mjs
