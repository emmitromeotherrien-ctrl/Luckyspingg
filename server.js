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
const DIR = __dirname;
const DATA_FILE = path.join(process.env.DATA_DIR || DIR, 'data.json');
const VALUES_FILE = path.join(DIR, 'values.json');

/* ---------- storage ---------- */
let db = { users: {}, tokens: {}, vaults: {}, stock: {}, bets: [], results: [], requests: [], log: [], bot: { online: false }, nextId: 1 };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) {}
let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(function () {
    saveTimer = null;
    try { fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(db)); fs.renameSync(DATA_FILE + '.tmp', DATA_FILE); }
    catch (e) { console.error('Could not save data:', e.message); }
  }, 300);
}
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
