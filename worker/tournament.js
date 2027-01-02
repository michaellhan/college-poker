// The tournament: <site>/christmas (what, when, register, who's in, payouts, results),
// /christmas/rules (the official rules), /christmas/clock (the blind clock, for a screen at the venue) and
// /christmas/run (the director's console: check-in, seats, bust-outs, the clock, setup; a tab is /christmas/run/tables). One page,
// tournament.html, for all four; everything it knows lives in the Tourney Durable Object, which takes one
// request at a time, so two people registering, or a bust and a clock tap at the same moment, all land.
//
// The site's own details (its name, school, email domain, time zone, address, and the address mail comes from)
// come from the worker with every call as `site` (see the worker's tourneySite).
//
// Registration, on a site with email (Cloudflare Email Sending, env.EMAIL, from the worker's EMAIL_FROM, replies to
// env.REPLY_TO or the address set in Setup): a name and a school email (any address ending in the site's
// emailDomain, or any address on a site without one). A 6-digit code goes to that address; entering it registers
// them, one entry per email, and signs that browser in to their registration (the tp_reg cookie) so they can see it,
// put it in their calendar or withdraw. Entering a code again later (Already registered?) signs another browser in.
// On a site without email, someone signed in to the site registers as their account with one tap (join), no email.
// Online registration is open only while a director has it on (Setup) and until late registration closes; after
// that the director adds people at the door (Walk-in).
// It's $20 at the door: a director marks each person paid and here as they arrive. Freezeout: one entry each.
//
// Who sees what: the page, its rules, the clock and how many are registered are public (people outside the group
// register too). Names (who's in, seats, results) only go to someone signed in to the site, someone who has
// verified their own registration on this browser, or a director. Emails only to directors.
// Directors: site admins (signed in to an admin's or the owner's account, or Admin on) and the accounts named in
// Setup's director list (signed in), which only an admin can change. They do everything on /christmas/run.
//
// GET  /api/t → the tournament as this viewer may see it (see view below), with the server's clock (now).
// POST /api/t/code { name, email } → { sent: true }: a code to that address (15 minutes, 5 tries; limits per
//   address, per IP and per day keep it from being used to send mail at people).
// POST /api/t/verify { email, code } → view, signed in to that registration (tp_reg cookie). Registers them if
//   they weren't (waitlisted past the cap, if there is one), or brings back a registration they'd withdrawn.
// POST /api/t/join → view: a site without email registers the signed-in member as their account (same cap and
//   waitlist; a registration of theirs they'd withdrawn comes back). The view's `mail` says which way a site works.
// POST /api/t/leave → view: withdraws this browser's registration (before the tournament starts; a waitlisted
//   player's spot goes to the next in line, who gets an email).
// POST /api/t/forget → view: this browser forgets its registration (Not you?).
// POST /api/t/run { op, ... } → view, directors only. ops:
//   set { name?, date?, start?, place?, note?, open?, buyin?, cap?, stack?, late?, seats?, levels?, chips?, replyTo? }
//   directors { names } (admins only) · checkin { id, paid?, here? } · walkin { name, email? } · remove { id } ·
//   restore { id } · draw (random seats for everyone paid and here) · seat { id } · move { id, tb } ·
//   breakTable { tb } · final (everyone left to one table, seats drawn again) · bust { id } · unbust { id } ·
//   clock { act: start|pause|next|prev|restart|adjust, ms? } · email { subject, message, to: in|wait|all } ·
//   test (an email to the reply-to address).
//   Places come from the order people bust (the last one standing is 1st), so undoing a bust, or a late entrant,
//   puts everyone's place right. The tournament ends itself when one player is left, and the clock stops.
// The blind clock is { i: level index, run, at: when it was last set (ms), left: ms left in level i then }: what
// level it is now and how long is left are worked out from that and the time (clockAt), the same way here and on
// every screen, so nothing has to tick on the server and every screen agrees.
// Every morning (the worker's cron), on the tournament's day, everyone registered gets a reminder email.

import { DurableObject } from "cloudflare:workers";

export const TOURNEY_PAGE = /^christmas(\/(rules|clock|run(\/(players|tables|clock|setup))?))?\/?$/;
// Account-only series. The legacy event and its email tokens stay in their original object.
// A tournament's address is its name when it was made (/tournaments/<slug>, see slugOf); what it's saved as (freezeout, t-<hex>) and the first one's
// earlier address redirect there.
const ONE = "(?!results(?:\\/|$))[a-z0-9][a-z0-9-]{0,79}";
export const SERIES_PAGE = new RegExp(`^tournaments(?:\\/(?:results|${ONE}(?:\\/(?:rules|clock|run(?:\\/(?:players|tables|clock|setup))?))?))?\\/?$`);
// The schedule, the past ones and each tournament's own page are part of the main page (index.html); rules, clock and run are tournament.html.
export const SERIES_MAIN = new RegExp(`^tournaments(?:\\/(?:results|${ONE}))?\\/?$`);
const REG_COOKIE = "tp_reg";
// A school email: any address at the site's emailDomain or one of its subdomains (any address, without one).
const reDomain = (d) => d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const schoolEmail = (site, email) =>
  site.emailDomain ? new RegExp(`^[^\\s@<>"',;]+@([a-z0-9-]+\\.)*${reDomain(site.emailDomain)}$`).test(email) : EMAILISH.test(email);
const emailAsk = (site) => (site.emailDomain ? `Use your ${site.school || "school"} email (it ends in ${site.emailDomain})` : "Enter your email");
// The site's address with the tournament's path: "https://example.com/christmas", and its host for showing.
const tUrl = (site, sub = "") => `${site.url || ""}/christmas${sub}`;
const tHost = (site) => { try { return new URL(site.url).host + "/christmas"; } catch { return "the tournament page"; } };
const EMAILISH = /^[^\s@<>"',;]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/, TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const CODE_MS = 15 * 60e3, CODE_TRIES = 5, RESEND_MS = 30e3, PER_EMAIL_HOUR = 5, PER_IP_HOUR = 15, PER_DAY = 400;

const LV = (sb, bb, ante = 0) => ({ sb, bb, ante, min: 20 });
const BRK = (note = "") => ({ brk: true, min: 10, note });
// 20-minute levels from 100/200, a big-blind ante from level 5, a 10-minute break every four levels (colouring up
// the 100s, then the 500s, once no blind needs them).
export const DEFAULT_LEVELS = [
  LV(100, 200), LV(200, 400), LV(300, 600), LV(400, 800), BRK(),
  LV(600, 1200, 1200), LV(800, 1600, 1600), LV(1000, 2000, 2000), LV(1500, 3000, 3000), BRK("Color up the 100s"),
  LV(2000, 4000, 4000), LV(3000, 6000, 6000), LV(4000, 8000, 8000), LV(5000, 10000, 10000), BRK("Color up the 500s"),
  LV(6000, 12000, 12000), LV(8000, 16000, 16000), LV(10000, 20000, 20000), LV(15000, 30000, 30000), BRK(),
  LV(20000, 40000, 40000), LV(25000, 50000, 50000), LV(30000, 60000, 60000), LV(40000, 80000, 80000),
  LV(50000, 100000, 100000), LV(60000, 120000, 120000), LV(80000, 160000, 160000), LV(100000, 200000, 200000),
];
// The starting stack in the house's four colours: 10×100 + 6×500 + 6×1,000 + 2×5,000 = 20,000.
export const DEFAULT_CHIPS = [
  { c: "white", v: 100, n: 10 }, { c: "red", v: 500, n: 6 }, { c: "green", v: 1000, n: 6 }, { c: "black", v: 5000, n: 2 },
];
const fresh = () => ({
  v: 1, id: "christmas-2026", name: "Christmas Tournament", date: "", start: "19:00", place: "", note: "",
  open: false, buyin: 2000, cap: 0, stack: 20000, late: 4, seats: 10,
  levels: DEFAULT_LEVELS, chips: DEFAULT_CHIPS, directors: [], replyTo: "",
  entries: [], tables: [], drawn: 0, final: false, started: 0, ended: 0,
  clock: { i: 0, run: false, at: 0, left: DEFAULT_LEVELS[0].min * 60e3 },
  rev: 0,
});

// They're a numbered series named for the site: "<Site> Classic No. 1" (without the site's "Poker"), then No. 2... A name set in Setup stays; the first
// one's earlier default names don't.
const classic = (n, site) => `${(site || "Poker").replace(/\s+poker$/i, "")} Classic No. ${n}`;
const classicNo = (name) => +(/ Classic No\. (\d{1,4})$/.exec(name || "")?.[1] || 0);
const OLD_NAMES = ["Hold’em Freezeout", "First Blood"];
// Until the first one's date is set in Setup, it's the site's SERIES_FIRST_DATE (worker/wrangler.toml), if there is one.
// They're all at the site's SERIES_PLACE unless Setup says somewhere else.
const named = (t, site, env = {}) => t && { ...t, place: t.place || env.SERIES_PLACE || "",
  ...(t.id === "freezeout" ? { name: OLD_NAMES.includes(t.name) ? classic(1, site) : t.name, date: t.date || env.SERIES_FIRST_DATE || "", ...(small(t) ? { cap: 18, ...(t.seats === 8 ? { seats: 9 } : {}) } : {}) } : {}) };
// The first one was made with 16 seats (two tables of 8), before they were all 18; one sized in Setup stays as it is.
const small = (t) => t.id === "freezeout" && t.cap === 16 && !t.sized && !t.started;
const usual = (t, env) => !!t.place && t.place === env.SERIES_PLACE; // where they always are, so the page needn't say
const slugify = (name) => name.toLowerCase().normalize("NFKD").replace(/\bno\.\s*(?=\d)/g, "").replace(/[\u0300-\u036f'’]/g, "").replace(/[^a-z0-9]+/g, "-").slice(0, 60).replace(/^-|-$/g, "");
const slugOf = (t, site) => t.slug || (t.id === "freezeout" ? slugify(classic(1, site)) : t.id);
const FIRST_WAS = ["freezeout", "first-blood"];
const turbo = (id = "freezeout", site = "") => {
  const levels = [100,200,300,500,800,1200,2000,3000,5000,8000,12000,20000]
    .map(sb => ({ sb, bb: sb * 2, min: 15, ante: 0 }));
  return { ...fresh(), series: true, id, name: classic(1, site), start: "21:00", open: true,
    buyin: 4000, seats: 9, cap: 18, late: 0, levels, clock: { i: 0, run: false, at: 0, left: 900000 },
    chips: [10,8,10,1].map((n,i) => ({ ...DEFAULT_CHIPS[i], n })) };
};
const validDate = d => typeof d === "string" && DATE.test(d) && Number.isFinite(Date.parse(d)) && new Date(d).toISOString().startsWith(d);
function summary(T) {
  return { id:T.id, name:T.name, date:T.date, start:T.start, place:T.place, cap:T.cap, buyin:T.buyin, open:T.open,
    count:live(T).length, wait:T.entries.filter(e => e.st === "wait").length, paid:live(T).filter(e => e.paid).length,
    started:T.started, ended:T.ended, cancelled:!!T.cancelled, alive:alive(T).length,
    winner:T.ended ? alive(T)[0]?.name : undefined, ...(T.slug ? {slug:T.slug} : {}), ...(T.sized ? {sized:true} : {}) };
}

// ---------- the clock ----------
// → { i, left, run } at time now: a running clock moves on through the levels (and stops at 0:00 on the last).
export function clockAt(T, now) {
  let { i, run, at, left } = T.clock;
  const L = T.levels;
  i = Math.min(i, L.length - 1);
  if (run) {
    let rem = left - (now - at);
    while (rem <= 0 && i < L.length - 1) { i++; rem += L[i].min * 60e3; }
    left = Math.max(0, rem);
  }
  return { i, left, run };
}
// Level 5 is the fifth level that isn't a break.
const levelNo = (L, i) => L.slice(0, i + 1).filter((l) => !l.brk).length;
// The index of the last level late registration's open through (-1: it closes at the start).
function lateIdx(T) {
  let n = 0;
  for (let i = 0; i < T.levels.length; i++) if (!T.levels[i].brk && ++n === T.late) return i;
  return T.late > 0 ? T.levels.length - 1 : -1;
}
const lateOpen = (T, now) => !T.cancelled && !T.ended && (!T.started || clockAt(T, now).i <= lateIdx(T));
const regOpen = (T, now) => T.open && lateOpen(T, now);

// ---------- payouts ----------
// About the top 15%: 1 paid under 4 entrants, 2 under 10, then 3 to 10 places.
const PCT = { 1: [100], 2: [65, 35], 3: [50, 30, 20], 4: [45, 27, 17, 11], 5: [40, 25, 16, 11, 8], 6: [37, 23, 15, 11, 8, 6],
  7: [35, 22, 14, 10, 8, 6, 5], 8: [33, 21, 14, 10, 7, 6, 5, 4], 9: [32, 20, 13, 10, 7, 6, 4, 4, 4], 10: [30, 19, 12, 9, 7, 6, 5, 4, 4, 4] };
export const paidPlaces = (n) => (n < 1 ? 0 : n < 4 ? 1 : n < 10 ? 2 : Math.min(10, Math.max(3, Math.ceil(n * 0.15))));
// → [{ place, pct, cents }]: whole $5s once the pool's $100 or more (else whole dollars), what rounding leaves to 1st.
export function payouts(n, buyin) {
  const pool = n * buyin, k = paidPlaces(n);
  if (!k || !pool) return [];
  const step = pool >= 10000 ? 500 : 100;
  const list = PCT[k].map((pct, i) => ({ place: i + 1, pct, cents: Math.round((pool * pct) / 100 / step) * step }));
  list[0].cents += pool - list.reduce((a, x) => a + x.cents, 0);
  return list;
}

// Pay a full table twice and two full tables four places. Round to $10 at the usual buy-in.
export function seriesPrizes(n, buyin) {
  if (!n || !buyin) return [];
  const pool = n * buyin, step = pool >= 40000 ? 1000 : pool >= 10000 ? 500 : 1;
  const shares = n <= 4 ? [100] : n <= 8 ? [70,30] : n < 16 ? [50,30,20] : [40,30,20,10];
  const prizes = shares.map((pct,i) => ({ place:i+1, pct, cents:Math.round(pool * pct / 100 / step) * step }));
  prizes[0].cents += pool - prizes.reduce((a,p) => a + p.cents, 0);
  return prizes;
}

// Conditional finish probabilities for the remaining prizes, rounded by largest remainder.
export function chop(stacks, prizes) {
  if (!prizes.length) return stacks.map(() => 0);
  const amounts = stacks.map(() => 0), pool = prizes.reduce((x,y) => x+y, 0);
  function visit(ids, total, depth, probability) {
    for (const i of ids) {
      const p = probability * stacks[i] / total;
      amounts[i] += p * prizes[depth];
      if (depth+1 < prizes.length) visit(ids.filter(j => j !== i), total-stacks[i], depth+1, p);
    }
  }
  visit(stacks.map((_,i) => i), stacks.reduce((a,b) => a+b), 0, 1);
  const rounded = amounts.map(Math.floor), left = pool - rounded.reduce((a,b) => a+b,0);
  amounts.map((x,i) => ({i,rem:x-rounded[i]})).sort((a,b) => b.rem-a.rem).slice(0,left).forEach(({i}) => rounded[i]++);
  return rounded;
}

// ---------- seats ----------
const rand = (n) => crypto.getRandomValues(new Uint32Array(1))[0] % n;
const shuffle = (a) => { a = [...a]; for (let i = a.length - 1; i > 0; i--) { const j = rand(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const live = (T) => T.entries.filter((e) => e.st === "in");
const alive = (T) => live(T).filter((e) => e.paid && !e.bust);
const seated = (T) => alive(T).filter((e) => e.tb);
function tableCounts(T) {
  const m = new Map(T.tables.map((t) => [t, 0]));
  for (const e of seated(T)) m.set(e.tb, (m.get(e.tb) || 0) + 1);
  return m;
}
function openSeat(T, tb) {
  const taken = new Set(seated(T).filter((e) => e.tb === tb).map((e) => e.seat)), free = [];
  for (let s = 1; s <= T.seats; s++) if (!taken.has(s)) free.push(s);
  return free.length ? free[rand(free.length)] : null;
}
// The table with the fewest players (a new one when they're all full), at a random open seat.
function seatOne(T, e) {
  const c = tableCounts(T);
  let best = null;
  for (const [tb, n] of c) if (n < T.seats && (best === null || n < c.get(best))) best = tb;
  if (best === null) { best = Math.max(0, ...T.tables) + 1; T.tables.push(best); }
  e.tb = best;
  e.seat = openSeat(T, best);
}
// Everyone paid and here, dealt out at random: as few tables as fit them, sizes a player apart at most.
function draw(T) {
  const ps = shuffle(alive(T).filter((e) => e.here));
  for (const e of T.entries) if (!e.bust) { delete e.tb; delete e.seat; }
  const k = Math.max(1, Math.ceil(ps.length / T.seats));
  T.tables = Array.from({ length: k }, (_, i) => i + 1);
  const per = T.tables.map(() => []);
  ps.forEach((e, i) => per[i % k].push(e));
  per.forEach((list, t) => {
    const seats = shuffle(Array.from({ length: T.seats }, (_, s) => s + 1));
    list.forEach((e, j) => { e.tb = t + 1; e.seat = seats[j]; });
  });
  T.drawn = Date.now();
  T.final = k === 1 && T.started > 0;
}
// What the tables need next, for the director: the final table, a table to break, or one player to move.
function advice(T) {
  if (!T.drawn || T.ended || T.tables.length < 2) return null;
  const c = tableCounts(T), n = [...c.values()].reduce((a, b) => a + b, 0);
  if (n <= T.seats) return { final: true, n };
  if (n <= T.seats * (T.tables.length - 1)) {
    const tb = [...c].sort((a, b) => a[1] - b[1] || b[0] - a[0])[0][0];
    return { brk: tb, n: c.get(tb) };
  }
  const sorted = [...c].sort((a, b) => a[1] - b[1] || a[0] - b[0]), [lo, loN] = sorted[0], [hi, hiN] = sorted.at(-1);
  return hiN - loN >= 2 ? { move: { from: hi, to: lo, fromN: hiN, toN: loN } } : null;
}
// Places: the last one standing is 1st, and everyone else by when they busted, latest first. Worked out each time,
// so undoing a bust or a late entrant keeps them right.
function places(T) {
  const a = alive(T), out = live(T).filter((e) => e.paid && e.bust).sort((x, y) => y.bust - x.bust), m = new Map();
  out.forEach((e, i) => m.set(e.id, a.length + i + 1));
  if (T.ended && a.length === 1) m.set(a[0].id, 1);
  return m;
}

// ---------- email ----------
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (c) => "$" + (c / 100).toLocaleString("en-US", { maximumFractionDigits: c % 100 ? 2 : 0, minimumFractionDigits: c % 100 ? 2 : 0 });
const dayLong = (d) => new Date(d + "T12:00Z").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
const fmtTime = (t) => { const [h, m] = t.split(":").map(Number); return (h % 12 || 12) + (m ? ":" + String(m).padStart(2, "0") : "") + (h < 12 ? "am" : "pm"); };
const when = (T) => (T.date ? `${dayLong(T.date)} at ${fmtTime(T.start)}` : "Date to be announced");
// A Google Calendar link: 5 hours from the start, in the group's time zone.
function calLink(T, site) {
  if (!T.date) return "";
  const [h, m] = T.start.split(":").map(Number), d = T.date.replace(/-/g, "");
  const end = new Date(Date.UTC(+T.date.slice(0, 4), +T.date.slice(5, 7) - 1, +T.date.slice(8), h + 5, m));
  const e = end.toISOString().slice(0, 10).replace(/-/g, "") + "T" + String(end.getUTCHours()).padStart(2, "0") + String(m).padStart(2, "0") + "00";
  const q = new URLSearchParams({ action: "TEMPLATE", text: `${site.name} ${T.name}`, dates: `${d}T${String(h).padStart(2, "0")}${String(m).padStart(2, "0")}00/${e}`,
    ctz: site.tz, details: `${money(T.buyin)} at the door. Rules: ${tUrl(site, "/rules")}`, ...(T.place ? { location: T.place } : {}) });
  return "https://calendar.google.com/calendar/render?" + q;
}
// One plain look for every email: the site's type, a red-and-green rule, the message, a quiet footer.
function letter(T, site, { title, lines, code, button }) {
  const p = (l) => `<p style="margin:0 0 14px;font-size:16px;line-height:1.5;color:#111">${l}</p>`;
  return `<!doctype html><html><body style="margin:0;background:#f4f4f5;padding:24px 12px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Roboto,sans-serif">
<div style="max-width:480px;margin:0 auto;background:#fff;border-radius:18px;overflow:hidden">
<div style="height:6px;background:repeating-linear-gradient(90deg,#c8102e 0 24px,#0f7a3d 24px 48px)"></div>
<div style="padding:26px 26px 10px">
<div style="font-size:13px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#8a8a8e;margin-bottom:6px">${esc(site.name)} · ${esc(T.name)}</div>
<h1 style="font-size:24px;line-height:1.25;margin:0 0 16px;color:#111">${title}</h1>
${code ? `<div style="font-size:40px;font-weight:700;letter-spacing:.18em;font-variant-numeric:tabular-nums;background:#f4f4f5;border-radius:14px;padding:16px 0;text-align:center;margin:0 0 18px;color:#111">${code}</div>` : ""}
${lines.map(p).join("\n")}
${button ? `<p style="margin:6px 0 20px"><a href="${esc(button.href)}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;font-weight:600;border-radius:14px;padding:13px 20px">${esc(button.label)}</a></p>` : ""}
</div>
<div style="padding:14px 26px 22px;border-top:1px solid #ececee;font-size:13px;line-height:1.5;color:#8a8a8e">
<a href="${esc(tUrl(site))}" style="color:#8a8a8e">${esc(tHost(site))}</a> · <a href="${esc(tUrl(site, "/rules"))}" style="color:#8a8a8e">Official rules</a><br>Questions? Reply to this email or ask in the group chat.
</div></div></body></html>`;
}
const textOf = (lines) => lines.map((l) => l.replace(/<br\s*\/?>/g, "\n").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")).join("\n\n");
const details = (T) => [
  `<b>When:</b> ${esc(when(T))}${T.place ? `<br><b>Where:</b> ${esc(T.place)}` : ""}<br><b>Buy-in:</b> ${money(T.buyin)}, paid at the door (cash or Venmo)`,
  `No-limit Hold'em freezeout: ${T.stack.toLocaleString("en-US")} chips, ${T.levels[0].min}-minute levels.`,
];

// ---------- the Durable Object ----------
export class Tourney extends DurableObject {
  async #load() { return (await this.ctx.storage.get("t")) || fresh(); }
  async #save(T) {
    T.rev = (T.rev || 0) + 1;
    if (T.series) await this.ctx.storage.put({ ["event:"+T.id]:T, ["summary:"+T.id]:summary(T) });
    else await this.ctx.storage.put("t", T);
  }
  async #event(id) {
    const was = (await this.ctx.storage.get("event:"+id)) || (id === "freezeout" ? turbo(id, this.sname) : null), T = named(was, this.sname, this.env);
    if (T && T.cap > was.cap) await this.#promote(T); // whoever was waiting for a seat has one now
    return T;
  }
  // What the tournament at this address is saved as, or null.
  async #idAt(at) {
    if (FIRST_WAS.includes(at) || at === slugOf({id:"freezeout"}, this.sname)) return "freezeout";
    if (/^t-[a-f0-9]{12}$/.test(at)) return at;
    for (const t of (await this.ctx.storage.list({prefix:"summary:"})).values()) if (t.slug === at) return t.id;
    return null;
  }
  // Serialize read-modify-write across awaits, including the last seat and a simultaneous withdrawal.
  #pending = Promise.resolve();
  series(op, body, who, id) {
    const task = this.#pending.then(() => this.#series(op, body, who, id));
    this.#pending = task.catch(() => {});
    return task;
  }
  async #series(op, body, who, id) {
    const fail = (error, status = 400) => ({ status, body:{error} });
    this.sname = who.site?.name;
    if (op === "list") {
      const rows = await this.ctx.storage.list({prefix:"summary:"});
      if (!rows.has("summary:freezeout")) rows.set("summary:freezeout",summary(turbo("freezeout", this.sname)));
      const events = Array.from(rows.values(), ({winner,...t}) => named(who.signed ? {...t,winner} : t, this.sname, this.env));
      // What a card on the site needs for the ones still ahead: whether you can sign up, first prize, and (signed in) who's in and your own spot.
      for (const t of events) {
        if (t.ended || t.cancelled) continue;
        const T = await this.#event(t.id), L = live(T), W = T.entries.filter(e => e.st === "wait").sort((a,b) => a.at - b.at);
        t.regOpen = regOpen(T, Date.now()); t.count = L.length; t.wait = W.length; t.usual = usual(T, this.env);
        t.top = seriesPrizes(T.started ? L.filter(e => e.paid).length : T.cap || 16, T.buyin)[0]?.cents || 0;
        if (!who.signed) continue;
        t.names = L.map(e => e.name);
        const me = await this.#me(T, {...who, reg:""});
        if (me && me.st !== "out") t.me = {st:me.st, ...(me.st === "wait" ? {pos:W.indexOf(me)+1} : {}), ...(me.paid ? {paid:true} : {})};
      }
      const next = Math.max(...events.map(t => classicNo(t.name))) + 1;
      for (const t of events) { t.id = slugOf(t, this.sname); delete t.slug; } // the page knows each by its address
      events.sort((a,b) => Number(!!b.started)-Number(!!a.started) || (a.date||"9999").localeCompare(b.date||"9999") || a.start.localeCompare(b.start));
      return {status:200,body:{events,admin:!!who.admin,signed:!!who.signed,...(who.admin ? {next:classic(next, this.sname)} : {})}};
    }
    if (op === "create") {
      if (!who.admin) return fail("Only admins can schedule tournaments",403);
      if (!(body?.date === "" || validDate(body?.date)) || typeof body.key !== "string" || !/^[a-f0-9]{12}$/.test(body.key)) return fail("Choose a date");
      const key = "t-"+body.key;
      let T = await this.#event(key);
      if (!T) {
        T = turbo(key, this.sname);
        const err = await this.#set(T, {date:body.date, name:body.name, place:body.place, open:body.open, start:body.start, cap:body.cap, buyin:body.buyin}, Date.now());
        if (err) return fail(err.error);
        const base = slugify(T.name) || "tournament", taken = async (s) => s === "results" || /^t-[a-f0-9]{12}$/.test(s) || !!await this.#idAt(s);
        T.slug = base;
        for (let n = 2; await taken(T.slug); n++) T.slug = `${base}-${n}`;
        await this.#save(T);
      }
      return {status:200,body:{id:slugOf(T, this.sname)}};
    }
    const at = await this.#idAt(id), T = at && await this.#event(at);
    if (!T) return fail("Tournament not found",404);
    if (!["get","join","leave","run"].includes(op)) return fail("Not found",404);
    if (op === "run" && ["test","email"].includes(body?.op)) return fail("Email is disabled");
    const out = await this.api(op, body, {...who, reg:"", site:{...who.site,from:""}}, T);
    if (out.body?.t) out.body.t.id = id; // as it was asked for
    return out;
  }
  #replyTo(T) { return T.replyTo || this.env.REPLY_TO || ""; }
  // The site's details for this call. The cron has no request to take the site's address from, so the last one seen
  // is kept for it.
  async #siteIs(site) {
    this.site = { name: "Poker", school: "", emailDomain: "", tz: "UTC", url: "", from: "", ...(site || {}) };
    if (this.site.url) { if ((await this.ctx.storage.get("url")) !== this.site.url) await this.ctx.storage.put("url", this.site.url); }
    else this.site.url = (await this.ctx.storage.get("url")) || "";
  }
  // Email works on a site with Cloudflare Email Sending (env.EMAIL) and an address to send from (EMAIL_FROM).
  #mailOn() { return !!this.env.EMAIL && !!this.site?.from; }
  async #mail(T, to, { subject, ...body }) {
    if (!this.#mailOn()) return { error: "Email isn't set up" };
    const site = this.site;
    try {
      const reply = this.#replyTo(T);
      await this.env.EMAIL.send({ from: { email: site.from, name: site.name }, to, subject, html: letter(T, site, body), text: textOf([...(body.code ? [`Your code: ${body.code}`] : []), ...body.lines, ...(body.button ? [`${body.button.label}: ${body.button.href}`] : [])]) + `\n\n${tUrl(site)}`, ...(reply ? { replyTo: reply } : {}) });
      return { ok: true };
    } catch (e) {
      console.error("tournament email", e?.code, e?.message);
      return { error: e?.code === "E_DAILY_LIMIT_EXCEEDED" ? "Too many emails today. Try again tomorrow" : "Couldn't send the email. Try again" };
    }
  }
  #mailIn(T, e) {
    return this.#mail(T, e.email, {
      subject: `You're registered: ${this.site.name} ${T.name}`, title: "You're registered",
      lines: [`Hi ${esc(e.name.split(" ")[0])}, you're in the ${esc(this.site.name)} ${esc(T.name)}.`, ...details(T), "Can't make it? Withdraw from the tournament page so someone else can have your seat."],
      button: { label: T.date ? "Add to Google Calendar" : "See the tournament", href: calLink(T, this.site) || tUrl(this.site) },
    });
  }
  #mailWait(T, e, pos) {
    return this.#mail(T, e.email, {
      subject: `You're on the waitlist: ${this.site.name} ${T.name}`, title: `You're #${pos} on the waitlist`,
      lines: [`Hi ${esc(e.name.split(" ")[0])}, the ${esc(T.name)} is full for now, so you're on the waitlist. If a spot opens, you'll get an email.`, ...details(T)],
      button: { label: "See the tournament", href: tUrl(this.site) },
    });
  }
  // Whoever's first on the waitlist gets any spot that's opened (fewer in than the cap), and an email.
  async #promote(T) {
    const out = [];
    while ((T.cap || T.series) && (!T.series || !T.started || lateOpen(T,Date.now()))) {
      const n = live(T).length, next = T.entries.filter((e) => e.st === "wait").sort((a, b) => a.at - b.at)[0];
      if (!next || (T.cap && n >= T.cap)) break;
      next.st = "in";
      out.push(next);
    }
    for (const e of out) if (e.email) await this.#mail(T, e.email, {
      subject: `A spot opened: you're in the ${this.site.name} ${T.name}`, title: "A spot opened up: you're in",
      lines: [`Hi ${esc(e.name.split(" ")[0])}, someone withdrew, so you're off the waitlist and registered.`, ...details(T)],
      button: { label: T.date ? "Add to Google Calendar" : "See the tournament", href: calLink(T, this.site) || tUrl(this.site) },
    });
  }

  // The one way in from the worker: op, its body, and who's asking:
  // { acct: a signed-in account's name, signed: signed in to the site at all, admin: Admin on (and whose), reg: tp_reg, ip,
  //   site: the site's details (see the top) }.
  // → { status, body, reg?: a new tp_reg token, or "" to clear it }
  async api(op, body, who, event = null) {
    await this.#siteIs(who.site);
    const T = event || await this.#load(), now = Date.now();
    const me = await this.#me(T, who);
    const dir = !!who.admin || (!!who.acct && T.directors.some((d) => d.toLowerCase() === who.acct.toLowerCase()));
    const ok = (extra = {}) => ({ status: 200, body: this.#view(T, who, me, dir, now), ...extra });
    const no = (error, status = 400) => ({ status, body: { error } });
    body = body && typeof body === "object" ? body : {};

    if (op === "get") return ok();

    if (op === "code") {
      const email = String(body.email || "").trim().toLowerCase(), name = String(body.name || "").trim().replace(/\s+/g, " ");
      if (!this.#mailOn()) return no("This site registers without email: sign in to the site, then register");
      if (!schoolEmail(this.site, email) || email.length > 100) return no(emailAsk(this.site));
      const had = T.entries.find((e) => e.email === email && e.st !== "out");
      if (!had) {
        if (!regOpen(T, now)) return no(T.open ? "Online registration has closed. Ask the director at the door" : "Registration isn't open yet");
        if (name.length < 3 || name.length > 40 || !/\p{L}.*\s.*\p{L}/u.test(name) || /[@<>]/.test(name)) return no("Enter your first and last name");
      }
      const v = (await this.ctx.storage.get("v:" + email)) || { sends: [] };
      v.sends = (v.sends || []).filter((t) => now - t < 3600e3);
      if (v.sends.length && now - v.sends.at(-1) < RESEND_MS) return no("A code's on its way. Wait half a minute to send another", 429);
      if (v.sends.length >= PER_EMAIL_HOUR) return no("That's a lot of codes. Try again in an hour", 429);
      const ipKey = "ip:" + (who.ip || "?"), ips = ((await this.ctx.storage.get(ipKey)) || []).filter((t) => now - t < 3600e3);
      if (ips.length >= PER_IP_HOUR) return no("Too many codes from here. Try again in an hour", 429);
      const dayKey = "day:" + new Date(now).toISOString().slice(0, 10), day = (await this.ctx.storage.get(dayKey)) || 0;
      if (day >= PER_DAY) return no("Too many codes today. Try again tomorrow", 429);
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1e6).padStart(6, "0");
      const sent = await this.#mail(T, email, {
        subject: `${code} is your ${this.site.name} code`, title: had ? "Your code to see your registration" : "Your code to register", code,
        lines: [`Enter it on <a href="${esc(tUrl(this.site))}" style="color:#111">${esc(tHost(this.site))}</a> to ${had ? "see your registration" : `finish registering for the ${esc(T.name)}`}. It works for 15 minutes.`,
          "Didn't ask for this? You can ignore this email."],
      });
      if (sent.error) return no(sent.error, 502);
      await this.ctx.storage.put({ ["v:" + email]: { h: await this.#hash(email, code), name: had?.name || name, exp: now + CODE_MS, tries: 0, sends: [...v.sends, now] },
        [ipKey]: [...ips, now], [dayKey]: day + 1 });
      return { status: 200, body: { sent: true, email, known: !!had } };
    }

    if (op === "verify") {
      const email = String(body.email || "").trim().toLowerCase(), code = String(body.code || "").replace(/\D/g, "");
      const v = await this.ctx.storage.get("v:" + email);
      if (!v || !v.h || v.exp < now) return no("That code has expired. Send a new one");
      if (v.tries >= CODE_TRIES) return no("Too many tries. Send a new code", 429);
      if ((await this.#hash(email, code)) !== v.h) {
        v.tries++;
        await this.ctx.storage.put("v:" + email, v);
        return no(v.tries >= CODE_TRIES ? "Too many tries. Send a new code" : "That code isn't right");
      }
      await this.ctx.storage.put("v:" + email, { sends: v.sends });
      let e = T.entries.find((x) => x.email === email && x.st !== "out"), isNew = false;
      if (!e) {
        if (!regOpen(T, now)) return no("Registration has closed");
        const back = T.entries.find((x) => x.email === email);
        const full = T.cap && live(T).length >= T.cap;
        if (back) { e = back; e.st = full ? "wait" : "in"; e.at = now; e.name = v.name || e.name; }
        else { e = { id: crypto.randomUUID().slice(0, 8), name: v.name, email, at: now, st: full ? "wait" : "in" }; T.entries.push(e); }
        isNew = true;
      }
      if (who.acct && !e.acct) e.acct = who.acct;
      await this.#save(T);
      const token = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
      await this.ctx.storage.put("r:" + token, { id: e.id, at: now });
      if (who.reg) await this.ctx.storage.delete("r:" + who.reg);
      if (isNew) {
        if (e.st === "in") await this.#mailIn(T, e);
        else await this.#mailWait(T, e, T.entries.filter((x) => x.st === "wait" && x.at <= e.at).length);
      }
      return { status: 200, body: this.#view(T, { ...who, reg: token }, e, dir, now), reg: token };
    }

    // A site without email: the signed-in member registers as their account, no code.
    if (op === "join") {
      if (this.#mailOn()) return no("Register with your email");
      if (!who.acct) return no("Sign in to the site to register", 401);
      if (me && me.st !== "out") return ok();
      if (!regOpen(T, now)) return no(T.open ? "Online registration has closed. Ask the director at the door" : "Registration isn't open yet");
      const lc = who.acct.toLowerCase(), full = T.cap && live(T).length >= T.cap;
      let e = T.entries.find((x) => x.acct?.toLowerCase() === lc);
      if (T.series && T.entries.some(x => x !== e && x.st !== "out" && x.name.toLowerCase() === lc)) return no("Already on the list. See the host.");
      if (e) Object.assign(e, { st: full ? "wait" : "in", at: now, name: who.acct });
      else T.entries.push((e = { id: crypto.randomUUID().slice(0, 8), name: who.acct, email: "", acct: who.acct, at: now, st: full ? "wait" : "in" }));
      await this.#save(T);
      return { status: 200, body: this.#view(T, who, e, dir, now) };
    }

    if (op === "leave") {
      if (T.series && T.ended) return no("This tournament is over");
      if (!me || me.st === "out") return no("You're not registered");
      if (T.started && me.st === "in") return no("The tournament's started. Tell the director");
      if (me.paid) return no("You've paid already. See the director");
      me.st = "out";
      delete me.here;
      await this.#promote(T);
      await this.#save(T);
      return ok();
    }

    if (op === "forget") {
      if (who.reg) await this.ctx.storage.delete("r:" + who.reg);
      return { status: 200, body: this.#view(T, { ...who, reg: "" }, null, dir, now), reg: "" };
    }

    if (op !== "run") return no("Not found", 404);
    if (!dir) return no(who.acct || who.signed ? "Only the tournament directors can do that" : "Sign in as a director", 403);
    const out = await this.#run(T, body, who, now);
    if (out?.error) return no(out.error, out.status || 400);
    await this.#save(T);
    return ok(out?.note ? { body: { ...this.#view(T, who, me, dir, now), note: out.note } } : {});
  }

  async #run(T, b, who, now) {
    const find = (id) => T.entries.find((e) => e.id === id);
    const e = typeof b.id === "string" ? find(b.id) : null;
    if (T.series) {
      if (T.ended && !(T.chopped ? b.op === "undoChop" : b.op === "unbust")) return {error:"Results are final. Undo the finish first."};
      if (T.cancelled && b.op !== "cancel") return {error:"This tournament is cancelled"};
      if (T.started && ["restore","remove","checkin","walkin"].includes(b.op) && !lateOpen(T,now)) return {error:"The field is locked"};
      if (T.started && b.op === "set" && b.late !== undefined && b.late !== T.late) return {error:"Registration is locked"};
      if (b.op === "cancel") {
        if (T.started || alive(T).length || typeof b.cancel !== "boolean") return {error:"Refund checked-in players before cancelling"};
        T.cancelled = b.cancel;
        return;
      }
      if (b.op === "chop") {
        const players = alive(T), paid = live(T).filter(x => x.paid).length;
        if (!T.started || players.length < 2 || players.length > 16) return {error:"Split requires 2–16 players still in"};
        const stacks = players.map(x => b.stacks?.[x.id]);
        if (!stacks.every(x => Number.isSafeInteger(x) && x > 0) || stacks.reduce((a,b) => a+b,0) !== paid*T.stack)
          return {error:"Count all the chips in play again"};
        const pots = seriesPrizes(paid,T.buyin), shares = chop(stacks,pots.slice(0,players.length).map(x=>x.cents));
        players.forEach((x,i) => { x.finishChips=stacks[i]; x.share=shares[i]; });
        players.sort((a,b) => b.finishChips-a.finishChips);
        const last = Math.max(now,...T.entries.map(x=>x.bust||0));
        players.slice(1).forEach((x,i) => { x.bust = last+players.length-i; });
        T.chopped = true; T.ended = now;
        T.clock = {...clockAt(T,now),at:now,run:false};
        return {note:"Split saved"};
      }
      if (b.op === "undoChop" && T.chopped) {
        for (const x of T.entries) if (x.finishChips) { delete x.bust; delete x.finishChips; delete x.share; }
        T.ended = 0; delete T.chopped;
        return;
      }
      if (b.op === "bust" && !T.started) return {error:"Start the clock first"};
      if (b.op === "clock" && b.act === "start" && !T.started && (alive(T).length < 2 || seated(T).length !== alive(T).length))
        return {error:"Check in at least two players and draw seats first"};
      if (b.op === "checkin" && e?.st === "wait") return {error:"Release a seat first. The waitlist moves automatically."};
      if (b.op === "walkin") {
        if (T.cap && live(T).length >= T.cap) return {error:"Full. Release a seat first."};
        if (T.entries.some(x => x.st !== "out" && x.name.toLowerCase() === String(b.name).trim().replace(/\s+/g," ").toLowerCase()))
          return {error:"Already on the list. Check them in instead."};
        b.email = "";
      }
    }
    switch (b.op) {
      case "set": return this.#set(T, b, now);
      case "directors": {
        if (!who.admin) return { error: "Only an admin can change the directors", status: 403 };
        if (!Array.isArray(b.names) || b.names.length > 20 || !b.names.every((n) => typeof n === "string" && n.trim() && n.length <= 40)) return { error: "Bad list" };
        T.directors = [...new Set(b.names.map((n) => n.trim().replace(/\s+/g, " ")))];
        return;
      }
      case "checkin": {
        if (!e || e.st === "out") return { error: "They're not registered" };
        if (e.bust && (b.paid === false || b.here === false)) return { error: "Undo their bust first" };
        if (e.st === "wait" && (b.paid || b.here)) e.st = "in"; // the director lets them in off the waitlist
        if (b.paid === true) e.paid ||= now; else if (b.paid === false) delete e.paid;
        if (b.here === true) e.here ||= now; else if (b.here === false) delete e.here;
        if (!e.paid || !e.here) { delete e.tb; delete e.seat; }
        else if (T.drawn && !e.tb) { seatOne(T, e); return { note: `${e.name}: Table ${e.tb}, Seat ${e.seat}` }; }
        return;
      }
      case "walkin": {
        const name = String(b.name || "").trim().replace(/\s+/g, " "), email = String(b.email || "").trim().toLowerCase();
        if (name.length < 2 || name.length > 40 || /[@<>]/.test(name)) return { error: "Enter their name" };
        if (email && (!EMAILISH.test(email) || email.length > 100)) return { error: "That email doesn't look right" };
        if (email && T.entries.some((x) => x.email === email && x.st !== "out")) return { error: "That email's registered already: check them in instead" };
        if (!lateOpen(T, now)) return { error: "Late registration has closed" };
        const w = { id: crypto.randomUUID().slice(0, 8), name, email, at: now, st: "in", walk: true, paid: now, here: now };
        T.entries.push(w);
        if (T.drawn) { seatOne(T, w); return { note: `${w.name}: Table ${w.tb}, Seat ${w.seat}` }; }
        return;
      }
      case "remove": {
        if (!e || e.st === "out") return { error: "They're not registered" };
        if (e.paid) return { error: "They've paid: mark them not paid first (and give their money back)" };
        e.st = "out"; delete e.here; delete e.tb; delete e.seat;
        await this.#promote(T);
        return;
      }
      case "restore": {
        if (!e || e.st !== "out") return { error: "They're registered already" };
        e.at = now; e.st = T.cap && live(T).length >= T.cap ? "wait" : "in";
        return;
      }
      case "draw": {
        if (T.started && T.drawn) return { error: "Seats are drawn already: seat late arrivals one at a time" };
        if (!alive(T).some((x) => x.here)) return { error: "Check people in first" };
        draw(T);
        return;
      }
      case "seat": {
        if (!e || e.st !== "in" || !e.paid || e.bust) return { error: "Check them in first" };
        if (!e.here) e.here = now;
        seatOne(T, e);
        return { note: `${e.name}: Table ${e.tb}, Seat ${e.seat}` };
      }
      case "move": {
        if (!e || !e.tb || e.bust) return { error: "They're not at a table" };
        const tb = Number(b.tb);
        if (!T.tables.includes(tb) || tb === e.tb) return { error: "Pick another table" };
        const seat = openSeat(T, tb);
        if (!seat) return { error: `Table ${tb} is full` };
        e.tb = tb; e.seat = seat;
        return { note: `${e.name} → Table ${tb}, Seat ${seat}` };
      }
      case "breakTable": {
        const tb = Number(b.tb);
        if (!T.tables.includes(tb) || T.tables.length < 2) return { error: "There's no table to break" };
        const ps = shuffle(seated(T).filter((x) => x.tb === tb)), room = [...tableCounts(T)].filter(([t]) => t !== tb).reduce((a, [, n]) => a + T.seats - n, 0);
        if (ps.length > room) return { error: "There aren't enough open seats at the other tables" };
        T.tables = T.tables.filter((t) => t !== tb);
        for (const p of ps) seatOne(T, p);
        return { note: `Table ${tb} broken: ${ps.map((p) => `${p.name} → ${p.tb}·${p.seat}`).join(", ")}` };
      }
      case "final": {
        const ps = shuffle(seated(T));
        if (ps.length > T.seats) return { error: `${ps.length} left: more than one table's ${T.seats} seats` };
        const seats = shuffle(Array.from({ length: T.seats }, (_, s) => s + 1));
        ps.forEach((p, i) => { p.tb = 1; p.seat = seats[i]; });
        T.tables = [1];
        T.final = true;
        return { note: "Final table drawn" };
      }
      case "bust": {
        if (!e || e.st !== "in" || !e.paid || e.bust) return { error: "They're not playing" };
        if (alive(T).length < 2) return { error: "They're the last one standing" };
        e.bust = Math.max(now, ...T.entries.map((x) => (x.bust || 0) + 1)); // strictly after the last bust, so places never tie
        if (T.started && alive(T).length === 1) {
          T.ended = now;
          const c = clockAt(T, now);
          T.clock = { i: c.i, run: false, at: now, left: c.left };
          return { note: `${alive(T)[0].name} wins!` };
        }
        return { note: `${e.name} is out in ${ordinal(places(T).get(e.id))}` };
      }
      case "unbust": {
        if (!e || !e.bust) return { error: "They're not out" };
        delete e.bust;
        T.ended = 0;
        if (e.tb && seated(T).some((x) => x !== e && x.tb === e.tb && x.seat === e.seat)) { delete e.tb; delete e.seat; if (T.drawn) seatOne(T, e); }
        if (e.tb && !T.tables.includes(e.tb)) { delete e.tb; delete e.seat; if (T.drawn) seatOne(T, e); }
        return e.tb ? { note: `${e.name} is back: Table ${e.tb}, Seat ${e.seat}` } : undefined;
      }
      case "clock": return this.#clock(T, b, now);
      case "email": {
        const subject = String(b.subject || "").trim(), message = String(b.message || "").trim();
        if (!subject || subject.length > 120) return { error: "Give it a subject" };
        if (!message || message.length > 4000) return { error: "Write a message" };
        const to = T.entries.filter((x) => x.email && (b.to === "all" ? x.st !== "out" : x.st === (b.to === "wait" ? "wait" : "in")));
        if (!to.length) return { error: "Nobody to send it to" };
        let sent = 0, failed = 0;
        for (const x of to) {
          const r = await this.#mail(T, x.email, { subject, title: esc(subject), lines: message.split(/\n{2,}/).map((p) => esc(p).replace(/\n/g, "<br>")), button: { label: "See the tournament", href: tUrl(this.site) } });
          if (r.ok) sent++; else failed++;
        }
        return { note: `Sent to ${sent}${failed ? `; ${failed} didn't send` : ""}` };
      }
      case "test": {
        const to = this.#replyTo(T);
        if (!to) return { error: "Set where replies go first" };
        const r = await this.#mail(T, to, { subject: `Test: ${this.site.name} ${T.name}`, title: "Email works", lines: ["This is a test from the tournament page. Registration codes and confirmations come from this address, and replies come to you."] });
        return r.error ? { error: r.error, status: 502 } : { note: `Test email sent to ${to}` };
      }
    }
    return { error: "Unknown action" };
  }

  #clock(T, b, now) {
    const L = T.levels, c = clockAt(T, now), full = (i) => L[i].min * 60e3;
    switch (b.act) {
      case "start":
        if (T.ended) return { error: "The tournament's over" };
        if (!T.started) { T.started = now; if (T.series && T.tables.length === 1) T.final = true; }
        T.clock = { i: c.i, run: true, at: now, left: c.left > 0 ? c.left : full(c.i) };
        return;
      case "pause": T.clock = { i: c.i, run: false, at: now, left: c.left }; return;
      case "next": if (c.i >= L.length - 1) return { error: "That's the last level" }; T.clock = { i: c.i + 1, run: c.run, at: now, left: full(c.i + 1) }; return;
      case "prev": { const i = Math.max(0, c.i - 1); T.clock = { i, run: c.run, at: now, left: full(i) }; return; }
      case "restart": T.clock = { i: c.i, run: c.run, at: now, left: full(c.i) }; return;
      case "adjust": {
        const ms = Number(b.ms);
        if (!Number.isFinite(ms) || Math.abs(ms) > 3600e3) return { error: "Bad time" };
        T.clock = { i: c.i, run: c.run, at: now, left: Math.max(1000, Math.min(c.left + ms, 4 * 3600e3)) };
        return;
      }
    }
    return { error: "Unknown clock action" };
  }

  async #set(T, b, now) {
    const s = (k, max) => (typeof b[k] === "string" ? b[k].trim().replace(/\s+/g, " ").slice(0, max) : undefined);
    const int = (k, lo, hi) => (b[k] === undefined ? undefined : Number.isInteger(b[k]) && b[k] >= lo && b[k] <= hi ? b[k] : NaN);
    const name = s("name", 60), place = s("place", 80);
    const note = typeof b.note === "string" ? b.note.trim().slice(0, 400) : undefined;
    if (name !== undefined) { if (!name) return { error: "Give it a name" }; T.name = name; }
    if (b.date !== undefined) { if (b.date !== "" && !validDate(b.date)) return { error: "Bad date" }; T.date = b.date; }
    if (b.start !== undefined) { if (typeof b.start !== "string" || !TIME.test(b.start)) return { error: "Bad start time" }; T.start = b.start; }
    if (place !== undefined) T.place = place;
    if (note !== undefined) T.note = note;
    if (b.open !== undefined) { if (typeof b.open !== "boolean") return { error: "Bad value" }; T.open = b.open; }
    for (const [k, lo, hi, msg] of [["buyin", 0, 100000, "Buy-in"], ["cap", 0, 500, "Cap"], ["stack", 100, 1e8, "Starting stack"], ["late", 0, 60, "Late registration"], ["seats", 2, 10, "Seats"]]) {
      const v = int(k, lo, hi);
      if (Number.isNaN(v)) return { error: `${msg} doesn't look right` };
      if (v !== undefined) {
        if (T.started && ["buyin", "stack", "seats"].includes(k) && v !== T[k]) return { error: `${msg} can't change once it's started` };
        T[k] = v;
      }
    }
    if (b.replyTo !== undefined) {
      const r = String(b.replyTo).trim().toLowerCase();
      if (r && (!EMAILISH.test(r) || r.length > 100)) return { error: "That email doesn't look right" };
      T.replyTo = r;
    }
    if (b.levels !== undefined) {
      const L = b.levels, okL = (l) => l && (l.brk === true
        ? Number.isInteger(l.min) && l.min >= 1 && l.min <= 60 && (l.note === undefined || (typeof l.note === "string" && l.note.length <= 80))
        : [l.sb, l.bb, l.ante, l.min].every(Number.isInteger) && l.sb >= 0 && l.bb > 0 && l.sb <= l.bb && l.ante >= 0 && l.bb <= 1e9 && l.ante <= 1e9 && l.min >= 1 && l.min <= 120);
      if (!Array.isArray(L) || !L.length || L.length > 60 || !L.every(okL) || L[0].brk) return { error: "The structure doesn't look right" };
      const c = clockAt(T, now);
      T.levels = L.map((l) => (l.brk ? { brk: true, min: l.min, note: (l.note || "").trim() } : { sb: l.sb, bb: l.bb, ante: l.ante, min: l.min }));
      const i = Math.min(c.i, T.levels.length - 1);
      T.clock = { i, run: c.run, at: now, left: Math.min(i === c.i ? c.left : Infinity, T.levels[i].min * 60e3) };
    }
    if (b.chips !== undefined) {
      const C = b.chips;
      if (!Array.isArray(C) || C.length > 8 || !C.every((x) => x && typeof x.c === "string" && x.c.trim() && x.c.length <= 12 && Number.isInteger(x.v) && x.v > 0 && Number.isInteger(x.n) && x.n >= 0 && x.n <= 200)) return { error: "The chips don't look right" };
      T.chips = C.map((x) => ({ c: x.c.trim().toLowerCase(), v: x.v, n: x.n }));
    }
    if (T.series && T.cap && T.cap < live(T).length) return {error:"The cap is below the number registered"};
    if (b.cap !== undefined || b.seats !== undefined) T.sized = true;
    if (b.cap !== undefined) await this.#promote(T);
  }

  async #hash(email, code) {
    const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`tourney|${email}|${code}|${this.env.PIN || ""}`));
    return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  // This browser's registration (its tp_reg), or one made while signed in to the site as this account.
  async #me(T, who) {
    if (who.reg) {
      const r = await this.ctx.storage.get("r:" + who.reg);
      const e = r && T.entries.find((x) => x.id === r.id);
      if (e) return e;
    }
    if (who.acct) {
      const lc = who.acct.toLowerCase();
      return T.entries.find((x) => x.acct?.toLowerCase() === lc && x.st !== "out") || null;
    }
    return null;
  }

  #view(T, who, me, dir, now) {
    const L = live(T), paid = L.filter((e) => e.paid), a = alive(T), pl = places(T);
    const field = T.started || paid.length ? paid.length : L.filter((e) => e.st === "in").length;
    const names = dir || !!who.signed || (!!me && me.st !== "out");
    const ins = T.entries.filter((e) => e.st === "in"), waits = T.entries.filter((e) => e.st === "wait").sort((x, y) => x.at - y.at);
    const pub = (e) => ({ id: e.id, name: e.name, st: e.st, ...(e.tb && !e.bust ? { tb: e.tb, seat: e.seat } : {}), ...(e.bust ? { bust: e.bust } : {}),
      ...(pl.has(e.id) ? { place: pl.get(e.id) } : {}), ...(e.paid ? { paid: e.paid } : {}), ...(e.here ? { here: e.here } : {}),
      ...(e.st === "wait" ? { pos: waits.indexOf(e) + 1 } : {}) });
    const champ = T.ended && a.length === 1 ? a[0] : null;
    const prizes = T.series ? seriesPrizes(field, T.buyin) : payouts(field, T.buyin);
    if (T.chopped) for (const e of paid.filter(x => x.finishChips)) {
      const place = pl.get(e.id);
      prizes[place-1] = {place,cents:e.share};
    }
    return {
      now,
      t: { id: T.id, name: T.name, date: T.date, start: T.start, place: T.place, ...(T.series ? { usual: usual(T, this.env) } : {}), note: T.note, open: T.open, buyin: T.buyin, cap: T.cap,
        stack: T.stack, late: T.late, seats: T.seats, levels: T.levels, chips: T.chips, tables: T.tables, drawn: T.drawn, final: T.final,
        started: T.started, ended: T.ended, clock: T.clock, rev: T.rev },
      regOpen: regOpen(T, now), lateOpen: lateOpen(T, now),
      counts: { in: ins.length, wait: waits.length, paid: paid.length, here: L.filter((e) => e.here).length, alive: a.length, field },
      ...(T.series ? {preview:seriesPrizes(T.cap || 16,T.buyin),cancelled:!!T.cancelled,chopped:!!T.chopped,
        ...(dir ? {defaults:turbo().levels} : {})} : {}),
      payouts: prizes, projected: !T.started && !paid.length,
      ...(me ? { me: { ...pub(me), email: me.email, ...(me.walk ? { walk: true } : {}) } } : {}),
      ...(names ? { entries: T.entries.filter((e) => e.st !== "out" || dir).map((e) => (dir ? { ...pub(e), email: e.email, at: e.at, ...(e.walk ? { walk: true } : {}), ...(e.acct ? { acct: e.acct } : {}) } : pub(e))) } : {}),
      ...(names && champ ? { champ: { name: champ.name, ...(champ.acct ? { acct: champ.acct } : {}) } } : {}),
      role: who.admin ? "admin" : dir ? "director" : null,
      signed: !!who.signed, ...(who.acct ? { acct: who.acct } : {}),
      mail: this.#mailOn(),
      ...(dir ? { directors: T.directors, replyTo: this.#replyTo(T), replyToSet: !!T.replyTo, from: this.site?.from || "", advice: advice(T) } : {}),
    };
  }

  // For the group's Discord bot (GET /api/discord), which shows names as it does for games: every tournament but ones cancelled before anyone saw them
  // and ones long over. Only reads. → [{ id, name, date, start, place?, usual? (where they always are), buyin, cap, seats, stack, regOpen, cancelled, started, ended, chopped, final, in, waiting,
  //   field, alive, out: [{ name, place }], prizes: [{ place, cents, name? }], levels, clock: { i, run, left, at } }]; prizes are a full field's until it starts.
  async discord(site, now = Date.now()) {
    this.sname = site;
    const ids = new Set(["freezeout", ...[...(await this.ctx.storage.list({prefix:"summary:"})).keys()].map((k) => k.slice(8))]), out = [];
    for (const id of ids) {
      const T = await this.#event(id);
      if (!T || (T.ended && now - T.ended > 60 * 864e5)) continue;
      const pl = places(T), name = (place) => T.ended && T.entries.find((e) => pl.get(e.id) === place)?.name, paid = live(T).filter((e) => e.paid);
      const prizes = seriesPrizes(T.started ? paid.length : T.cap || 16, T.buyin);
      if (T.chopped) for (const e of paid) if (e.finishChips) prizes[pl.get(e.id) - 1] = { place: pl.get(e.id), cents: e.share };
      out.push({ id: slugOf(T, site), name: T.name, date: T.date, start: T.start, ...(T.place ? { place: T.place, usual: usual(T, this.env) } : {}), buyin: T.buyin, cap: T.cap, seats: T.seats, stack: T.stack,
        regOpen: regOpen(T, now), cancelled: !!T.cancelled, started: T.started || 0, ended: T.ended || 0, chopped: !!T.chopped, final: !!T.final,
        in: (T.started ? paid : live(T)).map((e) => e.name), waiting: T.entries.filter((e) => e.st === "wait").sort((a, b) => a.at - b.at).map((e) => e.name), field: paid.length, alive: alive(T).length,
        out: [...pl].filter(([, p]) => p > 1 || !T.ended).sort((a, b) => a[1] - b[1]).map(([i, place]) => ({ name: T.entries.find((e) => e.id === i).name, place })),
        prizes: prizes.map((p) => ({ place: p.place, cents: p.cents, ...(name(p.place) ? { name: name(p.place) } : {}) })), levels: T.levels, clock: { ...clockAt(T, now), at: now } });
    }
    return out.sort((a, b) => (a.date || "9999").localeCompare(b.date || "9999") || a.start.localeCompare(b.start));
  }

  // For the link preview in the group chat: what, when and how many, no names.
  async meta(at = "", site = "") {
    if (at) this.sname = site;
    const id = at && await this.#idAt(at);
    if (at && !id) return null;
    const T = id ? await this.#event(id) : await this.#load(), now = Date.now();
    if (!T) return null;
    if (T.cancelled) return {...summary(T), name:T.name+" (cancelled)", slug:slugOf(T, site)};
    return { slug: T.series ? slugOf(T, site) : "", name: T.name, date: T.date, start: T.start, place: T.place, cap: T.cap, buyin: T.buyin, top: T.series ? seriesPrizes(T.cap || 16, T.buyin)[0]?.cents : 0, count: T.entries.filter((e) => e.st === "in").length,
      regOpen: regOpen(T, now), started: T.started, ended: T.ended };
  }

  // The worker's cron, every morning: on the tournament's day, a reminder to everyone registered (once each).
  async cron(date, site) {
    await this.#siteIs(site);
    const T = await this.#load();
    if (!T.date || T.date !== date || T.ended) return 0;
    let n = 0;
    for (const e of T.entries) {
      if (e.st !== "in" || !e.email || e.reminded) continue;
      const r = await this.#mail(T, e.email, {
        subject: `Today: ${this.site.name} ${T.name} at ${fmtTime(T.start)}`, title: `See you tonight at ${fmtTime(T.start)}`,
        lines: [`Hi ${esc(e.name.split(" ")[0])}, the ${esc(T.name)} is today.`, ...details(T), "Bring the buy-in, and get there a little early to check in and find your seat. Can't make it? Withdraw on the tournament page so someone else can have your seat."],
        button: { label: "See the tournament", href: tUrl(this.site) },
      });
      if (r.ok) { e.reminded = Date.now(); n++; }
    }
    if (n) await this.#save(T);
    return n;
  }
}

const ordinal = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th");

// ---------- the worker's side ----------
const tourney = (env, series = false) => env.TOURNEY.get(env.TOURNEY.idFromName(series ? "series" : "christmas"));
const regCookie = (token, url) =>
  `${REG_COOKIE}=${token || ""}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${token ? 31536000 : 0}${new URL(url).protocol === "https:" ? "; Secure" : ""}`;
// h: what the worker knows about whoever's asking: { acct, signed, admin } (see api).
export async function tourneyRoute(req, env, path, h) {
  const op = path.match(/\/api\/t(?:\/(\w+))?$/)?.[1] || "get";
  const id = new URL(req.url).searchParams.get("event");
  const series = id !== null;
  if (series && !/^[a-z0-9][a-z0-9-]{0,79}$/.test(id)) return Response.json({error:"Bad tournament"},{status:404});
  if (series && req.method === "POST" && !req.headers.get("content-type")?.startsWith("application/json")) return Response.json({error:"Expected JSON"},{status:415});
  if ((op === "get" || op === "list") ? req.method !== "GET" : req.method !== "POST") return Response.json({ error: "Method not allowed" }, { status: 405 });
  if (!(series ? ["get","list","create","join","leave","run"] : ["get", "code", "verify", "join", "leave", "forget", "run"]).includes(op)) return Response.json({ error: "Not found" }, { status: 404 });
  let body = {};
  if (req.method === "POST") { try { body = await req.json(); } catch { return Response.json({ error: "Bad JSON" }, { status: 400 }); } }
  const reg = (req.headers.get("cookie") || "").match(new RegExp(`(?:^|;\\s*)${REG_COOKIE}=([0-9a-f]+)`))?.[1] || "";
  const who = { ...(await h(req)), reg, ip: req.headers.get("cf-connecting-ip") || "" };
  const out = series ? await tourney(env,true).series(op,body,who,id) : await tourney(env).api(op, body, who);
  const headers = { "content-type": "application/json", "cache-control": "no-store" };
  if (out.reg !== undefined) headers["set-cookie"] = regCookie(out.reg, req.url);
  return new Response(JSON.stringify(out.body), { status: out.status, headers });
}
export const tourneyCron = (env, date, site) => (env.TOURNEY ? tourney(env).cron(date, site) : 0);
export const tourneyDiscord = (env, site) => tourney(env, true).discord(site);
// The page itself, with a link preview that says when it is and how many are in (never who).
export async function tourneyPage(req, env, html, site) {
  const out = new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
  const path = new URL(req.url).pathname.replace(/\/$/, "");
  const [,root,id,section,part] = path.split("/"), series = root === "tournaments";
  const hub = series && (!id || id === "results"), sub = series ? section || "" : id || "";
  let m;
  try { m = hub ? {name:id ? "Tournament results" : "Tournaments"} : await tourney(env,series).meta(series ? id : "", site.name); } catch { return out; }
  if (!m) return Response.redirect(new URL("/tournaments", req.url), 302); // an old or mistyped link: the schedule
  if (series && !hub && section === "rules") return Response.redirect(new URL(`/tournaments/${m.slug}#rules`, req.url), 302); // part of its page
  if (series && !hub && id !== m.slug) return Response.redirect(new URL(`/tournaments/${[m.slug, section, part].filter(Boolean).join("/")}${new URL(req.url).search}`, req.url), 302); // an earlier address
  const title = series ? `${m.name}${sub === "clock" ? " · Clock" : /^run/.test(sub) ? " · Run" : ""} · ${site.name}` : `${site.name} ${m.name}${sub === "rules" ? " · Official rules" : sub === "clock" ? " · Clock" : /^run/.test(sub) ? " · Run" : ""}`;
  const day = m.date ? new Date(m.date + "T12:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }) + " · " + fmtTime(m.start) : "Date to be announced";
  const desc = hub ? "Upcoming tournaments, registration and results." : series ? [m.date ? day : "Date TBA · "+fmtTime(m.start),m.place,m.ended ? "Finished" : m.started ? "Playing now" : [`$${m.buyin / 100} buy-in`, m.top && `$${m.top / 100} to 1st`, m.cap ? `${m.count} of ${m.cap} in` : `${m.count} in`].filter(Boolean).join(" · ")].filter(Boolean).join(" · ") : [day, m.place, m.ended ? "Finished" : m.started ? "Playing now" : `${m.count} registered`, !m.started && !m.ended ? (m.regOpen ? (site.emailDomain && env.EMAIL && site.from ? `Register with your ${site.school || site.emailDomain} email` : "Registration is open") : "Registration opens soon") : ""].filter(Boolean).join(" · ");
  const origin = new URL(req.url).origin;
  const rw = new HTMLRewriter();
  // the main page (which the schedule and each tournament are part of) has no description of its own
  if (!html.includes('name="description"')) rw.on("head", { element: (el) => el.append(`<meta name="description" content="${esc(desc)}"><meta property="og:description" content="${esc(desc)}">`, { html: true }) });
  return rw
    .on("title", { element: (el) => el.setInnerContent(title) })
    .on('meta[property="og:url"]', { element: (el) => el.setAttribute("content", origin + path) })
    .on('meta[property="og:image"]', { element: (el) => el.setAttribute("content", `${origin}/${series ? "tournament" : "preview"}.png`) })
    .on('meta[property="og:title"]', { element: (el) => el.setAttribute("content", title) })
    .on('meta[property="og:description"], meta[name="description"]', { element: (el) => el.setAttribute("content", desc) })
    .transform(out);
}
