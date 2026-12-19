#!/bin/bash
# Starts pokernow-bot (launchd: local.pokernow-bot). Installs its one dependency first if it's missing (a fresh checkout).
set -euo pipefail
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH" # launchd starts with a minimal PATH; Homebrew's node is here
cd "$(dirname "$0")"
NODE="$(command -v node || true)"; [ -n "$NODE" ] || NODE=/opt/homebrew/bin/node
NPM="$(command -v npm || true)"; [ -n "$NPM" ] || NPM=/opt/homebrew/bin/npm
[ -d node_modules/playwright-core ] || "$NPM" ci --no-audit --no-fund
exec "$NODE" bot.mjs
