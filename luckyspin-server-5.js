'use strict';
/* LuckySpin.gg server. No packages to install. Needs Node 18 or newer.
   Run:  node server.js     Then open the address it prints.
   Put this file, luckyspin.html (or index.html) and values.json in one folder. */
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const OWNER = (process.env.OWNER || 'etherrien127').toLowerCase();   // Roblox username that gets the Owner tab
const BOT_NAME = process.env.BOT_NAME || 'LSpinStorage1';
const BOT_USER_ID = process.env.BOT_USER_ID || '';                   // optional, makes the Join button deep-link
const BOT_PLACE_ID = process.env.BOT_PLACE_ID || '';                 // optional, Tap Simulator Reborn place id
const VALUES_URL = process.env.VALUES_URL || '';                     // optional JSON list: [{name,value,demand}]
const TOL = 0.1;
/* Playing the House: the House wins this percent of spins (default 53, so players win 47). Player vs Player stays 50/50.
   The page shows these odds to everyone. Change with the HOUSE_WIN_PERCENT setting on the host. */
const HOUSE_WIN_PCT = Math.min(99, Math.max(1, parseInt(process.env.HOUSE_WIN_PERCENT, 10) || 53));
const PLAYER_WIN_PCT = 100 - HOUSE_WIN_PCT;
const DIR = __dirname;
const DATA_FILE = path.join(process.env.DATA_DIR || DIR, 'data.json');
const VALUES_FILE = path.join(DIR, 'values.json');
/* Free online storage (Upstash Redis). Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN on the host. */
const REMOTE_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, '');
const REMOTE_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const REMOTE = !!(REMOTE_URL && REMOTE_TOKEN);
const REMOTE_KEY = 'luckyspin:db';
async function remoteCmd(cmd) {
  const r = await fetch(REMOTE_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + REMOTE_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd), signal: AbortSignal.timeout(15000) });
  const j = await r.json().catch(function () { return {}; });
  if (!r.ok || j.error) throw new Error(j.error || 'the database answered ' + r.status);
  return j.result;
}

/* ---------- storage ---------- */
let db = { users: {}, tokens: {}, vaults: {}, stock: {}, bets: [], results: [], requests: [], log: [], bot: { online: false }, muted: {}, nextId: 1 };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) {}
function fixBets() { db.bets.forEach(function (b) { if (!b.items) b.items = [{ slug: b.slug, qty: 1 }]; }); }
fixBets();
let saveTimer = null, remoteBusy = false, remoteDirty = false, remoteReady = false;
function prune() {
  if (db.requests.length > 1000) db.requests = db.requests.slice(-1000);
  const t = Object.keys(db.tokens);
  if (t.length > 3000) t.slice(0, t.length - 3000).forEach(function (k) { delete db.tokens[k]; });
}
async function pushRemote() {
  if (!REMOTE || !remoteReady || remoteBusy || !remoteDirty) return;
  remoteBusy = true; remoteDirty = false;
  let failed = false;
  try { await remoteCmd(['SET', REMOTE_KEY, JSON.stringify(db)]); }
  catch (e) { failed = true; remoteDirty = true; console.error('Could not save to the online database:', e.message); }
  remoteBusy = false;
  if (failed) setTimeout(pushRemote, 5000); else if (remoteDirty) pushRemote();
}
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(function () {
    saveTimer = null;
    prune();
    try { fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(db)); fs.renameSync(DATA_FILE + '.tmp', DATA_FILE); }
    catch (e) { if (!REMOTE) console.error('Could not save data:', e.message); }
    if (REMOTE) { remoteDirty = true; pushRemote(); }
  }, REMOTE ? 1500 : 300);
}
async function loadRemote() {
  for (let i = 1; i <= 5; i++) {
    try {
      const v = await remoteCmd(['GET', REMOTE_KEY]);
      if (v) { db = Object.assign(db, JSON.parse(v)); fixBets(); console.log('Loaded saved data from the online database.'); }
      else { console.log('The online database is empty, starting from the local data.'); remoteDirty = true; }
      remoteReady = true;
      pushRemote();
      return;
    } catch (e) { console.error('Online database not reachable (try ' + i + '):', e.message); await sleep(2000 * i); }
  }
  console.error('Could not reach the online database. Stopping so saved data is never overwritten.');
  process.exit(1);
}
let closing = false;
process.on('SIGTERM', async function () {
  if (closing) return; closing = true;
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(db)); } catch (e) {}
  try { if (REMOTE && remoteReady) await remoteCmd(['SET', REMOTE_KEY, JSON.stringify(db)]); } catch (e) { console.error('Final save failed:', e.message); }
  process.exit(0);
});
const nid = () => String(db.nextId++);
function logAction(text) { db.log.unshift({ text: text, t: Date.now() }); db.log = db.log.slice(0, 50); }

/* ---------- pet values ---------- */
let vals = { pets: [], updated: 0, source: 'saved' };
let byslug = {};
function slugify(n) { return String(n).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); }
function normalize(raw) {
  if (raw && !Array.isArray(raw)) raw = raw.pets || [];
  return raw.map(function (p) {
    return { slug: p.slug || slugify(p.name), name: p.name, value: Number(p.value) || 0, demand: Math.max(0, Math.min(5, Number(p.demand) || 0)), listed: p.listed !== false };
  });
}
function setValues(pets, source, updated) {
  vals = { pets: pets, updated: updated, source: source };
  byslug = {}; pets.forEach(function (p) { byslug[p.slug] = p; });
}
function loadValues() {
  if (!fs.existsSync(VALUES_FILE)) {
    fs.writeFileSync(VALUES_FILE, JSON.stringify([
      { name: 'Example Pet A', value: 100, demand: 3 },
      { name: 'Example Pet B', value: 105, demand: 2 },
      { name: 'Example Pet C', value: 500, demand: 4 }
    ], null, 1));
    console.log('Created values.json with example pets. Replace them with the real pet list.');
  }
  try {
    setValues(normalize(JSON.parse(fs.readFileSync(VALUES_FILE, 'utf8'))), 'saved', fs.statSync(VALUES_FILE).mtimeMs);
    if (vals.pets.some((q) => isVariant(q.slug))) lastVariantPull = fs.statSync(VALUES_FILE).mtimeMs;
  }
  catch (e) { console.error('Could not read values.json:', e.message); }
}
/* Pet values and demand come straight from Demand.gg (every page of its Tap Sim value list).
   Set VALUES_URL=off to stop that, or VALUES_URL=<json link> to use your own list instead. */
const DEMAND_LIST = 'https://www.demand.gg/tapsim-reborn/values/all';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
const DEMAND_PAGE = 'https://www.demand.gg/tapsim-reborn/values/pets/';
const isVariant = (slug) => /^(golden|diamond|rainbow)-/.test(slug);
function nameFromSlug(slug) {
  return slug.split('-').map(function (w) { return /^\d+m$/.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1); }).join(' ');
}
function toNumber(t) {
  const m = String(t).replace(/,/g, '').trim().match(/^([\d.]+)\s*([KMB])?$/i);
  if (!m) return 0;
  const mult = { K: 1e3, M: 1e6, B: 1e9 }[(m[2] || '').toUpperCase()] || 1;
  return Math.round(parseFloat(m[1]) * mult);
}
function parseDemandPage(html, seen) {
  const out = [];
  const re = /<a\b[^>]*href="(?:https:\/\/www\.demand\.gg)?\/tapsim-reborn\/values\/pets\/([a-z0-9-]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html))) {
    const slug = m[1];
    if (seen[slug]) continue;
    seen[slug] = true;
    const text = m[2].replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
    const v = text.match(/([\d][\d,]*(?:\.\d+)?\s?[KMB]?)\s+Exist count/i);
    const d = text.match(/Demand (\d) of 5/i);
    out.push({ slug: slug, name: nameFromSlug(slug), value: v ? toNumber(v[1]) : 0, demand: d ? parseInt(d[1], 10) : 0 });
  }
  return out;
}
async function pullDemand() {
  const seen = {}; let pets = [];
  for (let page = 1; page <= 40; page++) {
    const r = await fetch(DEMAND_LIST + (page > 1 ? '?page=' + page : ''), { headers: { 'User-Agent': UA, Accept: 'text/html' }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) throw new Error('Demand.gg answered ' + r.status);
    const found = parseDemandPage(await r.text(), seen);
    if (!found.length) break;
    pets = pets.concat(found);
    await sleep(700);
  }
  pets = pets.filter((p) => p.value > 0);
  if (pets.length < 20) throw new Error('only found ' + pets.length + ' pets, so the Demand.gg page layout may have changed');
  return pets;
}
const DEMAND_WORDS = { 'very high': 4, high: 3, medium: 2, low: 1 };
function parseVariantPage(html, slug) {
  const d = html.match(/Current value:\s*([\d][\d,]*(?:\.\d+)?\s?[KMB]?)/i);
  const descVal = d ? toNumber(d[1]) : 0;
  if (!descVal) return null;                       /* no value on Demand.gg, so the pet is left out */
  const b = html.match(/tokens\/64\.webp[^>]*>\s*(?:<[^>]+>\s*)*([\d][\d,]*)/);
  const bodyVal = b ? toNumber(b[1]) : 0;
  const value = bodyVal && Math.abs(bodyVal - descVal) / descVal <= 0.06 ? bodyVal : descVal;
  const w = html.match(/Demand:\s*(Very High|High|Medium|Low)/i);
  return { slug: slug, name: nameFromSlug(slug), value: value, demand: w ? DEMAND_WORDS[w[1].toLowerCase()] : 0 };
}
let lastVariantPull = 0, variantBusy = false;
async function pullVariants() {
  if (variantBusy || VALUES_URL) return;
  variantBusy = true;
  try {
    const bases = vals.pets.filter((p) => !isVariant(p.slug)), found = [];
    let failures = 0;
    for (const b of bases) {
      for (const v of ['golden', 'diamond', 'rainbow']) {
        const slug = v + '-' + b.slug;
        try {
          const r = await fetch(DEMAND_PAGE + slug, { headers: { 'User-Agent': UA, Accept: 'text/html' }, signal: AbortSignal.timeout(20000) });
          if (r.ok) { const pet = parseVariantPage(await r.text(), slug); if (pet) found.push(pet); failures = 0; }
          else if (r.status !== 404) throw new Error('Demand.gg answered ' + r.status);
        } catch (e) { if (++failures >= 5) throw e; }
        await sleep(400);
      }
    }
    const pets = vals.pets.filter((p) => !isVariant(p.slug)).concat(found);
    fs.writeFileSync(VALUES_FILE, JSON.stringify(pets, null, 1));
    setValues(pets, 'live', Date.now());
    lastVariantPull = Date.now();
    console.log('Gold, Diamond and Rainbow values updated: ' + found.length + ' pets with a value.');
  } catch (e) { console.error('Variant pull failed (keeping what we have):', e.message); }
  variantBusy = false;
}
async function pullValues() {
  if (VALUES_URL === 'off') return;
  try {
    let pets;
    if (VALUES_URL) {
      const r = await fetch(VALUES_URL, { signal: AbortSignal.timeout(15000) });
      pets = normalize(await r.json());
      if (!pets.length) throw new Error('empty list');
    } else {
      pets = normalize(await pullDemand());
      const have = {}; pets.forEach((q) => { have[q.slug] = true; });
      pets = pets.concat(vals.pets.filter((q) => isVariant(q.slug) && !have[q.slug]));
    }
    fs.writeFileSync(VALUES_FILE, JSON.stringify(pets, null, 1));
    setValues(pets, 'live', Date.now());
    console.log('Pet values updated: ' + pets.length + ' pets.');
    if (!VALUES_URL && Date.now() - lastVariantPull > 6 * 3600 * 1000) pullVariants();
  } catch (e) { console.error('Value pull failed (keeping the saved list):', e.message); }
}
loadValues(); pullValues(); setInterval(pullValues, 30 * 60 * 1000);
const petOk = (slug) => byslug[slug] && byslug[slug].value > 0;
const within = (a, b) => Math.abs(a - b) <= TOL * Math.max(a, b);

/* ---------- multi-pet bets ---------- */
const MAX_PETS = 30, MAX_KINDS = 15;
function normItems(raw, legacySlug) {
  const arr = Array.isArray(raw) ? raw : (legacySlug ? [{ slug: legacySlug, qty: 1 }] : null);
  if (!arr || !arr.length) return null;
  const m = {}; let total = 0;
  for (const it of arr) {
    const q = parseInt(it && it.qty, 10), sl = it && it.slug;
    if (!petOk(sl) || !(q >= 1)) return null;
    m[sl] = (m[sl] || 0) + q; total += q;
  }
  if (total > MAX_PETS || Object.keys(m).length > MAX_KINDS) return null;
  return Object.keys(m).map((k) => ({ slug: k, qty: m[k] }));
}
const itemsValue = (items) => items.reduce((a, x) => a + (byslug[x.slug] ? byslug[x.slug].value : 0) * x.qty, 0);
const itemsCount = (items) => items.reduce((a, x) => a + x.qty, 0);
const hasItems = (map, items) => items.every((x) => has(map, x.slug, x.qty));
const takeItems = (map, items) => items.forEach((x) => addTo(map, x.slug, -x.qty));
const giveItems = (map, items) => items.forEach((x) => addTo(map, x.slug, x.qty));
const byValueDesc = (items) => items.slice().sort((a, b) => (byslug[b.slug] ? byslug[b.slug].value : 0) - (byslug[a.slug] ? byslug[a.slug].value : 0));
function itemsLabel(items) {
  const s = byValueDesc(items);
  const parts = s.slice(0, 3).map((x) => (x.qty > 1 ? x.qty + ' x ' : '') + (byslug[x.slug] ? byslug[x.slug].name : x.slug));
  return parts.join(', ') + (s.length > 3 ? ' +' + (s.length - 3) + ' more' : '');
}
/* The House answers a bet of total value T with its own pets whose total is within the tolerance.
   Same search runs on the page so the preview matches. Closest total wins, then fewest pets. */
function findCombo(T, stockItems, tol) {
  const items = stockItems.filter((x) => x.value > 0 && x.qty > 0).sort((a, b) => b.value - a.value);
  const lo = T * (1 - tol), hi = T / (1 - tol), n = items.length;
  const suf = new Array(n + 1).fill(0);
  for (let i = n - 1; i >= 0; i--) suf[i] = suf[i + 1] + items[i].value * items[i].qty;
  let best = null, nodes = 0; const cur = [];
  function dfs(i, sum, count) {
    nodes++;
    if (sum >= lo && sum <= hi) {
      const d = Math.abs(sum - T);
      if (!best || count < best.count || (count === best.count && d < best.d)) best = { d: d, count: count, pick: cur.slice() };
    }
    if (i >= n || sum > hi || sum + suf[i] < lo || count >= MAX_PETS) return;
    if (best && count >= best.count) return;
    if (nodes > 300000) return;
    const it = items[i], max = Math.min(it.qty, Math.floor((hi - sum) / it.value), MAX_PETS - count);
    for (let c = max; c >= 0; c--) {
      if (c > 0) cur.push({ slug: it.slug, qty: c });
      dfs(i + 1, sum + c * it.value, count + c);
      if (c > 0) cur.pop();
      if (nodes > 300000) return;
    }
  }
  dfs(0, 0, 0);
  return best ? best.pick : null;
}
function houseCombo(T) {
  const list = Object.keys(db.stock).filter((k) => db.stock[k] > 0 && petOk(k)).map((k) => ({ slug: k, value: byslug[k].value, qty: db.stock[k] }));
  return findCombo(T, list, TOL);
}

/* ---------- helpers ---------- */
function vaultOf(uid) { return db.vaults[uid] || (db.vaults[uid] = {}); }
function addTo(map, slug, n) { map[slug] = (map[slug] || 0) + n; if (map[slug] <= 0) delete map[slug]; }
function has(map, slug, n) { return (map[slug] || 0) >= n; }
function pub(u) { return u ? { id: u.id, name: u.name, displayName: u.displayName || u.name, admin: u.name.toLowerCase() === OWNER } : null; }
function who(u) { return u ? { id: u.id, name: u.name, displayName: u.displayName || u.name } : { id: null, name: 'House', displayName: 'House' }; }
function side(u, items) {
  const w = who(u), top = byValueDesc(items)[0];
  w.items = items.map((x) => ({ slug: x.slug, qty: x.qty, petName: byslug[x.slug] ? byslug[x.slug].name : x.slug }));
  w.slug = top.slug; w.petName = itemsLabel(items); w.total = itemsValue(items); w.count = itemsCount(items);
  return w;
}
const coin = () => (crypto.randomInt(2) ? 'red' : 'gold');
const other = (c) => (c === 'red' ? 'gold' : 'red');
function pushResult(r) { db.results.unshift(r); db.results = db.results.slice(0, 100); }
const presence = {};                 /* player id -> { first, last } (in memory only) */
const PRESENT_MS = 60000;            /* "online" = made a request in the last minute */
function touch(u) {
  const n = Date.now(), p = presence[u.id];
  if (!p || n - p.last > PRESENT_MS) presence[u.id] = { first: n, last: n }; else p.last = n;
}
function onlineList() {
  const n = Date.now();
  return Object.keys(presence).filter((k) => n - presence[k].last <= PRESENT_MS && db.users[k]).map((k) => ({ u: db.users[k], p: presence[k] })).sort((a, b) => b.p.last - a.p.last);
}
const chatLog = [], chatRate = {};   /* newest message last, up to 100 */
const BAD_WORDS = /fuck|shit|bitch|cunt|nigg|fagg|whore|slut|retard/gi;
function cleanChat(t) {
  return t.replace(/(https?:\/\/|www\.|discord\.gg\/|discord\.com\/invite)\S*/gi, '[link removed]').replace(BAD_WORDS, (m) => '*'.repeat(m.length));
}
function chatPub(m) { return { id: m.id, uid: m.uid, name: m.name, displayName: m.displayName, text: m.text, t: m.t, owner: !!m.owner }; }
function userFrom(req) {
  const h = req.headers.authorization || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : '';
  const id = t && db.tokens[t];
  const u = id ? db.users[id] || null : null;
  if (u) touch(u);
  return u;
}
function stockList() { return Object.keys(db.stock).filter((s) => db.stock[s] > 0).map((s) => ({ slug: s, qty: db.stock[s] })); }
function botInfo() { return { online: !!db.bot.online, userId: BOT_USER_ID || undefined, placeId: BOT_PLACE_ID || undefined }; }

/* ---------- Roblox ---------- */
async function rbx(url, opts) {
  const r = await fetch(url, Object.assign({ signal: AbortSignal.timeout(10000) }, opts));
  if (!r.ok) { const e = new Error('Roblox returned ' + r.status); e.status = r.status; throw e; }
  return r.json();
}
const WORDS = 'amber anchor apple arrow aspen badge baker beach birch blaze bloom bridge cabin candle canyon cedar cherry cliff cloud clover comet coral crane creek dawn delta dune eagle ember fable falcon fern field flame forest frost garden glade grove harbor hazel heron hill island ivory jade jungle kettle lake lantern lemon maple marsh meadow mint moon moss oak ocean olive orchid otter pearl pine pond quartz rain raven reef river robin sage shore silver sky spark stone storm summit sunny thistle tulip valley velvet willow winter zephyr'.split(' ');
function phrase() { const w = []; for (let i = 0; i < 5; i++) w.push(WORDS[crypto.randomInt(WORDS.length)]); return w.join(' '); }
const sessions = {}, tries = {};
function limited(ip) {
  const now = Date.now(), a = (tries[ip] || []).filter((t) => now - t < 10 * 60 * 1000);
  a.push(now); tries[ip] = a; return a.length > 15;
}
setInterval(function () { const n = Date.now(); Object.keys(sessions).forEach((k) => { if (sessions[k].exp < n) delete sessions[k]; }); }, 60000);

/* ---------- http ---------- */
function send(res, status, obj) {
  const b = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(b);
}
function readBody(req) {
  return new Promise(function (resolve) {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > 20000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch (e) { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}
const avatarCache = {};

async function api(req, res, url) {
  const p = url.pathname, post = req.method === 'POST';
  const body = post ? await readBody(req) : {};
  const me = userFrom(req);
  const need = () => { if (!me) { send(res, 401, { error: 'signed_out' }); return false; } return true; };
  const admin = () => { if (!need()) return false; if (!pub(me).admin) { send(res, 403, { error: 'forbidden' }); return false; } return true; };
  const ip = req.socket.remoteAddress || '';

  if (p === '/api/values') return send(res, 200, vals);

  if (p === '/api/me') return send(res, 200, { user: pub(me), botName: BOT_NAME });

  if (p === '/api/state') {
    const bets = db.bets.map((b) => ({ id: b.id, creator: who(db.users[b.creatorId]), color: b.color, items: b.items, slug: byValueDesc(b.items)[0].slug, value: b.value }));
    let mine = null;
    if (me) {
      const v = vaultOf(me.id);
      mine = {
        vault: Object.keys(v).map((s) => ({ slug: s, qty: v[s] })),
        requests: db.requests.filter((r) => r.userId === me.id).slice(-20).reverse().map((r) => ({ id: r.id, type: r.type, slug: r.slug, qty: r.qty, status: r.status, created: r.created }))
      };
    }
    const after = Number(url.searchParams.get('after')) || 0;
    const chat = { msgs: chatLog.filter((m) => Number(m.id) > after).slice(-50).map(chatPub), ids: chatLog.map((m) => m.id) };
    return send(res, 200, { odds: { player: PLAYER_WIN_PCT, house: HOUSE_WIN_PCT }, online: onlineList().length, chat: chat, tol: TOL, bot: botInfo(), botName: BOT_NAME, bets: bets, results: db.results.slice(0, 50), stock: stockList(), me: mine });
  }

  /* sign in */
  if (p === '/api/verify/start' && post) {
    const name = String(body.username || '').trim();
    if (!/^[A-Za-z0-9_]{3,20}$/.test(name)) return send(res, 400, { error: 'bad_username' });
    if (limited(ip)) return send(res, 429, { error: 'rate_limited' });
    try {
      const j = await rbx('https://users.roblox.com/v1/usernames/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ usernames: [name], excludeBannedUsers: true }) });
      const u = j.data && j.data[0];
      if (!u) return send(res, 404, { error: 'not_found' });
      const sid = crypto.randomBytes(16).toString('hex'), ph = phrase();
      sessions[sid] = { user: { id: u.id, name: u.name, displayName: u.displayName }, phrase: ph, exp: Date.now() + 10 * 60 * 1000, checks: 0 };
      return send(res, 200, { sid: sid, phrase: ph, expiresIn: 600, user: { id: u.id, name: u.name, displayName: u.displayName } });
    } catch (e) {
      console.error('verify/start failed:', e.message);
      return send(res, e.status === 429 ? 429 : 502, { error: e.status === 429 ? 'rate_limited' : 'roblox_down' });
    }
  }
  if (p === '/api/verify/check' && post) {
    const s = sessions[body.sid];
    if (!s || s.exp < Date.now()) return send(res, 400, { error: 'expired' });
    if (++s.checks > 12) return send(res, 429, { error: 'too_many' });
    try {
      const j = await rbx('https://users.roblox.com/v1/users/' + s.user.id);
      const norm = (t) => String(t || '').toLowerCase().replace(/\s+/g, ' ');
      if (!norm(j.description).includes(norm(s.phrase))) return send(res, 400, { error: 'mismatch' });
      const user = { id: s.user.id, name: j.name || s.user.name, displayName: j.displayName || s.user.displayName };
      db.users[user.id] = user;
      const token = crypto.randomBytes(32).toString('hex');
      db.tokens[token] = user.id;
      delete sessions[body.sid]; save();
      return send(res, 200, { token: token, user: pub(user) });
    } catch (e) {
      console.error('verify/check failed:', e.message);
      return send(res, 502, { error: 'roblox_down' });
    }
  }

  /* bets (one or many pets per side; the total value is what gets matched) */
  if (p === '/api/bet/house' && post) {
    if (!need()) return;
    if (body.color !== 'red' && body.color !== 'gold') return send(res, 400, { error: 'bad_color' });
    const items = normItems(body.items, body.slug);
    if (!items) return send(res, 400, { error: 'bad_pet' });
    const v = vaultOf(me.id);
    if (!hasItems(v, items)) return send(res, 400, { error: 'not_in_vault' });
    const mine = itemsValue(items), combo = houseCombo(mine);
    if (!combo) return send(res, 400, { error: 'no_house_match' });
    takeItems(v, items); takeItems(db.stock, combo);
    const wins = crypto.randomInt(100) < PLAYER_WIN_PCT, winColor = wins ? body.color : other(body.color);
    if (wins) { giveItems(v, items); giveItems(v, combo); } else { giveItems(db.stock, items); giveItems(db.stock, combo); }
    const result = { id: nid(), type: 'house', a: side(me, items), b: side(null, combo), winner: wins ? 'a' : 'b', winColor: winColor, t: Date.now() };
    pushResult(result); save();
    return send(res, 200, { result: result, you: 'a' });
  }
  if (p === '/api/bet/create' && post) {
    if (!need()) return;
    if (body.color !== 'red' && body.color !== 'gold') return send(res, 400, { error: 'bad_color' });
    const items = normItems(body.items, body.slug);
    if (!items) return send(res, 400, { error: 'bad_pet' });
    const v = vaultOf(me.id);
    if (!hasItems(v, items)) return send(res, 400, { error: 'not_in_vault' });
    if (db.bets.filter((x) => x.creatorId === me.id).length >= 5) return send(res, 400, { error: 'too_many_bets' });
    takeItems(v, items);
    db.bets.push({ id: nid(), creatorId: me.id, color: body.color, items: items, value: itemsValue(items) });
    save();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/bet/cancel' && post) {
    if (!need()) return;
    const i = db.bets.findIndex((x) => x.id === body.id);
    if (i < 0) return send(res, 400, { error: 'gone' });
    if (db.bets[i].creatorId !== me.id) return send(res, 403, { error: 'forbidden' });
    giveItems(vaultOf(me.id), db.bets[i].items); db.bets.splice(i, 1); save();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/bet/join' && post) {
    if (!need()) return;
    const i = db.bets.findIndex((x) => x.id === body.id);
    if (i < 0) return send(res, 400, { error: 'gone' });
    const b = db.bets[i];
    if (b.creatorId === me.id) return send(res, 400, { error: 'own_bet' });
    const items = normItems(body.items, body.slug);
    if (!items) return send(res, 400, { error: 'bad_pet' });
    const v = vaultOf(me.id);
    if (!hasItems(v, items)) return send(res, 400, { error: 'not_in_vault' });
    if (!within(itemsValue(items), b.value)) return send(res, 400, { error: 'not_matching' });
    takeItems(v, items); db.bets.splice(i, 1);
    const creator = db.users[b.creatorId], winColor = coin(), creatorWins = winColor === b.color;
    const winnerVault = creatorWins ? vaultOf(b.creatorId) : v;
    giveItems(winnerVault, b.items); giveItems(winnerVault, items);
    const result = { id: nid(), type: 'pvp', a: side(creator, b.items), b: side(me, items), winner: creatorWins ? 'a' : 'b', winColor: winColor, t: Date.now() };
    pushResult(result); save();
    return send(res, 200, { result: result, you: 'b' });
  }

  /* deposit / withdraw requests */
  if (p === '/api/request' && post) {
    if (!need()) return;
    const qty = parseInt(body.qty, 10);
    if (body.type !== 'deposit' && body.type !== 'withdraw') return send(res, 400, { error: 'server_error' });
    if (!(qty >= 1 && qty <= 1000)) return send(res, 400, { error: 'bad_qty' });
    if (!petOk(body.slug)) return send(res, 400, { error: 'bad_pet' });
    if (db.requests.filter((r) => r.userId === me.id && r.status === 'pending').length >= 10) return send(res, 400, { error: 'too_many_requests' });
    if (body.type === 'withdraw') {
      const v = vaultOf(me.id);
      if (!has(v, body.slug, qty)) return send(res, 400, { error: 'not_in_vault' });
      addTo(v, body.slug, -qty);
    }
    db.requests.push({ id: nid(), userId: me.id, type: body.type, slug: body.slug, qty: qty, status: 'pending', created: Date.now() });
    save();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/request/cancel' && post) {
    if (!need()) return;
    const r = db.requests.find((x) => x.id === body.id && x.userId === me.id);
    if (!r || r.status !== 'pending') return send(res, 400, { error: 'gone' });
    if (r.type === 'withdraw') addTo(vaultOf(me.id), r.slug, r.qty);
    r.status = 'cancelled'; save();
    return send(res, 200, { ok: true });
  }

  /* chat (signed-in players post, everyone can read) */
  if (p === '/api/chat' && post) {
    if (!need()) return;
    const until = db.muted[me.id];
    if (until && until > Date.now()) return send(res, 403, { error: 'muted' });
    let text = String(body.text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!text) return send(res, 400, { error: 'empty' });
    if (text.length > 200) return send(res, 400, { error: 'too_long' });
    const now = Date.now(), rl = chatRate[me.id] || (chatRate[me.id] = { times: [], last: '', lastAt: 0 });
    rl.times = rl.times.filter((t) => now - t < 60000);
    if (rl.times.length >= 15 || (rl.times.length && now - rl.times[rl.times.length - 1] < 1200)) return send(res, 429, { error: 'slow_down' });
    text = cleanChat(text);
    if (text === rl.last && now - rl.lastAt < 30000) return send(res, 400, { error: 'duplicate' });
    rl.times.push(now); rl.last = text; rl.lastAt = now;
    const msg = { id: nid(), uid: me.id, name: me.name, displayName: me.displayName || me.name, text: text, t: now, owner: pub(me).admin };
    chatLog.push(msg); if (chatLog.length > 100) chatLog.shift();
    return send(res, 200, { msg: chatPub(msg) });
  }

  /* owner */
  if (p === '/api/admin/online') {
    if (!admin()) return;
    return send(res, 200, { accounts: Object.keys(db.users).length, online: onlineList().map((x) => ({ id: x.u.id, name: x.u.name, displayName: x.u.displayName || x.u.name, since: x.p.first, last: x.p.last })) });
  }
  if (p === '/api/admin/chat/delete' && post) {
    if (!admin()) return;
    const i = chatLog.findIndex((m) => m.id === body.id);
    if (i >= 0) chatLog.splice(i, 1);
    return send(res, 200, { ok: true });
  }
  if (p === '/api/admin/mute' && post) {
    if (!admin()) return;
    const u = db.users[body.uid];
    if (!u) return send(res, 400, { error: 'no_such_player' });
    if (u.name.toLowerCase() === OWNER) return send(res, 400, { error: 'forbidden' });
    const mins = Math.max(0, Math.min(1440, parseInt(body.minutes, 10) || 0));
    if (mins) { db.muted[u.id] = Date.now() + mins * 60000; logAction('Muted ' + u.name + ' in chat for ' + mins + ' min'); }
    else { delete db.muted[u.id]; logAction('Unmuted ' + u.name + ' in chat'); }
    save();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/admin/bot' && post) {
    if (!admin()) return;
    db.bot.online = !!body.online; logAction('Bot set ' + (db.bot.online ? 'online' : 'offline')); save();
    return send(res, 200, { bot: botInfo() });
  }
  if (p === '/api/admin/queue') {
    if (!admin()) return;
    const pending = db.requests.filter((r) => r.status === 'pending').map((r) => {
      const u = db.users[r.userId];
      return { id: r.id, type: r.type, slug: r.slug, qty: r.qty, name: u ? u.displayName || u.name : String(r.userId), created: r.created };
    });
    return send(res, 200, { pending: pending, log: db.log });
  }
  if (p === '/api/admin/request' && post) {
    if (!admin()) return;
    const r = db.requests.find((x) => x.id === body.id);
    if (!r || r.status !== 'pending') return send(res, 400, { error: 'gone' });
    const u = db.users[r.userId], nm = u ? u.name : r.userId, pn = byslug[r.slug] ? byslug[r.slug].name : r.slug;
    if (body.action === 'approve') {
      if (r.type === 'deposit') addTo(vaultOf(r.userId), r.slug, r.qty);
      r.status = 'done'; logAction('Confirmed ' + r.type + ': ' + r.qty + ' x ' + pn + ' for ' + nm);
    } else {
      if (r.type === 'withdraw') addTo(vaultOf(r.userId), r.slug, r.qty);
      r.status = 'declined'; logAction('Declined ' + r.type + ': ' + r.qty + ' x ' + pn + ' for ' + nm);
    }
    save();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/admin/credit' && post) {
    if (!admin()) return;
    const qty = parseInt(body.qty, 10);
    if (!(qty >= 1 && qty <= 1000)) return send(res, 400, { error: 'bad_qty' });
    if (!petOk(body.slug)) return send(res, 400, { error: 'bad_pet' });
    const n = String(body.username || '').trim().toLowerCase();
    const u = Object.keys(db.users).map((k) => db.users[k]).find((x) => x.name.toLowerCase() === n);
    if (!u) return send(res, 400, { error: 'no_such_player' });
    addTo(vaultOf(u.id), body.slug, qty); logAction('Gave ' + qty + ' x ' + byslug[body.slug].name + ' to ' + u.name); save();
    return send(res, 200, { ok: true });
  }
  if (p === '/api/admin/stock' && post) {
    if (!admin()) return;
    const set = body.set || {};
    for (const s of Object.keys(set)) {
      const q = parseInt(set[s], 10);
      if (!petOk(s) || !(q >= 0 && q <= 100000)) return send(res, 400, { error: 'bad_pet' });
    }
    Object.keys(set).forEach((s) => { const q = parseInt(set[s], 10); if (q > 0) db.stock[s] = q; else delete db.stock[s]; });
    logAction('House stock updated'); save();
    return send(res, 200, { stock: stockList() });
  }
  return send(res, 404, { error: 'not_found' });
}

/* images: pets come from ./pets/<slug>.png|webp|jpg (optional), avatars from Roblox */
async function images(req, res, url) {
  const parts = url.pathname.split('/');
  if (parts[2] === 'pets') {
    const slug = decodeURIComponent(parts[3] || '').replace(/[^a-z0-9-]/gi, '');
    for (const ext of ['png', 'webp', 'jpg']) {
      const f = path.join(DIR, 'pets', slug + '.' + ext);
      if (slug && fs.existsSync(f)) {
        res.writeHead(200, { 'Content-Type': ext === 'jpg' ? 'image/jpeg' : 'image/' + ext, 'Cache-Control': 'public,max-age=86400' });
        return fs.createReadStream(f).pipe(res);
      }
    }
    if (slug) {
      const base = slug.replace(/^(golden|diamond|rainbow)-/, '');
      res.writeHead(302, { Location: 'https://cdn.demand.gg/i/tapsim-reborn/pets/' + base + '/256.webp', 'Cache-Control': 'public,max-age=86400' });
      return res.end();
    }
  } else if (parts[2] === 'avatar') {
    const id = String(parts[3] || '').replace(/\D/g, '');
    if (id) {
      const c = avatarCache[id];
      if (c && c.exp > Date.now()) { res.writeHead(302, { Location: c.url, 'Cache-Control': 'public,max-age=3600' }); return res.end(); }
      try {
        const j = await rbx('https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=' + id + '&size=150x150&format=Png');
        const u = j.data && j.data[0] && j.data[0].imageUrl;
        if (u) { avatarCache[id] = { url: u, exp: Date.now() + 3600000 }; res.writeHead(302, { Location: u, 'Cache-Control': 'public,max-age=3600' }); return res.end(); }
      } catch (e) {}
    }
  }
  res.writeHead(404); res.end();
}

/* The page is the highest-numbered luckyspin-vN.html in this folder (so a new version is just one new upload). */
function pickPage() {
  let best = null, bn = -1;
  try { fs.readdirSync(DIR).forEach(function (f) { const m = /^luckyspin-v(\d+)\.html$/.exec(f); if (m && +m[1] > bn) { bn = +m[1]; best = path.join(DIR, f); } }); } catch (e) {}
  return best || ['index.html', 'luckyspin.html'].map((f) => path.join(DIR, f)).find((f) => fs.existsSync(f));
}
const PAGE = pickPage();
async function boot() {
 if (REMOTE) await loadRemote();
 http.createServer(function (req, res) {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) return api(req, res, url).catch(function (e) { console.error(e); send(res, 500, { error: 'server_error' }); });
  if (url.pathname.startsWith('/img/')) return images(req, res, url).catch(function () { res.writeHead(404); res.end(); });
  if (url.pathname === '/' && PAGE) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); return fs.createReadStream(PAGE).pipe(res); }
  res.writeHead(404); res.end('Not found');
}).listen(PORT, function () {
  console.log('LuckySpin is running. Open http://localhost:' + PORT);
  console.log(PAGE ? 'Serving page: ' + path.basename(PAGE) : 'Warning: no luckyspin-vN.html or index.html found next to the server.');
  console.log('Owner account: ' + OWNER);
  console.log(REMOTE ? 'Saving to the online database.' : 'Saving to a local file only (it is lost on restart on free hosts).');
});
}
boot();
