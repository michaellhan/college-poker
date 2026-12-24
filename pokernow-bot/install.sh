#!/bin/bash
# Installs (or restarts) pokernow-bot for this user: on a Mac as the launchd agent local.pokernow-bot, on a Linux server as
# the systemd user service pokernow-bot (up at boot, started again if it ever stops), with a git pull every minute, so a
# push is the deploy: the bot restarts itself on new code.
set -euo pipefail
BOT="$(cd "$(dirname "$0")" && pwd)"
if [ "$(uname)" = Linux ]; then
  [ -r "$HOME/.config/pokernow-bot/config.json" ] || { echo "missing ~/.config/pokernow-bot/config.json (see README.md)"; exit 1; }
  U="$HOME/.config/systemd/user"; mkdir -p "$U"
  printf '[Unit]\nDescription=PokerNow bot\nStartLimitIntervalSec=0\n[Service]\nExecStart=/bin/bash %s/run.sh\nRestart=always\nRestartSec=3\nMemoryMax=600M\n[Install]\nWantedBy=default.target\n' "$BOT" > "$U/pokernow-bot.service"
  printf '[Unit]\nDescription=PokerNow bot: update from git\n[Service]\nType=oneshot\nExecStart=/usr/bin/git -C %s pull -q --ff-only\nTimeoutStartSec=2min\n' "$BOT" > "$U/pokernow-bot-pull.service"
  printf '[Unit]\nDescription=PokerNow bot: update from git\n[Timer]\nOnBootSec=1min\nOnActiveSec=5s\nOnUnitInactiveSec=60s\nAccuracySec=1s\n[Install]\nWantedBy=timers.target\n' > "$U/pokernow-bot-pull.timer"
  sudo -n loginctl enable-linger "$USER"
  systemctl --user daemon-reload
  systemctl --user enable -q pokernow-bot.service pokernow-bot-pull.timer
  systemctl --user restart pokernow-bot.service pokernow-bot-pull.timer
  echo "pokernow-bot: installed from $BOT (log: journalctl --user -u pokernow-bot)"
  exit
fi
LABEL="local.pokernow-bot"
LOG="$HOME/Library/Logs/pokernow-bot.log"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
sed -e "s|__BOT_DIR__|$BOT|g" -e "s|__LOG_FILE__|$LOG|g" "$BOT/$LABEL.plist" > "$PLIST"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "$LABEL: installed from $BOT (log: $LOG)"
