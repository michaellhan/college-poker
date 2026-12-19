# College Poker

A website for running poker nights at your college: RSVPs for tonight's game, a table screen for buy-ins and
cash-outs, who owes the bank what (with Venmo links), a leaderboard by season, stats, and push alerts when a
waitlisted seat opens.
It runs free on Cloudflare, and setting it up takes about five minutes.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/michaellhan/college-poker)

## Set it up

1. **Click the Deploy to Cloudflare button above.** Make a free Cloudflare account if you don't have one, and
   connect your GitHub account when it asks. Cloudflare copies this repo into your GitHub and puts the site online.
   Give the project a name like `yale-poker` and click **Deploy**.
2. **Open your site** when it's done (the link on that page, something like
   `https://yale-poker.yourname.workers.dev`). A brand-new site takes a minute or two to start; if it says
   **Starting up**, leave it open and it carries on by itself. The first visit asks you to set it up:
   - the site's name (Yale Poker), your school (Yale) and its email (yale.edu)
   - your time zone
   - your name and a password. **You're the owner.**
3. **Send the link to your group chat.** People make an account with their first and last name, and you approve
   them: tap the lock at the top (**Admin**), enter your password, and they're under **Accounts**.

That's it. A game for tonight goes up every morning, and people RSVP to it.

## Running a night

- **Games**: tonight's game, who's in, who's banking and who brings chips. Each game has its own link for the group
  chat, and its preview shows who's in.
- **Online games**: switch the nightly game to **Online** in Admin → Tools → Site settings (or one game in **Edit
  game**). Someone makes a PokerNow room and pastes its link (at the start, admins and the banker get an alert if it isn't
  up); everyone then has a **Join** button, and the server auto-syncs buy-ins and cash-outs from PokerNow's ledger while
  the game runs (with one-tap nickname linking for aliases). (Alerts need `VAPID_KEY`; without it, the **Start the room**
  button is still there.) A site can also run the optional **pokernow-bot** (`pokernow-bot/`, see its README) on a Mac
  to make the room at the start by itself and handle **Top up** requests (`PN_BOT_KEY` is the shared secret).
- **Table screen**: open it on one laptop at the table (**Table screen** on tonight's game) and leave it up all
  night. With Admin on, tap someone's card to buy them in, rebuy or cash them out. Results go on the leaderboard
  when they cash out.
- **Paying up**: by default people settle with the banker once, when they cash out. The game card lists who pays
  whom, with Venmo links.
- **Leaderboard, Results, Stats**: by season (each month; December and January count as one).
- **House rules**: `/rules`, the one page anyone can see without an account. Write your own in **Admin → Tools →
  Site settings** (until you do, it shows a sample set of rules).
- **Admins**: in **Admin → Accounts**, tap someone, then **Make admin**. Only the owner can.
- **Tournament** (off until you turn it on, see Extras): `/christmas` has registration, seating, payouts and a
  blind clock for a screen at the venue. Directors run it from `/christmas/run`; set a date there and turn
  registration on. Without email set up (see below), members register with one tap while signed in.

## Change the settings later

**Admin → Tools → Site settings** (the owner): the site's name, school, school email, time zone, whether a game goes
up every night, and the House rules.

## Set it up from the terminal instead

If you'd rather not use the button (you need [Node.js](https://nodejs.org)):

```bash
git clone https://github.com/michaellhan/college-poker.git
cd college-poker
npm install
npx wrangler login
npx wrangler deploy
```

Change `name` in `wrangler.toml` first if you want a different address. The deploy prints your site's link; open it
to set it up.

## Extras (all optional)

The `npx wrangler secret put` commands below run in a copy of your repo on your computer (`git clone` it, then
`npm install`). If you used the button and named the project something other than `poker`, add `--name` and your
worker's name to each one, or add the secret in the dashboard instead (the worker → **Settings → Variables and
Secrets**).

- **Your own domain**: in the Cloudflare dashboard, open the worker → **Settings → Domains & Routes → Add → Custom
  domain**. Then set `HOME` in `wrangler.toml` to it.
- **Import from photos**: Admin can read results from Venmo screenshots or a whiteboard photo using Claude. Get an
  API key at [console.anthropic.com](https://console.anthropic.com), then run `npx wrangler secret put
  ANTHROPIC_API_KEY` (or add it under the worker's **Settings → Variables and Secrets**).
- **Seat alerts**: people on a full table's waitlist can tap **Notify me** to get a push when a seat opens (on
  phones, from the home-screen app). Make a key once and store it:

  ```bash
  node --input-type=module -e 'const k=await crypto.subtle.generateKey({name:"ECDSA",namedCurve:"P-256"},true,["sign"]);const j=await crypto.subtle.exportKey("jwk",k.privateKey);process.stdout.write(JSON.stringify({x:j.x,y:j.y,d:j.d}))' | npx wrangler secret put VAPID_KEY
  ```

  Without it the button doesn't show.
- **Tournament page** (`/christmas`, off by default): a sign-up page and blind clock. In `wrangler.toml`, take the `#`
  off `[vars]` and `TOURNEY_ON = true`, then deploy again.
- **Tournament emails**: sign-up codes go to school email addresses. This needs your own domain on Cloudflare with
  Email Sending turned on. Then, in `wrangler.toml`, set `EMAIL_FROM` and take the `#` off the `[[send_email]]`
  lines.
- **Visit counts**: make a free [GoatCounter](https://www.goatcounter.com) site and set `GOATCOUNTER` to its code.
- **Locked out?** `npx wrangler secret put PIN` sets a recovery PIN (lowercase letters and numbers) that works as
  the owner on the sign-in screen. Remove it afterwards with `npx wrangler secret delete PIN`.

## Getting updates

Your copy doesn't update on its own. To pull in fixes from this repo, copy its site files over yours (this leaves
your `wrangler.toml` alone):

```bash
git remote add upstream https://github.com/michaellhan/college-poker.git
git fetch upstream
git checkout upstream/main -- index.html tournament.html icon.png worker/
git commit -m "Update from college-poker"
git push
```

(Skip the `git remote add` line after the first time.) If you used the button, the push redeploys the site. From
the terminal, run `npx wrangler deploy` after it.

## Cost

Cloudflare's free plan covers a group this size: the site, its storage and the morning job all fit in the free
limits.

## How it's built

`index.html` is the whole site (one file, no build step). `worker/worker.js` is the server: accounts, games, the
leaderboard, and the API under `/api`. `worker/tournament.js` and `tournament.html` are the tournament. Everything is
stored in Cloudflare Durable Objects.
