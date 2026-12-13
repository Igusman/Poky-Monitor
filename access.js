// Who opened the dashboard, when and from where.
// The browser sends the password on every request (Basic Auth), so a "visit" is a run of
// requests from the same IP + device; a new visit starts after VISIT_GAP_MINUTES of silence.
// Visits are kept in a JSON file outside the repo, so they survive restarts.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dns = require('node:dns');

const LOG_FILE = process.env.DASHBOARD_LOGIN_LOG || path.join(os.homedir(), '.poky_dashboard_logins.json');
const GAP_MS = (Number(process.env.VISIT_GAP_MINUTES) || 30) * 60 * 1000;
const KEEP = 30;
const SAVE_EVERY_MS = 60 * 1000;

// Optional friendly names per IP, from .env only (never committed):
// DEVICE_NAMES=100.x.x.x=Laptop,100.y.y.y=iPhone
const NAMES = new Map(
  String(process.env.DEVICE_NAMES || '')
    .split(',')
    .map((pair) => pair.split('=').map((s) => s.trim()))
    .filter(([ip, name]) => ip && name)
);

// Automatic names: Tailscale's MagicDNS (100.100.100.100) answers reverse lookups for
// tailnet addresses, e.g. 100.x.x.x -> "iphone-15.tail1234.ts.net". Results are cached;
// lookups run in the background, so a new name appears on the next refresh.
const MAGIC_DNS = process.env.MAGIC_DNS || '100.100.100.100';
const resolver = new dns.promises.Resolver({ timeout: 1500, tries: 1 });
resolver.setServers([MAGIC_DNS]);
const auto = new Map(); // ip -> { name, until }
const HIT_MS = 60 * 60 * 1000;
const MISS_MS = 10 * 60 * 1000;

function lookup(ip) {
  const cached = auto.get(ip);
  if (cached && (cached.pending || cached.until > Date.now())) return;
  auto.set(ip, { name: cached ? cached.name : null, pending: true });
  resolver
    .reverse(ip)
    .then((hosts) => {
      const name = (hosts[0] || '').split('.')[0] || null;
      auto.set(ip, { name, until: Date.now() + (name ? HIT_MS : MISS_MS) });
    })
    .catch(() => auto.set(ip, { name: null, until: Date.now() + MISS_MS }));
}

// Name from DEVICE_NAMES first, otherwise the MagicDNS name (Tailscale addresses only).
function deviceName(ip) {
  if (NAMES.has(ip)) return NAMES.get(ip);
  if (network(ip) !== 'Tailscale') return null;
  lookup(ip);
  return (auto.get(ip) || {}).name || null;
}

// "iPhone · Safari", "Windows · Chrome"... from the User-Agent header.
function device(ua = '') {
  let osName = 'לא ידוע';
  if (/iPhone/.test(ua)) osName = 'iPhone';
  else if (/iPad/.test(ua)) osName = 'iPad';
  else if (/Android/.test(ua)) osName = 'Android';
  else if (/Windows/.test(ua)) osName = 'Windows';
  else if (/Macintosh|Mac OS X/.test(ua)) osName = 'Mac';
  else if (/Linux/.test(ua)) osName = 'Linux';
  else if (/poky-monitor-peer/.test(ua)) osName = 'דשבורד מרכזי';
  else if (/curl|wget|python|node/i.test(ua)) osName = 'סקריפט';

  let browser = '';
  if (/EdgA?\//.test(ua)) browser = 'Edge';
  else if (/SamsungBrowser/.test(ua)) browser = 'Samsung Internet';
  else if (/Firefox|FxiOS/.test(ua)) browser = 'Firefox';
  else if (/CriOS|Chrome\//.test(ua)) browser = 'Chrome';
  else if (/Safari\//.test(ua)) browser = 'Safari';
  return browser ? `${osName} · ${browser}` : osName;
}

// Which network the client came through.
function network(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some(Number.isNaN)) return ip === '::1' ? 'מקומי' : 'אחר';
  if (p[0] === 127) return 'מקומי';
  if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return 'Tailscale';
  if (p[0] === 10 || (p[0] === 192 && p[1] === 168) || (p[0] === 172 && p[1] >= 16 && p[1] <= 31)) return 'LAN';
  return 'אינטרנט';
}

let visits = [];
try {
  const saved = JSON.parse(fs.readFileSync(LOG_FILE, 'utf8'));
  if (Array.isArray(saved)) visits = saved.slice(0, KEEP);
} catch {
  // first run, or unreadable file: start empty
}

let lastSave = 0;
function save(force) {
  const now = Date.now();
  if (!force && now - lastSave < SAVE_EVERY_MS) return;
  lastSave = now;
  const tmp = `${LOG_FILE}.tmp`;
  fs.writeFile(tmp, JSON.stringify(visits), { mode: 0o600 }, (err) => {
    if (!err) fs.rename(tmp, LOG_FILE, () => {});
  });
}

// Called on every authenticated request.
function record(ip, ua) {
  const now = Date.now();
  const dev = device(ua);
  const open = visits.find((v) => v.ip === ip && v.device === dev && now - Date.parse(v.last) < GAP_MS);
  if (open) {
    open.last = new Date(now).toISOString();
    save(false);
    return;
  }
  visits.unshift({ start: new Date(now).toISOString(), last: new Date(now).toISOString(), ip, device: dev });
  visits.length = Math.min(visits.length, KEEP);
  console.log(`${new Date(now).toISOString()} dashboard login from ${ip} (${dev})`);
  save(true);
}

// Visits for the dashboard, newest first. `ip`/`ua` mark the visit of whoever is asking.
function list(ip, ua) {
  const dev = device(ua);
  let marked = false;
  return visits.map((v) => {
    const current = !marked && v.ip === ip && v.device === dev;
    if (current) marked = true;
    return { ...v, name: deviceName(v.ip), network: network(v.ip), current };
  });
}

module.exports = { record, list, network, deviceName };
