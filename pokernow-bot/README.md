# pokernow-bot

The site's PokerNow host. It runs in two places, split by `"does"` in each one's config:

- **`"tables"`, on the always-on server** (systemd user service `pokernow-bot`): everything while a game's on, that is seats, starts, shuffles,
  top-ups, rebuys, stacks, kicks, pauses and bomb pots. No screen or Chrome needed.
- **`"rooms"`, on the mini** (launchd `local.pokernow-bot`): only makes the rooms, since PokerNow's start page has a bot check and wants a real
  Chrome with a screen. It makes each one up to 6 hours before the game (`PN_ROOM_EARLY`); the Worker keeps it, puts the link on the game
  two minutes before the start, and has it made again if PokerNow has dropped it by then. So the mini can be off during games. A table
  opened on the spot still needs it for about ten seconds.

With no `"does"` one bot does it all, and makes rooms two minutes ahead. Never run two that do the tables: a top-up could go in twice.

It talks to the Worker with a shared
secret (`PN_BOT_KEY` on the Worker, `key` in its config) and asks `GET /api/pn/next` what to do every few seconds. While a room is on, the site holds that request until there's something to do (5 s
at most, `?hold=1`), so a switch tapped on the page is done in a fraction of a second, and the page waits for the answer the same way (`GET /api/games?until=`):

- **The room** — ahead of an online game's start (9pm for the nightly one), if it has no room, the bot opens PokerNow's start page in a
  headed Chrome (PokerNow's Turnstile won't pass headless), enters the owner's name, makes the room, and reports its link
  and host session. The Worker puts the link on the game two minutes before the start, so the Join button appears for everyone. The bot's tab stays on
  the game, watching (not playing), and the bot accepts seat requests in that room (the host's Accept button, until the game's archived, 3 hours after its end time), taps **Start Game**
  a few seconds after the fourth player sits (PokerNow deals nothing until the host does; seated bots count, people watching or away don't), and keeps the host session, so nobody
  has to be at the computer. If the room isn't up a minute after the start, the Worker alerts
  admins and the banker, who can still paste a room link by hand.
  A game that stopped because the table thinned out starts again once 4 are seated; one the host stopped with 4 or more still
  seated stays stopped. One game never gets two rooms: a repeated job gets the room already made (`made` in `state.json`).
  A room taken off its game gets replaced by a new one. So does one PokerNow has given to another player (the bot can't run a room it doesn't own), if no hand's been dealt, up to three times a game.
- **Settings** — once per room, the bot sets: 7-2 bounty of 60 chips from each player, which then goes with the stacks (`sevenFor`: 3 BB at 100 BB deep, growing with the square root of the middle stack; said in the chat when it changes; an amount the host types stays) (needs PokerNow Plus on the
  signed-in account), UTG straddle, rabbit hunting, asking players to run it twice, 10s to act with a 5s time bank, double board on bomb pots only, rebuys on, and bomb pots off
  (preset to 5 BB).
  What the host changes after that stays. To change the defaults, put them all under `"game"` in `config.json`, by
  PokerNow's field names (see `GAME_DEFAULTS` in `bot.mjs`).
- **Seat shuffles** — every room's seats are shuffled every 30 minutes on the clock (7:30, 8:00…; `SHUFFLE_MIN`), once the hand being played then is over. A mark missed by more than 5 minutes is skipped. PokerNow has no timed shuffle,
  only the host's **Shuffle Seats** button, which works while the game is stopped: the bot stops the game after the hand, taps Shuffle Seats 7 times, checks in the log that players moved, and starts it again.
  `"shuffle": { "<game id>": 60 }` in `config.json` sets another number for one game, 0 for never.
- **Several tables at once** — each online game (Open Table 2 on the site adds one) has its own room, socket, settings, start
  and shuffle. Rooms are made one at a time and on the side, so tables already on don't wait for a new one.
- **Seats in line** — the bot reports who's seated and who's asking (`kind: "table"` to `/api/pn/report`, on each change and every 15 s); at a table with a seat count the Worker answers which requests to accept: the person whose seat is held for them (5 minutes, see `Store.pnTable`), or anyone once nobody's in line. No answer from the Worker means everyone gets in, as before. A table with no seat count doesn't wait for the Worker at all. Somebody who leaves and asks again is a new request, let in at once; a request PokerNow refuses is tried again after 1.5 s, 3 s, 6 s, then every 10 s. If the site fails to answer while somebody waits, it is asked again every 1.6 s. A connection to PokerNow that goes quiet, or never sends the game, is replaced after 20 s.
- **Top-ups** — when a player taps **Top up** on the game page, the Worker queues it; the bot adds the chips to that
  player's stack on PokerNow (`update_player`, Add) with the room's host session, and the site counts it as a buy-in
  once the bot says they're in.
- **PLO** and **7-2 game** — two more switches there: PLO with no bomb pot (it ends bomb pots; off is hold'em), and the 7-2 bounty on, sized from the stacks, or off. Off stays off when the settings go on again.
- **Bomb pots** — the **Bomb pots** switch under ⋯ on the game's card (Admin on) sets the room to Pot Limit Omaha Hi with bomb pots on 100% of
  hands at 5 BB (`gM`, `bombPot`, `bombPotProbability`, `bombPotBBQty` in `update_game`), from the next hand; with double board on
  bomb pots only, that's two boards every hand. Switching it off puts back the game that was on (`bomb` in `state.json`), usually hold'em.
  A change made on PokerNow itself doesn't move the switch.
- **Pause** — the **Pause** switch (same place) pauses the table (`UP`) and starts it again (`UR`). The bot tells the site whether the table is paused, so a pause made on PokerNow shows there too. No seat shuffle while paused.
- **Chat commands** — the table's chat runs all of these (`chatCommand` and `runChat` in `bot.mjs`): `!pause` (anyone in the room), `!omaha`,
  `!bomb`, `!72`, `!shuffle` and `!topup2000` (anyone with a seat), `!kick NAME` (the site's admins, whose player ids come back from `/api/pn/report`, and the
  room's owner). A top-up waits for the hand to end and stops at `TOPUP_OVER` (10,000) more than the deepest other stack; one still waiting when the bot
  restarts is lost, so it has to be typed again. PokerNow keeps one chip change a player per hand, so a second goes in with the next. The switches below are the site's old ones, which its pages no longer show.
- **Set stack** — on a player's own sheet (tap their name with Admin on). PokerNow's own Set goes in its ledger as a "reset", so the bot adds or removes the difference (`update_player`), worked out once the hand is over (`gT[1]` is 5 while the result shows). It counts as bought in or cashed out, like any chips added or removed there.
- **Kick** — takes a player off the table with `remove_player`. PokerNow can't take that back, so a chat `!kick` is only sent once the hand is over, and `!unkick NAME` calls it off till then. Only the once: after that they can ask for a seat again like anyone. The site's owner (`s.me`, and the `owners` the site sends) can't be kicked.
- **Rebuys** — with PokerNow's Allow Rebuy on (it is by default), a busted player's Rebuy request waits for the owner's
  Approve and pauses the table. The bot approves it as asked, up to $500 (more is left for the owner), via
  `resolve-requested-add-on`, and the site's PokerNow sync counts it as a buy-in.

Room creation and host powers use the PokerNow session in the bot's own Chrome profile
(`~/Library/Application Support/pokernow-bot/chrome-profile`), so it's the same "account" every night. Signing into
PokerNow in that Chrome window once makes the rooms yours on PokerNow too; the bot reuses the profile either way.

## Files

- This folder (`pokernow-bot/`), kept up to date by the mini's repo-sync and the server's `pokernow-bot-pull.timer` (every minute). The bot restarts itself within about 30s
  of its code changing (`bot.mjs`, `clock.mjs`, `run.sh` or `package-lock.json`; launchd or systemd starts it again and `run.sh` reinstalls
  dependencies if the lockfile changed), so pushing a fix is enough.
- `~/Library/Application Support/pokernow-bot/config.json` (chmod 600):
  `{ "url": "https://your-site.example", "key": "<PN_BOT_KEY>", "owner": "Your Name", "does": "rooms" }`. On Linux it's all in `~/.config/pokernow-bot/`.
- `~/Library/Application Support/pokernow-bot/state.json` — rooms made, top-ups done and reports not yet delivered.
- `~/Library/Logs/pokernow-bot.log` — its log; on the server, `journalctl --user -u pokernow-bot`.

## Install / restart

On the server: clone the repo, write the config, run `pokernow-bot/install.sh`. If it's ever down for long, take `"does"` out of the mini's config and
restart that one, and it does everything (put it back before starting the server's again). On the mini:

```bash
git -C ~/projects/your-site pull --ff-only
bash ~/projects/your-site/pokernow-bot/install.sh
tail -f ~/Library/Logs/pokernow-bot.log
```

`PN_BOT_KEY` is a Worker secret (`npx wrangler@3 secret put PN_BOT_KEY` in `worker/`). The bot that makes rooms needs a logged-in GUI
session (for headed Chrome) and Google Chrome installed.
