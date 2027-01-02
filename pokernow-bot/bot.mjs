#!/usr/bin/env node
// pokernow-bot: the site's PokerNow host. One bot can do everything, or two split it ("does" in the config): "tables" on an
// always-on server runs every room, "rooms" on a Mac with a screen only makes them, hours ahead. Only ever one doing "tables".
//
// It asks the Worker what to do (GET /api/pn/next), does it, and reports back (POST /api/pn/report). While a room is on, the
// Worker holds the answer until there's something to do (5 s at most), so what's tapped on the page is done at once:
//   - room:  when an online game starts, make its PokerNow room in the site's Chrome profile (headed Chrome:
//            PokerNow's Turnstile won't pass headless) and report the link and host session. The tab stays on the
//            game, watching (not seated), and the bot accepts seat requests there and deals the first hand (Start Game)
//            once START_MIN (4) players are seated: PokerNow waits for the host to do that, and nobody else can.
//   - topup: add chips to a player's PokerNow stack (update_player) with the room's host session; the site then
//            counts it as a buy-in.
//   - bomb:  the page's Bomb pots switch: every hand a 5 BB PLO bomb pot, or back to the game that was on (update_game).
//   - plo, seven: its PLO switch (PLO with no bomb pot, or hold'em) and its 7-2 game switch, the same way.
//   - pause: the page's Pause switch: PokerNow's own pause, or on again. The table's chat has commands for these too (chatCommand).
//   - stack: an admin sets what a player has in front of them: the difference is added or taken off once the hand is over
//            (update_player), so PokerNow's ledger has it as bought in or cashed out and the site's sync agrees.
//   - kick:  take someone out of their seat (remove_player). While that's under way their seat requests are turned down (reject_player),
//            until an admin lets them back in on the site.
//   Each room is set up once with GAME_DEFAULTS (the 7-2 bounty, straddle, clock, double board and rebuys); what the host changes after stays.
//   Any number of tables can be on at once (Open Table 2 on the site): each has its own room, socket, settings, start and shuffle.
//   Every room's seats are shuffled every SHUFFLE_MIN (30) minutes, on the clock (11:30, 12:00…).
//   In each live room it also approves rebuys: a busted player's Rebuy request (requestedAddOns, which PokerNow
//   holds for the owner to approve) up to REBUY_MAX chips, like the owner tapping Approve.
//
// Config: ~/Library/Application Support/pokernow-bot/config.json, on Linux ~/.config/pokernow-bot/config.json ({ url, key, does?, owner?, port?, profile?, game?, shuffle?: { gameId: minutes, 0 for never } })
// State:  state.json next to it (rooms made, top-ups done, rooms set up, reports not yet delivered)
// Logs:   stdout (launchd writes ~/Library/Logs/pokernow-bot.log; on Linux, journalctl --user -u pokernow-bot).
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { shuffleDue } from "./clock.mjs";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright-core")); }
catch { console.error("playwright-core is missing: run npm ci in pokernow-bot/"); process.exit(1); }

const HOME = os.homedir();
const DIR = process.env.PNBOT_DIR || (process.platform === "darwin" ? path.join(HOME, "Library", "Application Support", "pokernow-bot") : path.join(HOME, ".config", "pokernow-bot"));
const CONFIG_PATH = process.env.PNBOT_CONFIG || path.join(DIR, "config.json");
const STATE_PATH = process.env.PNBOT_STATE || path.join(DIR, "state.json");
const CHROME = process.env.PNBOT_CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
const POKERNOW = process.env.PNBOT_POKERNOW || "https://www.pokernow.com"; // (another address only in the tests)
const CHROME_ARGS = (process.env.PNBOT_CHROME_ARGS || "").split(" ").filter(Boolean);

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
if (!config.url || !config.key) { console.error("config.json needs url and key"); process.exit(1); }
const BASE = String(config.url).replace(/\/+$/, "");
const DOES = ["rooms", "tables"].includes(config.does) ? config.does : ""; // half the work each, on two machines
const PORT = config.port || 9342;
const PROFILE = config.profile || path.join(DIR, "chrome-profile");

// ---------- state that survives a restart ----------
function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
    return { done: s.done && typeof s.done === "object" ? s.done : {}, made: s.made && typeof s.made === "object" ? s.made : {}, reports: Array.isArray(s.reports) ? s.reports : [],
      setUp: s.setUp && typeof s.setUp === "object" ? s.setUp : {}, bomb: s.bomb && typeof s.bomb === "object" ? s.bomb : {}, noSeven: s.noSeven && typeof s.noSeven === "object" ? s.noSeven : {}, seven: s.seven && typeof s.seven === "object" ? s.seven : {}, blinds: s.blinds && typeof s.blinds === "object" ? s.blinds : {}, sevenSet: s.sevenSet && typeof s.sevenSet === "object" ? s.sevenSet : {},
      shuffle: s.shuffle && typeof s.shuffle === "object" ? s.shuffle : {}, chatAt: s.chatAt && typeof s.chatAt === "object" ? s.chatAt : {} };
  } catch { return { done: {}, made: {}, reports: [], setUp: {}, bomb: {}, noSeven: {}, seven: {}, sevenSet: {}, blinds: {}, shuffle: {}, chatAt: {} }; }
}
const state = loadState();
let stop = false;
function saveState() {
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  const tmp = STATE_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 }); // (rooms made: their host sessions)
  fs.renameSync(tmp, STATE_PATH);
}

async function api(pathname, opts = {}) {
  const res = await fetch(BASE + pathname, {
    ...opts,
    headers: { "x-pn-key": config.key, ...(opts.body ? { "content-type": "application/json" } : {}), ...(opts.headers || {}) },
    signal: opts.signal || AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return { res, data };
}

// Reports not yet delivered to the Worker go first, so nothing is done twice after a restart.
let flushing = Promise.resolve();
const flushReports = () => (flushing = flushing.then(sendReports).catch((e) => log("report error:", e.message))); // (one at a time: jobs finish side by side)
async function sendReports() {
  while (state.reports.length) {
    const item = state.reports[0];
    try {
      const { res, data } = await api("/api/pn/report", { method: "POST", body: JSON.stringify(item.payload) });
      if (res.ok) {
        state.reports.shift(); saveState();
        log("reported", item.payload.kind, item.payload.gameId, item.payload.ok ? "ok" : `failed: ${item.payload.error || ""}`);
        continue;
      }
      if (res.status >= 400 && res.status < 500) { // the game is gone, say: nothing to retry
        log("report rejected", res.status, data?.error || "", item.payload.kind, item.payload.gameId);
        if (item.payload.kind === "room") delete state.made[item.payload.gameId]; // the site won't take this one, so asking again means a new one
        state.reports.shift(); saveState(); continue;
      }
      log("report got", res.status, "- will retry");
    } catch (e) { log("report error:", e.message, "- will retry"); }
    break;
  }
}

// ---------- Chrome (headed, the site's own PokerNow profile) ----------
let browser = null, onNow = []; // (onNow: the rooms being played in, when another bot runs them)
async function cdpUp() {
  try { return (await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(1500) })).ok; }
  catch { return false; }
}
async function cdp(method, pathname) {
  try { return await (await fetch(`http://127.0.0.1:${PORT}${pathname}`, { method, signal: AbortSignal.timeout(3000) })).json(); }
  catch { return null; }
}
async function ensureBrowser() {
  if (browser) { try { if (browser.isConnected()) return browser; } catch {} browser = null; }
  if (!(await cdpUp())) {
    fs.mkdirSync(PROFILE, { recursive: true });
    log("starting Chrome", PROFILE);
    const child = spawn(CHROME, [`--user-data-dir=${PROFILE}`, `--remote-debugging-port=${PORT}`, "--no-first-run", "--no-default-browser-check",
      "--mute-audio", "--window-size=1280,900", ...CHROME_ARGS, "about:blank"], { detached: true, stdio: "ignore" });
    child.unref();
    for (let i = 0; i < 40 && !(await cdpUp()); i++) await sleep(500);
    if (!(await cdpUp())) throw new Error("Chrome didn't start");
    await sleep(800);
  }
  // connectOverCDP needs a tab to be open
  const list = await cdp("GET", "/json/list");
  if (!Array.isArray(list) || !list.some((t) => t.type === "page")) await cdp("PUT", "/json/new?about:blank");
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
  browser.on("disconnected", () => { browser = null; log("Chrome disconnected"); });
  return browser;
}

// Make the room on PokerNow's start page: nickname, Create Game, wait for the game page. Returns its link and the
// host session (npt cookie + socketPass). Leaves the game tab open (the host, watching).
async function makeRoom(owner) {
  const b = await ensureBrowser();
  const ctx = b.contexts()[0];
  let last = "";
  for (let attempt = 1; attempt <= 3; attempt++) {
    const page = await ctx.newPage();
    let made = null;
    const onResponse = async (res) => {
      try {
        if (res.request().method() === "POST" && new URL(res.url()).pathname.startsWith("/new-game")) made = await res.json();
      } catch {}
    };
    page.on("response", onResponse);
    try {
      await page.goto(`${POKERNOW}/start-game`, { waitUntil: "domcontentloaded", timeout: 45000 });
      const input = page.locator("input[type=text]").first();
      await input.waitFor({ state: "visible", timeout: 25000 });
      await input.fill(owner);
      await sleep(7000); // Turnstile runs once the name is in; it needs a few seconds
      await page.bringToFront().catch(() => {});
      await page.locator("button[type=submit]").first().click({ timeout: 10000 });
      const t0 = Date.now();
      while (Date.now() - t0 < 25000) {
        const m = page.url().startsWith(`${POKERNOW}/games/`) && page.url().match(/\/games\/([\w-]+)/);
        if (m && made?.gameID === m[1] && made?.socketPass) {
          const jar = await ctx.cookies(`${POKERNOW}/`), npt = jar.find((c) => c.name === "npt")?.value;
          const apt = jar.find((c) => c.name === "apt")?.value; // signed in to PokerNow: lets the account host its rooms
          if (npt) {
            for (const p of ctx.pages()) {
              const id = p !== page && p.url().match(/\/games\/([\w-]+)/)?.[1]; // (not another table that's on now)
              if (id && !onNow.includes(id) && ![...socks.values()].some((s) => s.roomId === id)) await p.close().catch(() => {});
            }
            return { ok: true, room: `${POKERNOW}/games/${m[1]}`, npt, ...(apt ? { apt } : {}), socketPass: made.socketPass, roomId: m[1] };
          }
        }
        await sleep(400);
      }
      last = ((await page.locator("body").innerText().catch(() => "")) || "").replace(/\s+/g, " ").slice(0, 160) || "PokerNow stayed on the start page";
      log("room attempt", attempt, "failed:", last);
    } catch (e) {
      last = (e.message || "PokerNow took too long").slice(0, 160);
      log("room attempt", attempt, "error:", last);
    }
    page.off("response", onResponse);
    await page.goto("about:blank").catch(() => {});
    await sleep(1500);
  }
  return { ok: false, error: last || "PokerNow didn't make the room" };
}

// ---------- host requests to PokerNow ----------
async function pnFetch(pathname, session, body) {
  const cookie = `npt=${session.npt}${session.apt ? `; apt=${session.apt}` : ""}`;
  try {
    const r = await fetch(POKERNOW + pathname, {
      method: body ? "POST" : "GET",
      headers: { cookie, ...(body ? { "content-type": "application/json" } : {}), origin: POKERNOW, "user-agent": UA, accept: "application/json, text/plain, */*" },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10000),
    });
    return { ok: r.ok, status: r.status, text: await r.text() };
  } catch (e) { return { ok: false, status: 0, text: e.message || "network error" }; }
}
const pnPost = (pathname, body, session) => pnFetch(pathname, session, body);
const socketUrl = ({ roomId, socketPass }) =>
  `${POKERNOW.replace(/^http/, "ws")}/socket.io/?gameID=${roomId}&firstConnection=true&layout=d&sp=${encodeURIComponent(socketPass)}&EIO=3&transport=websocket`;
// (apt: the signed-in account that owns the room. Without it the socket is a stranger, and PokerNow ignores its actions.)
const wsOpts = (npt, apt) => ({ headers: { Origin: POKERNOW, Cookie: `npt=${npt}${apt ? `; apt=${apt}` : ""}`, "User-Agent": UA } });

// The game's full state, from a one-off socket (the host's view). Resolves the gameState from "registered".
function socketState(session, timeout = 8000) {
  return new Promise((resolve, reject) => {
    let ws, done = false;
    const finish = (err, st) => {
      if (done) return;
      done = true; clearTimeout(timer);
      try { ws?.close(); } catch {}
      err ? reject(err) : resolve(st);
    };
    const timer = setTimeout(() => finish(new Error("PokerNow took too long")), timeout);
    try { ws = new WebSocket(socketUrl(session), wsOpts(session.npt)); }
    catch (e) { return finish(e); }
    ws.addEventListener("open", () => { try { ws.send("40"); } catch {} });
    ws.addEventListener("message", (ev) => {
      const d = String(ev.data);
      if (d === "2") { try { ws.send("3"); } catch {} return; }
      if (d.startsWith('42["registered"')) {
        try { finish(null, JSON.parse(d.slice(2))[1].gameState); } catch (e) { finish(e); }
      } else if (d.startsWith('42["failed"')) finish(new Error("PokerNow didn't accept the host session"));
    });
    ws.addEventListener("error", () => finish(new Error("couldn't reach PokerNow")));
    ws.addEventListener("close", () => finish(new Error("PokerNow closed the connection")));
  });
}

// ---------- rooms the bot hosts: accept seat requests ----------
// One socket per live room; when someone asks for a seat (requestedGameIngress), approve them with the stack they asked
// for, like the host tapping Accept. (The owner isn't playing or watching, so nobody else would let them in.)
const socks = new Map(); // gameId → { roomId, npt, socketPass, ws, state, seen: Map(playerId → triedAt), rupAt, retryAt, tries, startAt, seatedAt }
const SILENT_MS = Number(process.env.PNBOT_SILENT_MS) || 20000, ASK_EVERY = Math.min(7000, SILENT_MS / 2);
function closeSock(s) { clearTimeout(s.tableTimer); try { s.ws?.close(); } catch {} s.ws = null; s.state = s.hand = null; }
function ensureSock(r, now) {
  let s = socks.get(r.gameId);
  if (s && (s.roomId !== r.roomId || s.npt !== r.npt || s.socketPass !== r.socketPass || s.apt !== r.apt)) { closeSock(s); socks.delete(r.gameId); s = null; }
  if (!s) {
    s = { openedAt: 0, gameId: r.gameId, roomId: r.roomId, npt: r.npt, apt: r.apt, socketPass: r.socketPass, ws: null, state: null, seen: new Map(), failed: new Map(), asked: new Set(), addOns: new Map(), tableTimer: null, waitLogged: new Set(), gate: null, kicked: { ids: new Set(), nicks: new Set() }, denied: new Set(), refused: new Map(), tableAt: 0, tableSig: "", tableBusy: false, tableAgain: false, rupAt: 0, retryAt: 0, heardAt: 0, tries: 0, startAt: 0, seatedAt: 0, refill: false, settingUp: false, setUpAt: 0, setUpTries: 0, shuffledAt: 0, shuffling: false };
    socks.set(r.gameId, s);
  }
  // A dropped connection isn't always closed (the Wi-Fi going, say): PokerNow answers every RUP, so silence means it's gone.
  if (s.ws && now - s.heardAt > SILENT_MS) { log("socket", s.gameId, "silent - connecting again"); closeSock(s); s.retryAt = 0; }
  // Connected, but the game never came: nobody could be let in, however lively the line is.
  else if (s.ws && !s.state && now - s.openedAt > SILENT_MS) { log("socket", s.gameId, "sent no game - connecting again"); closeSock(s); s.retryAt = 0; }
  if (s.ws || now < s.retryAt) return;
  let ws;
  try { ws = new WebSocket(socketUrl(r), wsOpts(r.npt, r.apt)); } catch { s.retryAt = now + 5000; return; }
  s.ws = ws; s.heardAt = s.openedAt = now;
  ws.addEventListener("open", () => { s.tries = 0; try { ws.send("40"); } catch {} });
  ws.addEventListener("message", (ev) => { if (s.ws === ws) { s.heardAt = Date.now(); onSock(s, String(ev.data)); } });
  ws.addEventListener("error", () => {});
  ws.addEventListener("close", () => {
    if (s.ws !== ws) return;
    log("socket", s.gameId, "closed - connecting again");
    s.ws = null; s.state = s.hand = null;
    s.retryAt = Date.now() + Math.min(10000, 1000 * 2 ** Math.min(4, s.tries++));
  });
}
function syncRooms(rooms) {
  const now = Date.now(), want = new Map(rooms.map((r) => [r.gameId, r]));
  for (const r of rooms) {
    ensureSock(r, now);
    const s = socks.get(r.gameId);
    s.kicked = { ids: new Set(r.kicked?.ids || []), nicks: new Set((r.kicked?.nicks || []).map(nickKey)) };
  }
  for (const [id, s] of [...socks]) if (!want.has(id)) { closeSock(s); socks.delete(id); }
}
// What the rooms need between socket messages, every second (the bot's ask of the site can be waiting for an answer meanwhile).
function roomsTick() {
  const now = Date.now();
  for (const s of [...socks.values()]) {
    ensureSock(s, now);
    if (s.ws && s.ws.readyState === 1 && now - s.rupAt > ASK_EVERY) { s.rupAt = now; try { s.ws.send('42["action",{"type":"RUP"}]'); } catch {} }
    maybeStart(s); // the start's grace period ends between socket messages
    reportTable(s); // a held seat's time runs out between socket messages
    checkOwner(s);
    if (s.state) setUpRoom(s).then(() => sizeGame(s)).catch((e) => log("settings", s.gameId, "error:", e.message));
  }
}
const ticking = setInterval(roomsTick, 1000);
// A mid-hand change has only the fields that changed ({ stack } after a bet): they go onto the player as known, since a
// player left with no id or status would look like they'd got up, and their seat like it was free.
function mergePlayers(players, changes) {
  for (const [id, p] of Object.entries(changes)) {
    if (p === null || p === "<D>") delete players[id];
    else if (p && typeof p === "object") players[id] = Object.fromEntries(Object.entries({ ...players[id], ...p }).filter(([, v]) => v !== "<D>"));
  }
}
function onSock(s, d) {
  if (d === "2") { try { s.ws?.send("3"); } catch {} return; }
  if (!d.startsWith("42")) return;
  let ev, payload;
  try { [ev, payload] = JSON.parse(d.slice(2)); } catch { return; }
  // The hand as of now, for doStack: a change has only what changed, "<D>" for what's gone.
  const now = ev === "registered" ? payload?.gameState : ev === "rup" || ev === "gC" ? payload : null;
  if (now) { if (ev !== "gC" || !s.hand) s.hand = {}; for (const k of ["status", "gT", "gN"]) if (k in now) s.hand[k] = now[k]; }
  if (ev === "registered" && payload?.gameState) { s.state = payload.gameState; s.me = payload.currentPlayer?.id || ""; acceptPending(s); maybeStart(s); }
  else if (ev === "rup" && payload) { s.state = payload; acceptPending(s); maybeStart(s); }
  else if (ev === "gC" && payload) {
    if (payload.players) { s.state = s.state || { players: {} }; mergePlayers(s.state.players ||= {}, payload.players); acceptPending(s); maybeStart(s); }
    if ("uP" in payload && s.state) s.state.uP = payload.uP === "<D>" ? undefined : payload.uP;
    if ("requestedAddOns" in payload) { s.state = s.state || { players: {} }; s.state.requestedAddOns = payload.requestedAddOns; acceptPending(s); }
    if (Date.now() - s.rupAt > 2000) { s.rupAt = Date.now(); try { s.ws?.send('42["action",{"type":"RUP"}]'); } catch {} }
  } else if (ev === "newChatMessage" || ev === "cH") onChat(s, payload);
  else if (ev === "failed") log("socket", s.gameId, "failed:", JSON.stringify(payload).slice(0, 120)), closeSock(s), s.retryAt = Date.now() + 10000;
}
// Commands typed in the table's chat, each a message of its own that starts with ! (listed on the site's Rules page):
//   !pause                  pause, or go on: anyone in the room
//   !omaha, !bomb, !72      PLO, bomb pots or the 7-2 bounty on, or off if it's on;
//   !72 150                 the bounty on at that many chips, and kept there whatever the stacks (till it's switched off and on)
//   !shuffle, !topup2000    a seat shuffle after this hand; chips for whoever types it: anyone with a seat (and admins)
//   !topup-2000             that many off their stack, down to STACK_LEAST, so nobody has to leave and come back for a smaller one
//   !away, !away NAME       on away after this hand, keeping seat and chips: yourself, or somebody else for the site's admins (never the site's owner)
//   !kick NAME, !unkick NAME, !topup2000 NAME   off the table after this hand (called off, till it ends), or chips for somebody else: the site's admins, by the players the site knows to be theirs; never the site's owner
// PokerNow sends the chat so far on connecting (cH): what was said before the bot came is left alone, but not what was said while
// the line was down for a moment. (Each new line comes twice, with its time as text; the chat so far has it as a number.)
const CHAT_OLD = 30000;
function chatCommand(message) {
  const raw = /^!\s*(\S.*)$/.exec(String(message || "").trim())?.[1]; // (nothing without the !: these are words people type)
  if (!raw) return null;
  const t = raw.toLowerCase().replace(/\W+$/, ""), amount = (sign, n) => (sign ? -1 : 1) * n.replace(/,/g, "");
  let m;
  // (no `on`: the other way from what it is)
  if (t === "pause" || t === "unpause") return { kind: "pause", ...(t === "unpause" ? { on: false } : {}) };
  if (t === "omaha" || t === "bomb") return { kind: t === "bomb" ? "bomb" : "plo" };
  if (t === "72") return { kind: "seven" };
  if ((m = /^72\s+(\d{1,3}(?:,\d{3})+|\d{1,9})$/.exec(t))) return { kind: "seven", on: true, each: +m[1].replace(/,/g, "") };
  if (t === "shuffle") return { kind: "shuffle" };
  if ((m = /^topup\s*([-–−]?)\s*(\d{1,3}(?:,\d{3})+|\d{1,9})$/.exec(t))) return { kind: "topup", chips: amount(m[1], m[2]) };
  if ((m = /^topup\s*([-–−]?)\s*(\d{1,3}(?:,\d{3})+|\d{1,9})\s+(\S.*)$/i.exec(raw))) return { kind: "topup", chips: amount(m[1], m[2]), name: m[3] };
  if ((m = /^(un)?kick\s+(\S.*)$/i.exec(raw))) return { kind: m[1] ? "unkick" : "kick", name: m[2] }; // (a nickname can end in "!")
  if ((m = /^away(?:\s+(\S.*))?$/i.exec(raw))) return { kind: "away", ...(m[1] ? { name: m[1] } : {}) };
  return null;
}
function onChat(s, payload) {
  const lines = (Array.isArray(payload) ? payload : [payload]).map((x) => ({ ...x, at: +new Date(x?.at) })).filter((x) => x.at > 0).sort((a, b) => a.at - b.at);
  const since = s.chatAt ?? state.chatAt[s.roomId]; // (state: as the bot before this one left it, so what's typed during a restart counts)
  s.chatAt = Math.max(since || 0, ...lines.map((x) => x.at));
  if (since === undefined) return;
  for (const x of lines) {
    const cmd = chatCommand(x.message);
    if (cmd && x.at > since && Date.now() - x.at <= CHAT_OLD) runChat(s, x, cmd);
  }
}
// Says something in the table's chat, as the room's owner (the account the bot is signed in with). PokerNow takes 100 characters.
// The same line goes out three times in 10 seconds at most, so a slip in here can't fill the chat.
const tell = (s, text) => {
  const now = Date.now(); s.told = (s.told || []).filter((x) => now - x.at < 10000);
  if (s.told.filter((x) => x.text === text).length >= 3) return;
  s.told.push({ text, at: now });
  try { s.ws.send(`42${JSON.stringify(["new-message", text.slice(0, 100)])}`); } catch {}
};
const count = (n) => n.toLocaleString("en-US");
const TOLD = { pause: ["Game paused", "Game unpaused"], plo: ["PLO on from the next hand", "PLO off, back to Hold'em"], bomb: ["Bomb pots on from the next hand", "Bomb pots off"], seven: ["72 on", "72 off"] };
// Every command gets an answer in the chat right after: what was done, or why not.
function runChat(s, x, cmd) {
  const by = (x.playerName || x.playerID || "").slice(0, 30), said = (text) => { log("chat", s.gameId, `${by}: ${cmd.kind} →`, text); const now = socks.get(s.gameId); if (now) tell(now, text); };
  const listed = !!x.playerID && (x.playerID === s.me || !!s.admins?.has(x.playerID)), admin = listed || (!!x.playerID && x.playerID === s.state?.ownerID); // (s.me: the site's owner, whose account the bot is signed in with)
  if (["kick", "unkick"].includes(cmd.kind) && !listed) return said("Only admins can kick");
  // Two people typing the same toggle at once meant the same thing, so the second doesn't undo the first.
  if (cmd.on === undefined && TOLD[cmd.kind]) {
    const last = s.toggled?.[cmd.kind];
    if (last && last.by !== x.playerID && x.at - last.at < 1500) return;
    (s.toggled ||= {})[cmd.kind] = { by: x.playerID, at: x.at };
  }
  let ids, name;
  if (cmd.name) {
    const p = cmd.kind === "unkick" ? findPlayer(s, cmd.name, (o) => kicking.has(`${s.roomId}:${o.id}`)) : findPlayer(s, cmd.name);
    if (cmd.kind === "topup" && !admin && p?.id !== x.playerID) return said("Only admins can top up others");
    if (cmd.kind === "away" && !listed && p?.id !== x.playerID) return said("Only admins can put others on away");
    if (!p && cmd.kind === "unkick") {
      const here = Object.values(s.state?.players || {}).find((o) => seated(o) && nickKey(o.name) === nickKey(cmd.name));
      return said(here ? `${here.name} isn't being kicked` : `${cmd.name.slice(0, 30)} can just sit back down`); // (out already, and free to come back)
    }
    if (!p) return said(`Can't tell who "${cmd.name.slice(0, 30)}" is. Type their whole nickname`);
    ids = [p.id]; name = (p.name || p.id).slice(0, 30);
  } else if (cmd.kind !== "pause" && !seated(s.state?.players?.[x.playerID]) && (!admin || ["topup", "away"].includes(cmd.kind))) return said(`${by}, sit down first`);
  if (cmd.kind === "unkick") { kicking.delete(`${s.roomId}:${ids[0]}`); return said(`${name} stays`); }
  if (cmd.kind === "kick" && noKick(s, ids[0])) return said(`${name} can't be kicked`);
  if (cmd.kind === "kick") return startJob({ kind: "kick", kickId: `chat${x.at}`, gameId: s.gameId }, () => chatKick(s, ids[0], name, said));
  if (cmd.kind === "away") {
    const id = ids?.[0] || x.playerID;
    if (id !== x.playerID && noKick(s, id)) return said(`${name} can't be put on away`);
    return startJob({ kind: "away", awayId: `chat${x.at}`, gameId: s.gameId }, () => chatAway(s, id, name || by, said));
  }
  if (cmd.kind === "shuffle") return said(startShuffle(s) ? "Shuffling seats after this hand" : "Can't shuffle right now");
  if (cmd.kind === "topup") return startJob({ kind: "topup", topupId: `chat${x.at}`, gameId: s.gameId }, () => chatTopup(s, ids?.[0] || x.playerID, cmd.chips, name || by, said)); // (a job, so new code waits for it)
  if (cmd.each !== undefined && !(cmd.each >= 1 && cmd.each <= 1000)) return said("72 can pay from 1 to 1,000 each");
  const id = `chat${x.at}`;
  startJob({ kind: cmd.kind, [`${cmd.kind}Id`]: id, on: cmd.on, each: cmd.each, gameId: s.gameId, roomId: s.roomId, npt: s.npt, apt: s.apt, socketPass: s.socketPass }, async (job) => {
    if (job.kind === "pause") job.on ??= !socks.get(job.gameId)?.state?.uP;
    let r; try { r = await ASKED[job.kind](job); } catch (e) { r = { ok: false, error: e.message || "no answer" }; }
    saveState(); // (which game was on, for kbomb)
    said(!r.ok ? `Didn't work: ${r.error}` : TOLD[job.kind][(r.on ?? job.on) ? 0 : 1] + (r.each ? `: ${count(r.each)} each` : ""));
  });
}
// "!kick ann" in the chat. PokerNow can't take a kick back once it's asked for, so it's only asked when the hand is over: until then
// "!unkick ann" calls it off.
const kicking = new Map(); // room:player → the kick waiting
async function chatKick({ gameId, roomId }, id, name, said) {
  const key = `${roomId}:${id}`, me = {}, end = Date.now() + STACK_MS;
  const again = kicking.has(key); if (!again) kicking.set(key, me);
  const over = () => { const h = socks.get(gameId)?.hand; return !!h?.status && (h.status !== "inProgress" || h.gT?.[1] === HAND_OVER); };
  if (again || !over()) said(`${name} is out after this hand. To undo: !unkick ${name}`);
  if (again) return;
  const waited = !over();
  while (!over() && kicking.get(key) === me && Date.now() < end && !stop) await sleep(50);
  if (kicking.get(key) !== me || stop) return;
  const s = socks.get(gameId);
  const r = s && over() ? await doKick({ gameId, roomId, ids: [id], npt: s.npt, apt: s.apt, socketPass: s.socketPass }) : { ok: false, error: "the hand didn't end in time" };
  kicking.delete(key);
  if (!r.ok) said(`Didn't work: ${r.error}`); else if (!waited) said(`${name} is out`);
}
// "!away ann" in the chat: PokerNow's own Put in away mode, once the hand is over so nobody's cards are touched. They keep their
// seat and chips, and come back themselves with PokerNow's own button.
const goingAway = new Set(); // room:player waiting
async function chatAway({ gameId, roomId }, id, name, said) {
  const key = `${roomId}:${id}`, end = Date.now() + STACK_MS; let told = false;
  if (goingAway.has(key)) return said(`${name} is away after this hand`);
  goingAway.add(key);
  try {
    for (; Date.now() < end && !stop; await sleep(50)) {
      const s = socks.get(gameId), h = s?.hand, p = s?.state?.players?.[id];
      if (!s || s.roomId !== roomId) return;
      if (!s.state?.players || !h?.status) continue;
      if (!seated(p)) return said(`${name} isn't at the table any more`);
      if (p.status === "standingUp") return said(`${name} is already away`);
      if ((h.status === "inProgress" && h.gT?.[1] !== HAND_OVER) || p.status !== "inGame") { if (!told) { told = true; said(`${name} is away after this hand`); } continue; }
      const r = await pnPost(`/games/${roomId}/put_in_away_mode`, { playerID: id }, s);
      log("away", gameId, p.name || id, r.ok ? "on away" : `not put on away (${r.status}) ${String(r.text || "").replace(/\s+/g, " ").slice(0, 160)}`);
      if (!r.ok) return said(`Didn't work: PokerNow didn't put ${name} on away${r.status ? ` (${r.status})` : ""}`);
      return told ? undefined : said(`${name} is away`);
    }
    if (!stop) said("Didn't work: the hand didn't end in time");
  } finally { goingAway.delete(key); }
}
// Somebody at the table by nickname: the whole of it, else the start of just one (three letters or more).
function findPlayer(s, name, which = seated) {
  const want = nickKey(name), at = Object.values(s.state?.players || {}).filter(which);
  const whole = at.filter((p) => nickKey(p.name) === want), start = want.length >= 3 ? at.filter((p) => nickKey(p.name).startsWith(want)) : [];
  return whole.length === 1 ? whole[0] : !whole.length && start.length === 1 ? start[0] : null;
}
// Being kicked on the site: by PokerNow player, by nickname (another device), or because the site knows them by name (denied).
const nickKey = (x) => String(x || "").trim().toLowerCase();
const isKicked = (s, p) => !!s && (s.kicked.ids.has(p.id) || s.kicked.nicks.has(nickKey(p.name)) || s.denied.has(p.id));
function refuse(s, p) {
  const now = Date.now();
  if (now - (s.refused.get(p.id) || 0) < 5000) return;
  s.refused.set(p.id, now);
  pnPost(`/games/${s.roomId}/reject_player`, { playerID: p.id }, s).then((r) => log("seat", s.gameId, p.name || p.id, r.ok ? "turned down: kicked" : `kicked, but not turned down (${r.status})`));
}
function acceptPending(s) {
  const now = Date.now();
  // Someone who took their request back and asks again is a new request: the wait between tries (approve) starts over.
  for (const id of s.seen.keys()) if (!asking(s, id)) { s.seen.delete(id); s.failed.delete(id); }
  for (const id of s.asked) if (!asking(s, id)) s.asked.delete(id);
  for (const id of s.denied) if (!asking(s, id)) s.denied.delete(id);
  // A table the site doesn't hold seats at: in at once, without asking the site first (unless someone's been kicked off it:
  // the site may know this is them).
  const open = gateAllows(s, "") === true && !s.kicked.ids.size;
  for (const p of tablePlayers(s)) if (asking(s, p.id)) { if (isKicked(s, p)) refuse(s, p); else if (open) approve(s, s.state.players[p.id]); }
  reportTable(s);
  for (const key of s.addOns.keys()) { const [id, value] = key.split(":"); if (s.state?.requestedAddOns?.[id] !== Number(value)) s.addOns.delete(key); } // answered: the next one is new
  // Rebuys: with Allow Rebuy on, a busted player's Rebuy waits in requestedAddOns ({ playerID: chips }) for the owner's
  // Approve, and the table pauses for it. Approve it as asked, up to REBUY_MAX (more is left for the owner to decide).
  for (const [id, value] of Object.entries(s.state?.requestedAddOns || {})) {
    if (!Number.isInteger(value) || value <= 0) continue;
    const key = `${id}:${value}`, last = s.addOns.get(key);
    if (last && now - last < 10000) continue;
    s.addOns.set(key, now);
    const name = s.state.players?.[id]?.name || id;
    if (isKicked(s, { id, name })) { pnPost(`/api/games/${s.roomId}/resolve-requested-add-on`, { playerID: id, approved: false }, s).then((r) => log("rebuy", s.gameId, name, value, "chips", r.ok ? "turned down: kicked" : `not turned down (${r.status})`)); continue; }
    if (value > REBUY_MAX) { if (!last) log("rebuy", s.gameId, name, value, "chips - over", REBUY_MAX, "so left for the owner"); continue; }
    pnPost(`/api/games/${s.roomId}/resolve-requested-add-on`, { playerID: id, approved: true, value }, s).then((r) => {
      log("rebuy", s.gameId, name, value, "chips", r.ok ? "approved" : `not approved (${r.status}) ${/just a moment|challenge-platform/i.test(r.text) ? "Cloudflare check" : String(r.text || "").replace(/\s+/g, " ").slice(0, 160)}`);
    });
  }
}
const REBUY_MAX = 50000; // $500, the most a top-up on the site can be

// Seats go in the site's line: the bot tells the Worker who's seated and who's asking (when that changes, and every
// TABLE_EVERY so a held seat's five minutes can run out), and lets in whoever the answer allows (Store.pnTable). A table
// with no seat count lets everyone in, as before. A report that fails keeps the Worker's last answer (a seat held for
// someone stays theirs) for GATE_KEEP; with no answer for longer than that, everyone gets in rather than nobody.
const TABLE_EVERY = 15000, TABLE_GAP = 1500, ASKING_GAP = 300, GATE_KEEP = 5 * 60e3;
// Whether this PokerNow player may be let in now, as far as the Worker last said: null when it never said (or not lately).
function gateAllows(s, id) {
  const g = s?.gate;
  if (!g || Date.now() - g.at > GATE_KEEP) return null;
  return !g.gate || g.allow.has(id);
}
const SEAT_STATUSES = new Set(["inGame", "waitingNextGameToEnter", "requestedGameIngress"]);
function tablePlayers(s) {
  return Object.values(s.state?.players || {}).filter((p) => p?.id && SEAT_STATUSES.has(p.status))
    .map((p) => ({ id: p.id, name: typeof p.name === "string" ? p.name : "", status: p.status }));
}
// What's being dealt, for the site's card: every hand a bomb pot, plain PLO, or neither.
const modeOf = (st) => (st.bombPot && Number(st.bombPotProbability) >= 100 ? "bomb" : st.gM === "omaha" ? "plo" : "");
const asking = (s, id) => s.state?.players?.[id]?.status === "requestedGameIngress";
function reportTable(s, force = false) {
  if (!s.state) return;
  const players = tablePlayers(s), now = Date.now();
  const other = otherOwner(s), paused = !!s.state.uP, mode = modeOf(s.state); // (PokerNow keeps when it was paused; nothing while it isn't)
  const sig = players.map((p) => `${p.id}:${p.status}`).sort().join(",") + (paused ? " paused" : "") + ` ${mode}` + (other ? ` owner ${other}` : "");
  if (s.tableBusy) { if (sig !== s.tableSig || players.some((p) => p.status === "requestedGameIngress" && !s.asked.has(p.id))) s.tableAgain = true; return; }
  // (somebody who left and asked again makes the same table as last time, but it's a new request)
  const fresh = players.some((p) => p.status === "requestedGameIngress" && !s.asked.has(p.id));
  if (!force && !fresh && sig === s.tableSig && now - s.tableAt < TABLE_EVERY) return;
  // Too soon after the last one: again when the gap is over, which is short for somebody waiting to be let in.
  const wait = s.tableAt + (fresh ? ASKING_GAP : TABLE_GAP) - now;
  if (wait > 0) { clearTimeout(s.tableTimer); s.tableTimer = setTimeout(() => reportTable(s), wait); return; }
  s.tableBusy = true; s.tableAt = now; s.tableSig = sig; s.tableAgain = false;
  s.asked = new Set(players.filter((p) => p.status === "requestedGameIngress").map((p) => p.id));
  api("/api/pn/report", { method: "POST", signal: AbortSignal.timeout(6000), body: JSON.stringify({ kind: "table", gameId: s.gameId, roomId: s.roomId, players, ...(s.state.status ? { paused, mode } : {}), ...(s.me && s.state.ownerID ? { host: other } : {}) }) })
    .then(({ res, data }) => (res.ok && data?.ok ? data : null), () => null)
    .then((out) => {
      const waiting = tablePlayers(s).filter((p) => p.status === "requestedGameIngress");
      if (out) {
        s.denied = new Set(Array.isArray(out.deny) ? out.deny : []);
        s.admins = new Set(Array.isArray(out.admins) ? out.admins : []); // may kick from the chat
        s.owners = new Set(Array.isArray(out.owners) ? out.owners : []); // never kicked
        s.gate = { gate: !!out.gate, allow: new Set(Array.isArray(out.allow) ? out.allow : []), at: Date.now() };
        s.seats = Number.isInteger(out.seats) && out.seats > 0 ? out.seats : 0; // a smaller table deals once it's full
        maybeStart(s);
      }
      else if (waiting.length && gateAllows(s, "") === null) log("seat", s.gameId, "no answer from the site - letting everyone in");
      // Somebody's waiting and the site didn't answer: ask it again shortly, not at the next TABLE_EVERY.
      if (!out && waiting.length) { clearTimeout(s.tableTimer); s.tableTimer = setTimeout(() => { if (socks.get(s.gameId) === s) reportTable(s, true); }, TABLE_GAP + 100); }
      for (const p of waiting) {
        if (isKicked(s, p)) { refuse(s, p); continue; }
        if (s.kicked.ids.size && !s.asked.has(p.id)) continue; // asked since this report: the next one says whether they were kicked
        if (gateAllows(s, p.id) === false) {
          if (!s.waitLogged.has(p.id)) { s.waitLogged.add(p.id); log("seat", s.gameId, p.name || p.id, "waiting: the seat is held for the site's line"); }
          continue;
        }
        approve(s, s.state?.players?.[p.id] || p);
      }
    })
    .finally(() => { s.tableBusy = false; if (s.tableAgain) reportTable(s); });
}
// One that PokerNow refuses is tried again after 1.5 s, 3 s, 6 s, then every 10 s, for as long as they're still asking.
function approve(s, p) {
  const now = Date.now();
  if (now - (s.seen.get(p.id) || 0) < 10000) return;
  s.seen.set(p.id, now);
  s.waitLogged.delete(p.id);
  const stack = Number.isInteger(p.stack) && p.stack > 0 ? p.stack : 1000;
  pnPost(`/games/${s.roomId}/approve_player`, { playerID: p.id, stackChange: stack }, s).then((r) => {
    if (r.ok) s.failed.delete(p.id);
    else if (s.seen.get(p.id) !== now) return log("seat", s.gameId, p.name || p.id, "took the request back before it was accepted"); // (a new one has its own try)
    else {
      const n = (s.failed.get(p.id) || 0) + 1; s.failed.set(p.id, n);
      s.rupAt = Date.now(); act(s, { type: "RUP" }); // are they still asking?
      setTimeout(() => {
        if (socks.get(s.gameId) !== s || s.seen.get(p.id) !== now || !asking(s, p.id) || gateAllows(s, p.id) === false) return;
        s.seen.delete(p.id); approve(s, s.state.players[p.id]);
      }, Math.min(10000, 1500 * 2 ** (n - 1)));
    }
    log("seat", s.gameId, p.name || p.id, r.ok ? "accepted" : `not accepted (${r.status}) ${/just a moment|challenge-platform/i.test(r.text) ? "Cloudflare check" : String(r.text || "").replace(/\s+/g, " ").slice(0, 160)}`);
  });
}

// Starting the game: PokerNow shows only the host a Start Game button (status "waiting") and deals nothing until it's
// tapped, and the players see "waiting for the owner" meanwhile. Once START_MIN players are seated (status "inGame", bots
// included; not people watching, away or still asking for a seat), start after a few seconds, so people sitting down together
// all make the first hand; PokerNow deals on by itself after that, and later players join between hands. A momentary dip below
// START_MIN seated (a socket update mid-approval) doesn't restart the wait: only the game starting does.
// A game that has been played (gN) and stopped starts again the same way once a table that had thinned out below START_MIN
// is back up to it. One stopped with enough players still seated was stopped by the host, and stays stopped.
const START_MIN = 4, START_GRACE_MS = 5000;
function maybeStart(s) {
  const st = s.state, now = Date.now();
  if (!st || state.shuffle[s.roomId]?.stopping) return; // (a shuffle restarts the game itself)
  if (st.status ? st.status !== "waiting" : st.gN) { s.seatedAt = 0; s.refill = false; return; } // being played
  if (st.mode && st.mode !== "4fun" || st.nit?.active) return;
  const seated = Object.values(st.players || {}).filter((p) => p.status === "inGame").length;
  if (seated < Math.max(2, Math.min(START_MIN, s.seats || START_MIN))) { if (st.gN) s.refill = true; return; } // (a table of fewer seats: once it's full)
  if (st.gN && !s.refill) return;
  if (!s.seatedAt) { s.seatedAt = now; log("start", s.gameId, seated, "seated - starting in", START_GRACE_MS / 1000, "s"); }
  if (now - s.seatedAt < START_GRACE_MS || now - s.startAt < 10000) return;
  s.startAt = now;
  pnPost(`/games/${s.roomId}/start-game`, {}, s).then((r) => {
    log("start", s.gameId, r.ok ? `${st.gN ? "dealing again" : "dealt the first hand"} (${seated} seated)` : `not started (${r.status}) ${String(r.text || "").replace(/\s+/g, " ").slice(0, 160)}`);
    if (r.ok) { s.rupAt = Date.now(); try { s.ws?.send('42["action",{"type":"RUP"}]'); } catch {} }
  });
}

// ---------- the room's settings ----------
// PokerNow's names: sevenDeuceBounty is chips (cents) from each player to a 7-2 winner (PokerNow Plus, so the owner's
// account has to be signed in); aS lets the player left of the big blind straddle for 2 BB.
// decisionLimitTime and mTB (time bank) are seconds; doubleBoard "bomb-pot" is "only on bomb pots".
const GAME_DEFAULTS = config.game || { sevenDeuceBounty: 60, aS: true, decisionLimitTime: 10, mTB: 5, doubleBoard: "bomb-pot", allowStandaloneRebuy: true, rH: true, rIT: "ask_players", // rH: rabbit hunting, rIT: run it twice
  bombPot: false, bombPotBBQty: 5, bombPotProbability: 5 }; // PokerNow keeps a bomb pot size only with a chance (%) beside it
const SETUP_SIG = JSON.stringify(GAME_DEFAULTS); // a changed default is applied again to rooms already set up
const SETUP_TRIES = 5, SETUP_EVERY = 60000;
async function roomConfigs(s) {
  const r = await pnFetch(`/games/${s.roomId}/current_or_next_configs`, s);
  try { return r.ok ? JSON.parse(r.text) : null; } catch { return null; }
}
const has = (c, want) => !!c && Object.entries(want).every(([k, v]) => c[k] === v || (v === null && !c[k]));
const SEVEN = GAME_DEFAULTS.sevenDeuceBounty || 60; // what a room starts with (off is null: PokerNow refuses 0)
// The 7-2 bounty goes with the stacks: 3 big blinds with 100 on the table, growing with the square root of the middle stack
// (400 deep: 6, 1,600 deep: 12), so it's still worth something deep and not the whole game. To the nearest 10; PokerNow takes up to 1,000.
// Looked at between hands, when every chip is in a stack, and changed when it's a fifth out or more, at most every five minutes.
const SIZE_EVERY = 5 * 60e3;
const middle = (s) => { // the middle stack at the table, with two or more there
  const at = Object.values(s?.state?.players || {}).filter((p) => seated(p) && p.stack > 0).map((p) => p.stack).sort((a, b) => a - b), n = at.length;
  return n < 2 ? 0 : (at[(n - 1) >> 1] + at[n >> 1]) / 2;
};
function sevenFor(s, bb) {
  const mid = middle(s);
  if (!(bb > 0) || !mid) return null;
  return Math.min(1000, Math.max(10, Math.round((3 * bb * Math.sqrt(mid / (100 * bb))) / 10) * 10));
}
// The blinds go with the stacks too, in the same look, along BLINDS: each big blind comes in where the same square root from 20 at 2,000 chips reaches
// it (30 at 4,500, 40 at 8,000, 50 at 12,500, 60 at 18,000, 80 at 32,000, 100 at 50,000, 150, 200), and goes down again only once the
// middle stack is a quarter under that, so they don't flip back and forth. Never under 10/20.
const BLINDS = [20, 30, 40, 50, 60, 80, 100, 150, 200];
function blindsFor(mid, had) {
  const at = (bb) => 2000 * (bb / 20) ** 2, up = BLINDS.filter((bb) => mid >= at(bb)).pop() || BLINDS[0];
  return !mid ? had : up >= had ? up : BLINDS.filter((bb) => bb <= had && mid >= at(bb) * 0.75).pop() || BLINDS[0];
}
const bbOf = (s, cur) => cur?.bS?.[0]?.[1] || s?.state?.bigBlind; // (the settings have the blinds as bS: [[small, big, …]], the room as bigBlind)
const farOff = (each, had) => !!each && Math.abs(each - had) >= had / 5;
async function sizeGame(s) {
  const room = s.roomId, h = s.hand, now = Date.now(), had = state.seven[room] ?? SEVEN, hadBB = state.blinds[room] ?? BLINDS[0];
  if (state.setUp[room] !== SETUP_SIG || otherOwner(s) || s.settingUp || lastOf(GAME_KINDS, s.gameId) || now < (s.sizedAt || 0)) return;
  if (!h?.status || (h.status === "inProgress" && h.gT?.[1] !== HAND_OVER)) return;
  const fixed = !!(state.noSeven[room] || state.sevenSet[room]), mine = bbOf(s) === hadBB; // (blinds the host typed stay, and so does a bounty)
  if (bbOf(s) && (!mine || blindsFor(middle(s), hadBB) === hadBB) && (fixed || !farOff(sevenFor(s, bbOf(s)), had))) return;
  s.settingUp = true; s.sizedAt = now + 60e3;
  try {
    const cur = await roomConfigs(s);
    if (!cur) return;
    const was = bbOf(s, cur), bb = was === hadBB && cur.bS?.length === 1 ? blindsFor(middle(s), hadBB) : was; // (a schedule of levels is left alone)
    const fit = sevenFor(s, bb), each = !fixed && cur.sevenDeuceBounty === had && farOff(fit, had) ? fit : null;
    if (bb === was && !each) { s.sizedAt = now + SIZE_EVERY; return; }
    const r = await pnPost(`/games/${room}/update_game`, { ...cur, ...(bb !== was ? { bS: [[bb / 2, bb, ...cur.bS[0].slice(2)]] } : {}), ...(each ? { sevenDeuceBounty: each } : {}) }, s);
    log("size", s.gameId, `middle stack ${Math.round(middle(s))}: blinds ${was / 2}/${was} → ${bb / 2}/${bb}, 72 ${had} → ${each || had}`, r.ok ? "ok" : `(${r.status}) ${String(r.text || "").replace(/\s+/g, " ").slice(0, 160)}`);
    if (!r.ok) return;
    if (bb !== was) state.blinds[room] = bb;
    if (each) state.seven[room] = each;
    for (const k of Object.keys(state.blinds).slice(0, -100)) delete state.blinds[k];
    s.sizedAt = now + SIZE_EVERY; saveState();
    const live = socks.get(s.gameId); if (!live) return;
    if (bb !== was) tell(live, `Blinds now ${count(bb / 2)}/${count(bb)}, to go with the stacks`);
    if (each) tell(live, `72 now pays ${count(each)} each, to go with the stacks`);
  } finally { s.settingUp = false; }
}
// The page's Bomb pots switch. PokerNow's names: gM is the game ("th" hold'em, "omaha" PLO), bombPotProbability a % of hands.
const BOMB_ON = { gM: "omaha", bombPot: true, bombPotProbability: 100, bombPotBBQty: 5 };
const BOMB_OFF = { gM: "th", bombPot: false, bombPotProbability: 5, bombPotBBQty: 5 };
// Whose room it is: with someone else its owner, the bot can't set it up, let anyone in or deal. Said once, and only before the
// first hand (after that, a new room would take the game away from people playing); the site has another made.
// Mid-game the site says who has it (host, in reportTable), since only they can give it back; then the settings go on again
// (PokerNow drops the PokerNow Plus ones, 7-2 and bomb pots, when it changes hands).
const otherOwner = (s) => (s.me && s.state?.ownerID && s.state.ownerID !== s.me ? s.state.players?.[s.state.ownerID]?.name || "someone else" : "");
function checkOwner(s) {
  const st = s.state, other = otherOwner(s);
  if (st?.ownerID && s.me && other !== (s.other || "")) {
    log("owner", s.gameId, other ? `is ${other} now (${st.ownerID}), not us` : "is us again");
    s.other = other;
    if (other) { delete state.setUp[s.roomId]; saveState(); } else { s.setUpTries = 0; s.setUpAt = 0; s.lostSaid = false; }
    reportTable(s);
  }
  if (s.lostSaid || !other || st.gN) return;
  s.lostSaid = true;
  log("room", s.gameId, "belongs to someone else now - asking for a new one");
  state.reports.push({ payload: { kind: "lost", gameId: s.gameId, roomId: s.roomId, ok: true }, at: Date.now() });
  saveState(); flushReports();
}
async function setUpRoom(s) {
  if (state.setUp[s.roomId] === SETUP_SIG || otherOwner(s) || s.settingUp || lastOf(GAME_KINDS, s.gameId) || Date.now() < s.setUpAt || s.setUpTries >= SETUP_TRIES) return;
  s.settingUp = true; s.setUpAt = Date.now() + SETUP_EVERY; s.setUpTries++;
  const want = { ...GAME_DEFAULTS, ...(state.bomb[s.roomId] ? BOMB_ON : {}), sevenDeuceBounty: state.noSeven[s.roomId] ? null : state.seven[s.roomId] ?? SEVEN }; // (what's been switched on the page stays)
  try {
    let now = await roomConfigs(s), r = null;
    if (now && !has(now, want)) {
      r = await pnPost(`/games/${s.roomId}/update_game`, { ...now, ...want }, s);
      now = r.ok ? await roomConfigs(s) : null;
    }
    if (has(now, want)) {
      state.setUp[s.roomId] = SETUP_SIG;
      for (const k of Object.keys(state.setUp).slice(0, -100)) delete state.setUp[k];
      saveState();
      log("settings", s.gameId, "set", JSON.stringify(want));
    } else log("settings", s.gameId, "not set", r ? `(${r.status}) ${String(r.text || "").replace(/\s+/g, " ").slice(0, 160)}` : "- couldn't read them");
  } finally { s.settingUp = false; }
}

// Bomb pots, PLO or the 7-2 bounty on or off, from the next hand (PokerNow holds a change made mid-hand until then). state.bomb
// keeps the game that was on (room → gM), for turning bomb pots off; PLO or hold'em ends them. state.noSeven: rooms with the
// bounty off, for setUpRoom. Doing the same job twice changes nothing the second time.
async function setGame(job) {
  const s = socks.get(job.gameId), url = `/games/${job.roomId}/update_game`, room = job.roomId;
  for (let i = 0; i < 100 && s?.settingUp; i++) await sleep(200); // (update_game takes the whole form, so one at a time)
  const read = async () => (await roomConfigs(job)) || (await sleep(800), roomConfigs(job)) || (await sleep(2500), roomConfigs(job)); // (it turns away a few requests in quick succession)
  const cur = await read();
  if (!cur) return { ok: false, error: "Couldn't read the PokerNow room's settings — try again" };
  const was = state.bomb[room] || (!cur.bombPot && cur.gM) || BOMB_OFF.gM;
  const on = job.on ?? !{ seven: cur.sevenDeuceBounty, plo: cur.gM === "omaha" && !cur.bombPot, bomb: cur.bombPot }[job.kind]; // (a toggle in the chat: the other way)
  const each = job.kind === "seven" && on ? job.each || cur.sevenDeuceBounty || sevenFor(s, bbOf(s, cur)) || SEVEN : null; // (on already: as it is)
  const want = job.kind === "seven" ? { sevenDeuceBounty: each }
    : job.kind === "plo" ? { ...BOMB_OFF, gM: on ? "omaha" : "th" }
    : on ? BOMB_ON : { ...BOMB_OFF, gM: was };
  if (!has(cur, want)) {
    const r = await pnPost(url, { ...cur, ...want }, job);
    if (!r.ok) { log(job.kind, job.gameId, `(${r.status})`, String(r.text || "").replace(/\s+/g, " ").slice(0, 160)); return { ok: false, error: `PokerNow didn't change the game${r.status ? ` (${r.status})` : ""} — try again` }; }
    const now = await read(); // (can't be read back: PokerNow did say yes)
    if (now && !has(now, want)) return { ok: false, error: "PokerNow didn't keep the change — try again" };
  }
  if (job.kind === "seven") { if (on) { delete state.noSeven[room]; if (job.each || !cur.sevenDeuceBounty) state.seven[room] = each; if (job.each) state.sevenSet[room] = true; } else { state.noSeven[room] = true; delete state.sevenSet[room]; } } // (sevenSet: an amount somebody typed, so it isn't sized)
  else if (job.kind === "bomb" && on) state.bomb[room] = was; else delete state.bomb[room];
  for (const m of [state.bomb, state.noSeven, state.seven, state.sevenSet]) for (const k of Object.keys(m).slice(0, -100)) delete m[k];
  return { ok: true, on, ...(each ? { each } : {}) };
}

// The page's Pause switch: PokerNow's own pause button (UP; UR to go on), which stops the clock where it is, mid-hand too.
// The room's state says when it's taken (uP), so a pause that's on already is just said to be on.
async function setPause(job) {
  const s = socks.get(job.gameId), is = () => !!s?.state?.uP === job.on;
  for (let i = 0; i < 40 && !s?.state?.status; i++) await sleep(200); // (just connected)
  if (!s?.state?.status || s.ws?.readyState !== 1) return { ok: false, error: "The PokerNow room isn't connected — try again" };
  if (is()) return { ok: true };
  if (job.on && s.state.status !== "inProgress") return { ok: false, error: "No hands are being dealt right now, so there's nothing to pause" };
  for (let i = 0; i < 120; i++) { // six seconds: tapped again every 1.5, the room's state asked for every 0.2
    if (i % 30 === 0) act(s, { type: job.on ? "UP" : "UR" });
    if (i % 4 === 1) { s.rupAt = Date.now(); act(s, { type: "RUP" }); }
    await sleep(50);
    if (is()) return { ok: true };
  }
  return { ok: false, error: `PokerNow didn't ${job.on ? "pause" : "go on"} — try again` };
}

// Nobody kicks the site's owner: the PokerNow account the bot is signed in with, and any player of theirs the site knows.
const noKick = (s, id) => !!s && (id === s.me || !!s.owners?.has(id));
const seated = (p) => !!p && ["inGame", "standingUp", "waitingNextGameToEnter"].includes(p.status);
// Kicked on the page: out of their seat, after the hand if one's on (PokerNow cashes them out with what they have then). Not
// there any more is fine too. Only the once: they can ask for a seat again after.
async function doKick(job) {
  let st = socks.get(job.gameId)?.state;
  if (!st?.status || !st.ownerID) try { st = await socketState(job); } catch (e) { return { ok: false, error: `Couldn't reach the PokerNow room (${e.message})` }; }
  for (const p of (job.ids || []).map((id) => st?.players?.[id]).filter(Boolean)) {
    const asks = p.status === "requestedGameIngress";
    if (!asks && !seated(p)) continue; // watching, or leaving already
    if (noKick(socks.get(job.gameId), p.id)) return { ok: false, error: `${p.name || "They"} can't be kicked` };
    if (p.id === st.ownerID) return { ok: false, error: "They own the PokerNow room, so PokerNow won't let them be kicked" };
    const r = await pnPost(`/games/${job.roomId}/${asks ? "reject_player" : "remove_player"}`, { playerID: p.id }, job);
    if (!r.ok) {
      log("kick", job.gameId, p.name || p.id, p.status, `(${r.status})`, String(r.text || "").replace(/\s+/g, " ").slice(0, 160));
      return { ok: false, error: p.status === "waitingNextGameToEnter" ? "They're only just sitting down — try again after this hand" : `PokerNow didn't take them off${r.status ? ` (${r.status})` : ""} — try again` };
    }
    log("kick", job.gameId, p.name || p.id, st.status === "inProgress" ? "leaves after this hand" : "off the table");
  }
  return { ok: true };
}

// A player's stack, set on the page. PokerNow's own Set goes in its ledger as a "reset", but chips added are bought in and chips
// removed are cashed out, which is what the site's sync reads: so it's the difference that's added or removed. PokerNow puts
// a change made mid-hand in with the next hand, so it's worked out once this one is over and the pot is in someone's stack
// (gT[1], the street, is 5 while the result shows, for 3 to 6 seconds), or at once with no hand on or for someone who isn't in it.
const HAND_OVER = 5, STACK_MS = 9.5 * 60e3;
const newestStack = new Map(); // room:player → the last change asked for: an older one still waiting gives way to it
// room:player → the hand their chips were last changed in: PokerNow keeps one change a player till the next hand, so another waits for it
const changedIn = new Map(), changing = new Set(); // (changing: one is being put in right now)
const oneIn = (key, hand) => changing.has(key) || (hand?.status === "inProgress" && hand.gN != null && changedIn.get(key) === hand.gN);
const chipsWait = (key, p, hand) => oneIn(key, hand) || (hand.status === "inProgress" && hand.gT?.[1] !== HAND_OVER && p.status !== "waitingNextGameToEnter");
// Adds chips to a player's stack, or takes them off (by < 0). PokerNow turns some requests down when several come at once, as they do when a
// hand ends: asked again a few times, unless there was no answer at all (it may have gone in). With no hand on, done once the new stack shows.
async function changeChips(job, p, by) {
  const key = `${job.roomId}:${p.id}`, at = () => socks.get(job.gameId), hand = at()?.hand;
  changing.add(key); changedIn.set(key, hand?.gN);
  try {
    let r;
    for (let i = 0; i < 4; i++) {
      if (i) await sleep(400 * i + Math.random() * 300);
      r = await pnPost(`/games/${job.roomId}/update_player`, { playerID: p.id, stackChange: Math.abs(by), stackChangeMode: by > 0 ? "add" : "remove" }, job);
      if (r.ok || !([403, 429].includes(r.status) || r.status >= 500)) break;
    }
    if (!r.ok && r.status) changedIn.delete(key);
    const s = at();
    if (r.ok && s?.hand?.status !== "inProgress") for (let i = 0; i < 30 && at()?.state?.players?.[p.id]?.stack === p.stack; i++) { if (i % 5 === 0) { s.rupAt = Date.now(); act(s, { type: "RUP" }); } await sleep(100); }
    return r;
  } finally { changing.delete(key); }
}
async function doStack(job) {
  const key = `${job.roomId}:${job.pnId}`, end = Date.now() + STACK_MS, since = Date.now();
  newestStack.set(key, job.stackId);
  for (; Date.now() < end; await sleep(50)) {
    if (stop) return null; // (asked for again once the bot's back)
    if (newestStack.get(key) !== job.stackId) return { ok: false, error: "Changed again since" };
    const s = socks.get(job.gameId), st = s?.state, hand = s?.hand;
    if (!st?.players || !hand?.status || s.ws?.readyState !== 1) { if (!s && Date.now() - since > 15000) break; continue; }
    const p = st.players[job.pnId];
    if (!p || !["inGame", "standingUp", "waitingNextGameToEnter"].includes(p.status)) return { ok: false, error: "They aren't at the PokerNow table any more" };
    if (chipsWait(key, p, hand)) continue;
    const by = job.cents - (p.stack || 0);
    if (!by) return { ok: true };
    const r = await changeChips(job, p, by);
    log("stack", job.gameId, p.name || p.id, p.stack || 0, "→", job.cents, r.ok ? "ok" : `(${r.status}) ${String(r.text || "").replace(/\s+/g, " ").slice(0, 160)}`);
    return r.ok ? { ok: true } : { ok: false, error: `PokerNow didn't change the stack${r.status ? ` (${r.status})` : ""} — try again` };
  }
  return { ok: false, error: "The hand didn't end in time — try again" };
}

// "!topup2000" in the chat: chips for whoever typed it, in once the hand is over like a stack above (PokerNow's ledger has them as
// bought in), up to TOPUP_OVER more than the deepest other stack at the table: past that, as many as fit. More asked for before
// they're in is added on. "!topup-2000" takes chips off the same way (the ledger has them as cashed out), down to STACK_LEAST.
const TOPUP_OVER = 10000, STACK_LEAST = 2000, topping = new Map(); // room:player → { chips } waiting
async function chatTopup({ gameId, roomId }, id, chips, name, said) {
  const key = `${roomId}:${id}`, end = Date.now() + STACK_MS;
  if (!chips) return;
  const soon = (n) => (n > 0 ? `Topping ${name} up ${count(n)} after this hand` : n < 0 ? `Taking ${count(-n)} off ${name} after this hand` : `${name}'s stack stays as it is`);
  if (topping.has(key)) { const had = topping.get(key); had.chips += chips; had.told = true; return said(soon(had.chips)); }
  const ask = { chips }; topping.set(key, ask);
  try {
    for (; Date.now() < end && !stop; await sleep(50)) {
      const s = socks.get(gameId), st = s?.state, hand = s?.hand;
      if (!s || s.roomId !== roomId) return;
      if (!st?.players || !hand?.status || s.ws?.readyState !== 1) continue;
      const p = st.players[id];
      if (!seated(p)) return said(`${name} left, so no ${ask.chips < 0 ? "change" : "top-up"}`);
      if (chipsWait(key, p, hand)) { if (!ask.told) { ask.told = true; said(soon(ask.chips)); } continue; }
      if (!ask.chips) return; // (up and down by the same)
      const deepest = Math.max(0, ...Object.values(st.players).filter((o) => o.id !== id && seated(o)).map((o) => o.stack || 0));
      const off = ask.chips < 0, by = off ? -Math.min(-ask.chips, Math.max(0, (p.stack || 0) - STACK_LEAST)) : Math.min(ask.chips, deepest + TOPUP_OVER - (p.stack || 0));
      topping.delete(key); // (asked for from here on: a new one, with the next hand)
      if (off && !by) return said(`${name} can't go under ${count(STACK_LEAST)}. To cash out, leave the table`);
      if (!off && by <= 0) return said(`${name} can't top up: 10,000 over the next deepest stack is the most`);
      const r = await changeChips(s, p, by);
      log("topup", gameId, p.name || id, by, "chips from the chat", r.ok ? "in" : `not in (${r.status}) ${String(r.text || "").replace(/\s+/g, " ").slice(0, 160)}`);
      if (off) return said(!r.ok ? `${name}'s stack didn't change. Try again` : `Took ${count(-by)} off ${name}${by > ask.chips ? `, down to ${count(STACK_LEAST)}` : ""}`);
      return said(!r.ok ? `${name}'s top-up didn't go in. Try again` : `Topped ${name} up ${count(by)}${by < ask.chips ? ", the most allowed" : ""}`);
    }
    if (!stop) said(`${name}'s ${ask.chips < 0 ? "stack didn't change" : "top-up didn't go in"}: the hand didn't end in time`);
  } finally { if (topping.get(key) === ask) topping.delete(key); }
}

// The page's switches, kicks and stacks, each on its own (a stack waits for its hand to end): do it, and say how it went. A job
// that comes again while it's on is left alone; one that comes again after changes nothing (a stack isn't changed twice).
const ASKED = { bomb: setGame, plo: setGame, seven: setGame, pause: setPause, kick: doKick, stack: doStack };
const running = new Map(); // the job → its promise
// A table's pause goes on once the one before it is done, so the last tap wins; the same for the ones that change the
// room's settings, among themselves (each sends PokerNow's whole form).
const GAME_KINDS = ["bomb", "plo", "seven"];
const lastOf = (kinds, gameId) => [...running.values()].filter((x) => kinds.includes(x.kind) && x.gameId === gameId).pop()?.done;
function startJob(job, run) {
  const id = `${job.kind}:${job[`${job.kind}Id`]}`;
  if (running.has(id)) return;
  const before = GAME_KINDS.includes(job.kind) ? lastOf(GAME_KINDS, job.gameId) : job.kind === "pause" ? lastOf(["pause"], job.gameId) : null;
  const done = (before ? before.then(() => run(job)) : run(job)).catch((e) => log(job.kind, job.gameId, "error:", e.message)).finally(() => running.delete(id));
  running.set(id, { kind: job.kind, gameId: job.gameId, done });
  done.then(flushReports);
}
async function runAsked(job) {
  const key = `${job.gameId}:${job.stackId}`;
  if (job.kind === "stack" && state.done[key]) { if (!state.reports.some((x) => x.payload.stackId === job.stackId)) state.reports.push({ payload: state.done[key], at: Date.now() }); return; }
  let r;
  try { r = await ASKED[job.kind](job); } catch (e) { r = { ok: false, error: e.message || "Couldn't change the game" }; }
  if (!r) return;
  const id = `${job.kind}Id`;
  const payload = { kind: job.kind, gameId: job.gameId, [id]: job[id], ok: r.ok, ...(r.ok ? {} : { error: r.error.slice(0, 160) }) };
  if (job.kind === "stack") state.done[key] = payload;
  state.reports.push({ payload, at: Date.now() });
  saveState();
  log(job.kind, job.gameId, r.ok ? (job.on === undefined ? "done" : job.on ? "on" : "off") : `failed: ${r.error}`);
}

// ---------- seat shuffles ----------
// Every room, every SHUFFLE_MIN minutes on the clock (see clock.mjs), after the hand being played then; config.json's
// `shuffle` ({ gameId: minutes }, read live) sets another number for one game, or 0 for never. PokerNow has no timed shuffle of
// its own, only the host's Shuffle Seats button, and only in a stopped game, so: Stop after the hand (TSG), Shuffle Seats
// (RS), Start Game. (A restart draws a new dealer and forgives missed blinds.) `stopping` is saved, so a bot restarted
// halfway still deals again. A stop the host made is left alone.
const SHUFFLE_MIN = 30; // (and whenever someone types "sshuffle" in the chat)
function shuffleEvery(gameId) {
  try {
    const min = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")).shuffle?.[gameId];
    return Number.isFinite(min) && min >= 0 ? min : SHUFFLE_MIN;
  } catch { return SHUFFLE_MIN; }
}
const act = (s, action) => { try { s.ws.send(`42["action",${JSON.stringify(action)}]`); } catch {} };
// Taps Shuffle Seats SHUFFLE_TAPS times, reading the seats back after each tap, and logs how many players ended up
// somewhere new. If nobody moved at all it goes round again (twice at most), then lets the game go on.
const SHUFFLE_TAPS = 7;
const seatsOf = (s) => new Map((s.state?.seats || []).map(([seat, id]) => [id, seat]));
const movedFrom = (a, b) => [...b].filter(([id, seat]) => a.has(id) && a.get(id) !== seat).length;
async function shuffleSeats(s) {
  const first = seatsOf(s);
  for (let round = 1; round <= 3; round++) {
    let prev = seatsOf(s), changed = 0, taps = 0;
    for (; taps < SHUFFLE_TAPS && s.state?.status === "waiting"; taps++) {
      act(s, { type: "RS" });
      await sleep(400);
      s.rupAt = Date.now(); act(s, { type: "RUP" });
      await sleep(500);
      const cur = seatsOf(s);
      if (movedFrom(prev, cur)) changed++;
      prev = cur;
    }
    const moved = movedFrom(first, prev);
    log("shuffle", s.gameId, `tapped ${taps} times, seats changed after ${changed}; ${moved} of ${prev.size} players in a new seat`);
    if (changed || s.state?.status !== "waiting") return;
  }
  log("shuffle", s.gameId, "SEATS DID NOT MOVE");
}
// Stops the game after this hand for a shuffle; shuffleTick does the rest. Not while it's stopped, stopping or paused, or with two playing.
function startShuffle(s) {
  const st = s.state, h = (state.shuffle[s.roomId] ||= { last: Date.now() });
  if (h.stopping || s.ws?.readyState !== 1 || st?.status !== "inProgress" || st.sG || st.uP || Object.values(st.players || {}).filter((p) => p.status === "inGame").length < 3) return false;
  h.stopping = Date.now(); s.shuffledAt = 0; saveState();
  act(s, { type: "TSG", decision: true });
  log("shuffle", s.gameId, "stopping after this hand");
  return true;
}
function shuffleTick(s) {
  const st = s.state, now = Date.now();
  if (!st || s.ws?.readyState !== 1) return;
  let h = state.shuffle[s.roomId];
  const min = shuffleEvery(s.gameId);
  if (!min && !h?.stopping) { if (h) h.last = now; return; } // (switched on again: from the next mark, not one that's just gone by)
  if (!h) {
    if (st.status !== "inProgress") return; // nothing before the first hand
    h = state.shuffle[s.roomId] = { last: now };
    for (const k of Object.keys(state.shuffle).slice(0, -100)) delete state.shuffle[k];
    saveState();
    log("shuffle", s.gameId, "every", min, "min");
  }
  if (!h.stopping) {
    if (shuffleDue(h.last, now, min)) startShuffle(s);
    return;
  }
  if (now - s.rupAt > 3000) { s.rupAt = now; act(s, { type: "RUP" }); }
  if (st.status === "waiting") {
    if (s.shuffling) return;
    if (!s.shuffledAt) {
      s.shuffling = true;
      shuffleSeats(s).catch((e) => log("shuffle", s.gameId, "error:", e.message)).finally(() => { s.shuffling = false; s.shuffledAt = Date.now(); });
      return;
    }
    if (now - s.shuffledAt < 1500 || now - s.startAt < 10000) return;
    s.startAt = now;
    pnPost(`/games/${s.roomId}/start-game`, {}, s).then((r) => {
      log("shuffle", s.gameId, r.ok ? "dealing again" : `not restarted (${r.status}) ${String(r.text || "").replace(/\s+/g, " ").slice(0, 160)}`);
    });
  } else if (s.shuffledAt || (!st.sG && now - h.stopping > 30000)) { // dealing again, or the host called the stop off
    h.last = now; delete h.stopping; s.shuffledAt = 0; saveState();
  }
}
setInterval(() => { for (const s of socks.values()) shuffleTick(s); }, 2000).unref();

// ---------- top-ups ----------
async function doTopup(job) {
  let st;
  try { st = await socketState({ roomId: job.roomId, npt: job.npt, socketPass: job.socketPass }); }
  catch (e) { return { ok: false, error: `Couldn't reach the PokerNow room (${e.message})` }; }
  const players = Object.values(st?.players || {});
  const rank = (p) => (p.status === "inGame" ? 3 : p.status === "waitingNextGameToEnter" ? 2 : p.status === "requestedGameIngress" ? 1 : 0);
  const find = () => {
    let p = job.pnId ? players.find((x) => x.id === job.pnId) : null;
    if (p) return p;
    const want = new Set([job.nick, job.name].filter(Boolean).map((x) => String(x).trim().toLowerCase()));
    return players.filter((x) => want.has(String(x.name || "").trim().toLowerCase())).sort((a, b) => rank(b) - rank(a) || (b.stack || 0) - (a.stack || 0))[0] || null;
  };
  let p = find();
  if (!p) return { ok: false, error: "I couldn't find you at the PokerNow table — sit down with your name here as your PokerNow nickname, then try again" };
  if (p.status === "requestedGameIngress") {
    // waiting for a seat the site's line hasn't given them yet (see reportTable): no getting in this way either
    // (nor before the site has said who may sit, after a restart, say: it may be holding the seat for someone else)
    if (isKicked(socks.get(job.gameId), p)) return { ok: false, error: "An admin took you off this table" };
    if (gateAllows(socks.get(job.gameId), p.id) !== true) return { ok: false, error: "You're still waiting for a seat — top up once you're sitting at the PokerNow table" };
    // still waiting to be let in: let them in with their stack plus the top-up
    const stack = (Number.isInteger(p.stack) && p.stack > 0 ? p.stack : 1000) + job.cents;
    const r = await pnPost(`/games/${job.roomId}/approve_player`, { playerID: p.id, stackChange: stack }, job);
    if (r.ok) return { ok: true, pnId: p.id };
    try { st = await socketState({ roomId: job.roomId, npt: job.npt, socketPass: job.socketPass }); } catch {}
    const again = Object.values(st?.players || {}).find((x) => x.id === p.id);
    if (again && (again.status === "inGame" || again.status === "waitingNextGameToEnter")) p = again;
    else return { ok: false, error: "PokerNow didn't let you in — try again in a moment" };
  }
  if (p.status !== "inGame" && p.status !== "waitingNextGameToEnter") return { ok: false, error: "Sit down at the PokerNow table first, then top up" };
  // one from the chat, or a stack set, is going in with the next hand: after that (the site gives this 90 seconds)
  const key = `${job.roomId}:${p.id}`, busy = () => oneIn(key, socks.get(job.gameId)?.hand);
  for (const end = Date.now() + 75000; busy() && Date.now() < end && !stop;) await sleep(100);
  if (busy()) return { ok: false, error: "Your last chips go in when this hand ends — top up again after that" };
  const r = await changeChips(job, p, job.cents);
  if (!r.ok) return { ok: false, error: `PokerNow didn't add the chips${r.status ? ` (${r.status})` : ""} — try again` };
  return { ok: true, pnId: p.id };
}

// One room per game: a job that comes again (its report was still on its way, say) gets the room already made, not another.
async function runRoomJob(job) {
  if (state.made[job.gameId] && state.made[job.gameId].room !== job.gone) { // (gone: PokerNow has dropped that one since)
    if (!state.reports.some((x) => x.payload.kind === "room" && x.payload.gameId === job.gameId)) { state.reports.push({ payload: state.made[job.gameId], at: Date.now() }); saveState(); }
    return log("room", job.gameId, "already made:", state.made[job.gameId].room);
  }
  const owner = job.owner || config.owner || "";
  log("making the room for", job.gameId, "as", owner || "(no name)");
  let r;
  try { r = owner ? await makeRoom(owner) : { ok: false, error: "No owner name" }; }
  catch (e) { r = { ok: false, error: e.message }; }
  const payload = r.ok
    ? { kind: "room", gameId: job.gameId, ok: true, room: r.room, npt: r.npt, ...(r.apt ? { apt: r.apt } : {}), socketPass: r.socketPass }
    : { kind: "room", gameId: job.gameId, ok: false, error: String(r.error || "PokerNow didn't make the room").slice(0, 160) };
  if (r.ok) {
    state.made[job.gameId] = payload;
    for (const k of Object.keys(state.made).slice(0, -10)) delete state.made[k];
  }
  state.reports.push({ payload, at: Date.now() });
  saveState();
  log("room", r.ok ? r.room : `failed: ${payload.error}`);
}
async function runTopupJob(job) {
  const key = `${job.gameId}:${job.topupId}`;
  if (state.done[key]) {
    if (!state.reports.some((x) => x.payload.kind === "topup" && x.payload.topupId === job.topupId)) { state.reports.push({ payload: state.done[key], at: Date.now() }); saveState(); }
    return;
  }
  log("topup", job.gameId, job.name, job.cents, "chips");
  let r;
  try { r = await doTopup(job); } catch (e) { r = { ok: false, error: e.message || "Couldn't add the chips" }; }
  const payload = { kind: "topup", gameId: job.gameId, topupId: job.topupId, ok: !!r.ok, ...(r.pnId ? { pnId: r.pnId } : {}),
    ...(r.ok ? {} : { error: String(r.error || "Couldn't add the chips").slice(0, 160) }) };
  state.done[key] = payload;
  const keys = Object.keys(state.done);
  for (const k of keys.slice(0, Math.max(0, keys.length - 500))) delete state.done[k];
  state.reports.push({ payload, at: Date.now() });
  saveState();
  log("topup", r.ok ? "added" : `failed: ${payload.error}`);
}

// Rooms are made one at a time and on the side: making one takes from ten seconds to a few minutes, and the tables already
// on (seats, top-ups, shuffles) can't wait for it. The report goes out with the next tick.
const making = new Map(); // gameId → promise
let lastRoom = Promise.resolve();
function startRoomJob(job) {
  if (making.has(job.gameId)) return;
  const p = lastRoom.then(() => runRoomJob(job)).catch((e) => log("room", job.gameId, "error:", e.message)).finally(() => making.delete(job.gameId));
  making.set(job.gameId, p); lastRoom = p;
}

async function tick() {
  const late = state.reports[0];
  await flushReports();
  if (late && state.reports[0] === late) return 2000;
  let out;
  const asked = Date.now();
  try {
    const { res, data } = await api(`/api/pn/next?hold=1${DOES && `&for=${DOES}`}`); // (with a room on, the site answers as soon as there's something to do)
    if (!res.ok) { log("next got", res.status, data?.error || ""); return 5000; }
    out = data;
  } catch (e) { log("next error:", e.message); return 3000; }
  onNow = Array.isArray(out.on) ? out.on : [];
  syncRooms(Array.isArray(out.rooms) ? out.rooms : []); roomsTick();
  for (const job of out.jobs || []) {
    if (job.kind === "room") startRoomJob(job);
    else if (job.kind === "topup") startJob(job, runTopupJob);
    else if (Object.hasOwn(ASKED, job.kind)) startJob(job, runAsked);
  }
  if (out.live) return Math.max(0, 300 - (Date.now() - asked));
  return making.size ? 1000 : Math.max(1000, Number(out.waitMs) || 15000);
}

// A git pull on the machine updates this folder but doesn't restart the bot, so a pushed fix would otherwise wait for the
// next reboot. Between ticks (never mid-job), exit if the code changed; launchd or systemd starts the new code, and
// run.sh reinstalls dependencies if package-lock.json changed. Rooms and top-ups survive: sockets come back from
// /api/pn/next and undelivered reports are in state.json.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const codeHash = () => {
  const h = createHash("sha1");
  for (const f of ["bot.mjs", "clock.mjs", "package-lock.json", "run.sh"]) { try { h.update(fs.readFileSync(path.join(HERE, f))); } catch { h.update("-"); } }
  return h.digest("hex");
};
const CODE = codeHash();
let codeCheckedAt = Date.now();
function codeChanged() {
  if (Date.now() - codeCheckedAt < 30000) return false;
  codeCheckedAt = Date.now();
  return codeHash() !== CODE;
}

process.on("SIGTERM", () => { stop = true; });
process.on("SIGINT", () => { stop = true; });
log("pokernow-bot starting →", BASE, DOES === "tables" ? "· runs the tables" : `${DOES && "· makes the rooms "}· profile ${PROFILE}`);
while (!stop) {
  let wait = 3000;
  try { wait = await tick(); } catch (e) { log("tick error:", e.stack || e.message); wait = 4000; }
  if (!making.size && !running.size && codeChanged()) { log("code updated - restarting"); break; }
  for (let t = 0; t < wait && !stop; t += 200) await sleep(Math.min(200, wait - t));
}
await Promise.race([lastRoom, sleep(15000)]); // a room being made is saved before going
for (const s of socks.values()) if (s.chatAt) state.chatAt[s.roomId] = s.chatAt;
for (const k of Object.keys(state.chatAt).slice(0, -100)) delete state.chatAt[k];
saveState();
stop = true; clearInterval(ticking); // (or it would connect to the rooms again, and never be gone)
for (const s of socks.values()) closeSock(s);
try { browser?.close?.(); } catch {}
log("stopped");
setTimeout(() => process.exit(0), 3000).unref(); // launchd only starts it again once it's gone
