# pokernow-bot

The site's PokerNow host, running on the mini (launchd: `local.pokernow-bot`). It talks to the Worker with a shared
secret (`PN_BOT_KEY` on the Worker, `key` in its config) and asks `GET /api/pn/next` what to do every few seconds:

- **The room** — when an online game's start time arrives and it has no room, the bot opens PokerNow's start page in a
  headed Chrome (PokerNow's Turnstile won't pass headless), enters the owner's name, makes the room, and reports its link
  and host session. The Worker puts the link on the game, so the Join button appears for everyone. The bot's tab stays on
  the game, watching (not playing), and the bot accepts seat requests in that room (the host's Accept button), taps **Start Game**
  a few seconds after the sixth player sits (PokerNow deals nothing until the host does), and keeps the host session, so nobody
  has to be at the computer. If the room isn't up a minute after the start, the Worker alerts
  admins and the banker, who can still paste a room link by hand.
- **Settings** — once per room, the bot sets: 7-2 bounty of 60 chips from each player (needs PokerNow Plus on the
  signed-in account), UTG straddle, rabbit hunting, asking players to run it twice, 10s to act with a 5s time bank, double board on bomb pots only, rebuys on, and bomb pots off
  (preset to 5 BB).
  What the host changes after that stays. To change the defaults, put them all under `"game"` in `config.json`, by
  PokerNow's field names (see `GAME_DEFAULTS` in `bot.mjs`).
- **Seat shuffles** — `"shuffle": { "<game id>": 30 }` in `config.json` reshuffles that game's seats every 30 minutes:
  the bot stops the game after the hand, taps Shuffle Seats 7 times, checks in the log that players moved, and starts it again.
- **Seats in line** — the bot reports who's seated and who's asking (`kind: "table"` to `/api/pn/report`, on each change and every 15 s); at a table with a seat count the Worker answers which requests to accept: the person whose seat is held for them (5 minutes, see `Store.pnTable`), or anyone once nobody's in line. No answer from the Worker means everyone gets in, as before.
- **Top-ups** — when a player taps **Top up** on the game page, the Worker queues it; the bot adds the chips to that
  player's stack on PokerNow (`update_player`, Add) with the room's host session, and the site counts it as a buy-in
  once the bot says they're in.
- **Rebuys** — with PokerNow's Allow Rebuy on (it is by default), a busted player's Rebuy request waits for the owner's
  Approve and pauses the table. The bot approves it as asked, up to $500 (more is left for the owner), via
  `resolve-requested-add-on`, and the site's PokerNow sync counts it as a buy-in.

Room creation and host powers use the PokerNow session in the bot's own Chrome profile
(`~/Library/Application Support/pokernow-bot/chrome-profile`), so it's the same "account" every night. Signing into
PokerNow in that Chrome window once makes the rooms yours on PokerNow too; the bot reuses the profile either way.

## Files (on the mini)

- This folder (`pokernow-bot/`), kept up to date by the mini's repo-sync. The bot restarts itself within about 30s
  of its code changing (`bot.mjs`, `run.sh` or `package-lock.json`; launchd starts it again and `run.sh` reinstalls
  dependencies if the lockfile changed), so pushing a fix is enough.
- `~/Library/Application Support/pokernow-bot/config.json` (chmod 600):
  `{ "url": "https://your-site.example", "key": "<PN_BOT_KEY>", "owner": "Your Name" }`
- `~/Library/Application Support/pokernow-bot/state.json` — top-ups done and reports not yet delivered.
- `~/Library/Logs/pokernow-bot.log` — its log.

## Install / restart on the mini

```bash
git -C ~/projects/your-site pull --ff-only
bash ~/projects/your-site/pokernow-bot/install.sh
tail -f ~/Library/Logs/pokernow-bot.log
```

`PN_BOT_KEY` is a Worker secret (`npx wrangler@3 secret put PN_BOT_KEY` in `worker/`). The bot needs a logged-in GUI
session on the mini (for headed Chrome) and Google Chrome installed.
