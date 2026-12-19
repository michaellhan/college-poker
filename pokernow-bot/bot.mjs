#!/usr/bin/env node
// pokernow-bot: the site's PokerNow host, running on the mini (launchd: local.pokernow-bot).
//
// Every few seconds it asks the Worker (GET /api/pn/next) what to do, does it, and reports back
// (POST /api/pn/report):
//   - room:  when an online game starts, make its PokerNow room in the site's Chrome profile (headed Chrome:
//            PokerNow's Turnstile won't pass headless) and report the link and host session. The tab stays on the
//            game, watching (not seated), and the bot accepts seat requests there.
//   - topup: add chips to a player's PokerNow stack (update_player) with the room's host session; the site then
//            counts it as a buy-in.
//
// Config: ~/Library/Application Support/pokernow-bot/config.json ({ url, key, owner?, port?, profile? })
// State:  ~/Library/Application Support/pokernow-bot/state.json (top-ups done, reports not yet delivered)
// Logs:   stdout (launchd writes ~/Library/Logs/pokernow-bot.log).
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright-core")); }
catch { console.error("playwright-core is missing: run npm ci in pokernow-bot/"); process.exit(1); }

const HOME = os.homedir();
const DIR = process.env.PNBOT_DIR || path.join(HOME, "Library", "Application Support", "pokernow-bot");
const CONFIG_PATH = process.env.PNBOT_CONFIG || path.join(DIR, "config.json");
const STATE_PATH = process.env.PNBOT_STATE || path.join(DIR, "state.json");
const CHROME = process.env.PNBOT_CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
const POKERNOW = "https://www.pokernow.com";

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
if (!config.url || !config.key) { console.error("config.json needs url and key"); process.exit(1); }
const BASE = String(config.url).replace(/\/+$/, "");
const PORT = config.port || 9342;
const PROFILE = config.profile || path.join(DIR, "chrome-profile");

// ---------- state that survives a restart ----------
function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
    return { done: s.done && typeof s.done === "object" ? s.done : {}, reports: Array.isArray(s.reports) ? s.reports : [] };
  } catch { return { done: {}, reports: [] }; }
}
const state = loadState();
function saveState() {
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  const tmp = STATE_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, STATE_PATH);
}

async function api(pathname, opts = {}) {
  const res = await fetch(BASE + pathname, {
    ...opts,
    headers: { "x-pn-key": config.key, ...(opts.body ? { "content-type": "application/json" } : {}), ...(opts.headers || {}) },
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return { res, data };
}

// Reports not yet delivered to the Worker go first, so nothing is done twice after a restart.
async function flushReports() {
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
        state.reports.shift(); saveState(); continue;
      }
      log("report got", res.status, "- will retry");
    } catch (e) { log("report error:", e.message, "- will retry"); }
    break;
  }
}

// ---------- Chrome (headed, the site's own PokerNow profile) ----------
let browser = null;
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
      "--mute-audio", "--window-size=1280,900", "about:blank"], { detached: true, stdio: "ignore" });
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
        const m = page.url().match(/pokernow\.com\/games\/([\w-]+)/);
        if (m && made?.gameID === m[1] && made?.socketPass) {
          const jar = await ctx.cookies(`${POKERNOW}/`), npt = jar.find((c) => c.name === "npt")?.value;
          const apt = jar.find((c) => c.name === "apt")?.value; // signed in to PokerNow: lets the account host its rooms
          if (npt) {
            for (const p of ctx.pages()) {
              if (p !== page && /\/games\/[\w-]+/.test(p.url())) await p.close().catch(() => {});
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
async function pnPost(pathname, body, session) {
  const cookie = `npt=${session.npt}${session.apt ? `; apt=${session.apt}` : ""}`;
  try {
    const r = await fetch(POKERNOW + pathname, {
      method: "POST",
      headers: { cookie, "content-type": "application/json", origin: POKERNOW, "user-agent": UA, accept: "application/json, text/plain, */*" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    return { ok: r.ok, status: r.status, text: await r.text() };
  } catch (e) { return { ok: false, status: 0, text: e.message || "network error" }; }
}
const socketUrl = ({ roomId, socketPass }) =>
  `wss://www.pokernow.com/socket.io/?gameID=${roomId}&firstConnection=true&layout=d&sp=${encodeURIComponent(socketPass)}&EIO=3&transport=websocket`;
const wsOpts = (npt) => ({ headers: { Origin: POKERNOW, Cookie: `npt=${npt}`, "User-Agent": UA } });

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
const socks = new Map(); // gameId → { roomId, npt, socketPass, ws, state, seen: Map(playerId → triedAt), rupAt, retryAt, tries }
function closeSock(s) { try { s.ws?.close(); } catch {} s.ws = null; s.state = null; }
function ensureSock(r, now) {
  let s = socks.get(r.gameId);
  if (s && (s.roomId !== r.roomId || s.npt !== r.npt || s.socketPass !== r.socketPass || s.apt !== r.apt)) { closeSock(s); socks.delete(r.gameId); s = null; }
  if (!s) {
    s = { gameId: r.gameId, roomId: r.roomId, npt: r.npt, apt: r.apt, socketPass: r.socketPass, ws: null, state: null, seen: new Map(), rupAt: 0, retryAt: 0, tries: 0 };
    socks.set(r.gameId, s);
  }
  if (s.ws || now < s.retryAt) return;
  let ws;
  try { ws = new WebSocket(socketUrl(r), wsOpts(r.npt)); } catch { s.retryAt = now + 5000; return; }
  s.ws = ws;
  ws.addEventListener("open", () => { s.tries = 0; try { ws.send("40"); } catch {} });
  ws.addEventListener("message", (ev) => onSock(s, String(ev.data)));
  ws.addEventListener("error", () => {});
  ws.addEventListener("close", () => {
    if (s.ws !== ws) return;
    s.ws = null; s.state = null;
    s.retryAt = Date.now() + Math.min(30000, 2000 * 2 ** Math.min(4, s.tries++));
  });
}
function syncRooms(rooms) {
  const now = Date.now(), want = new Map(rooms.map((r) => [r.gameId, r]));
  for (const r of rooms) ensureSock(r, now);
  for (const [id, s] of [...socks]) if (!want.has(id)) { closeSock(s); socks.delete(id); }
  for (const s of socks.values()) {
    if (s.ws && s.ws.readyState === 1 && now - s.rupAt > 20000) { s.rupAt = now; try { s.ws.send('42["action",{"type":"RUP"}]'); } catch {} }
  }
}
function onSock(s, d) {
  if (d === "2") { try { s.ws?.send("3"); } catch {} return; }
  if (!d.startsWith("42")) return;
  let ev, payload;
  try { [ev, payload] = JSON.parse(d.slice(2)); } catch { return; }
  if (ev === "registered" && payload?.gameState) { s.state = payload.gameState; acceptPending(s); }
  else if (ev === "rup" && payload) { s.state = payload; acceptPending(s); }
  else if (ev === "gC" && payload) {
    if (payload.players) { s.state = s.state || { players: {} }; s.state.players = s.state.players || {}; Object.assign(s.state.players, payload.players); acceptPending(s); }
    if (Date.now() - s.rupAt > 2000) { s.rupAt = Date.now(); try { s.ws?.send('42["action",{"type":"RUP"}]'); } catch {} }
  } else if (ev === "failed") log("socket", s.gameId, "failed:", JSON.stringify(payload).slice(0, 120));
}
function acceptPending(s) {
  const now = Date.now();
  for (const p of Object.values(s.state?.players || {})) {
    if (p.status !== "requestedGameIngress" || !p.id) continue;
    if (now - (s.seen.get(p.id) || 0) < 10000) continue;
    s.seen.set(p.id, now);
    const stack = Number.isInteger(p.stack) && p.stack > 0 ? p.stack : 1000;
    pnPost(`/games/${s.roomId}/approve_player`, { playerID: p.id, stackChange: stack }, s).then((r) => {
      log("seat", s.gameId, p.name || p.id, r.ok ? "accepted" : `not accepted (${r.status}) ${/just a moment|challenge-platform/i.test(r.text) ? "Cloudflare check" : String(r.text || "").replace(/\s+/g, " ").slice(0, 160)}`);
    });
  }
}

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
  const r = await pnPost(`/games/${job.roomId}/update_player`, { playerID: p.id, stackChange: job.cents, stackChangeMode: "add" }, job);
  if (!r.ok) return { ok: false, error: `PokerNow didn't add the chips${r.status ? ` (${r.status})` : ""} — try again` };
  return { ok: true, pnId: p.id };
}

async function runRoomJob(job) {
  const owner = job.owner || config.owner || "";
  log("making the room for", job.gameId, "as", owner || "(no name)");
  let r;
  try { r = owner ? await makeRoom(owner) : { ok: false, error: "No owner name" }; }
  catch (e) { r = { ok: false, error: e.message }; }
  const payload = r.ok
    ? { kind: "room", gameId: job.gameId, ok: true, room: r.room, npt: r.npt, ...(r.apt ? { apt: r.apt } : {}), socketPass: r.socketPass }
    : { kind: "room", gameId: job.gameId, ok: false, error: String(r.error || "PokerNow didn't make the room").slice(0, 160) };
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

async function tick() {
  await flushReports();
  if (state.reports.length) return 2000;
  let out;
  try {
    const { res, data } = await api("/api/pn/next");
    if (!res.ok) { log("next got", res.status, data?.error || ""); return 5000; }
    out = data;
  } catch (e) { log("next error:", e.message); return 3000; }
  syncRooms(Array.isArray(out.rooms) ? out.rooms : []);
  for (const job of out.jobs || []) {
    if (job.kind === "room") await runRoomJob(job);
    else if (job.kind === "topup") await runTopupJob(job);
    await flushReports();
  }
  return Math.max(1000, Number(out.waitMs) || 15000);
}

let stop = false;
process.on("SIGTERM", () => { stop = true; });
process.on("SIGINT", () => { stop = true; });
log("pokernow-bot starting →", BASE, "· profile", PROFILE);
while (!stop) {
  let wait = 3000;
  try { wait = await tick(); } catch (e) { log("tick error:", e.stack || e.message); wait = 4000; }
  for (let t = 0; t < wait && !stop; t += 200) await sleep(Math.min(200, wait - t));
}
for (const s of socks.values()) closeSock(s);
try { browser?.close?.(); } catch {}
log("stopped");
