#!/bin/bash
# Installs (or restarts) pokernow-bot for this user as the launchd agent local.pokernow-bot.
set -euo pipefail
BOT="$(cd "$(dirname "$0")" && pwd)"
LABEL="local.pokernow-bot"
LOG="$HOME/Library/Logs/pokernow-bot.log"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
sed -e "s|__BOT_DIR__|$BOT|g" -e "s|__LOG_FILE__|$LOG|g" "$BOT/$LABEL.plist" > "$PLIST"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "$LABEL: installed from $BOT (log: $LOG)"
