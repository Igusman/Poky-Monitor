// poky-monitor: a small status dashboard for the Poky home server (Termux on Android).
// No dependencies. Run with: node --env-file=.env server.js
//
// Settings come from .env (never committed). See .env.example.

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const net = require('node:net');
const pm2 = require('./pm2');
const files = require('./files');
const access = require('./access');
const peers = require('./peers');
const { cleanEnv, processEnv } = require('./env');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PASSWORD = process.env.DASHBOARD_PASSWORD || '';
const PREFIX = process.env.PREFIX || '/data/data/com.termux/files/usr';
const SSHD_LOG = process.env.SSHD_LOG || path.join(PREFIX, 'var/log/sshd.log');
const LOGIN_LOG = process.env.LOGIN_LOG || path.join(os.homedir(), '.ssh_logins.log');
const list = (value) => value.split(',').map((s) => s.trim()).filter(Boolean);
const SERVICES = list(process.env.SERVICES || 'sshd,python');
// Processes shown one by one, with PID, run time and command line.
const DETAIL_PROCESSES = list(process.env.DETAIL_PROCESSES || 'node,python');

const PLACEHOLDERS = ['', 'CHANGE-ME', 'your-password-here'];
if (PLACEHOLDERS.includes(PASSWORD)) {
  console.error('Set a real DASHBOARD_PASSWORD in .env before starting.');
  process.exit(1);
}

// Run a command and return its stdout, or null if it failed or timed out.
function run(cmd, args = [], timeout = 5000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout }, (err, stdout) => resolve(err ? null : String(stdout)));
  });
}

// Memory from /proc/meminfo. "available" is the number that matters, not "free".
function memory() {
  try {
    const text = fs.readFileSync('/proc/meminfo', 'utf8');
    const kb = (key) => {
      const match = text.match(new RegExp(`^${key}:\\s+(\\d+)`, 'm'));
      return match ? Number(match[1]) * 1024 : null;
    };
    return {
      total: kb('MemTotal'),
      available: kb('MemAvailable'),
      swapTotal: kb('SwapTotal'),
      swapFree: kb('SwapFree'),
    };
  } catch {
    return { total: os.totalmem(), available: os.freemem(), swapTotal: null, swapFree: null };
  }
}

// Disk space of the partition that holds the Termux home folder.
function disk() {
  try {
    const s = fs.statfsSync(os.homedir());
    return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
  } catch {
    return null;
  }
}

// Battery via Termux:API. Returns null if the Termux:API app is not installed.
async function battery() {
  const out = await run('termux-battery-status', [], 8000);
  if (!out) return null;
  try {
    const b = JSON.parse(out);
    return {
      percentage: b.percentage,
      status: b.status,
      plugged: b.plugged,
      temperature: b.temperature,
      health: b.health,
    };
  } catch {
    return null;
  }
}

// Which watched processes are running. Read straight from /proc instead of "pgrep -x":
// on Termux pgrep -x misses sshd. A process matches by its internal name (comm) or by the
// file it was started from, so ".../bin/sshd" counts as sshd but "sshd-session" does not.
function runningNames() {
  const names = new Set();
  let pids = [];
  try {
    pids = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d));
  } catch {
    return names;
  }
  for (const pid of pids) {
    try {
      names.add(fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim());
      const argv0 = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0];
      if (argv0) names.add(path.basename(argv0));
    } catch {
      // process ended or belongs to another user
    }
  }
  return names;
}

async function services() {
  const names = runningNames();
  const result = {};
  for (const name of SERVICES) result[name] = names.has(name);
  return result;
}

// Last SSH logins. Preferred source: LOGIN_LOG, written by ~/.bashrc on every SSH login
// as "<ISO time> <client IP>". Fallback: the sshd log (sshd -E), which has no timestamps.
function sshLogins(limit = 8) {
  try {
    const rows = fs
      .readFileSync(LOGIN_LOG, 'utf8')
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter((parts) => parts.length >= 2 && !Number.isNaN(Date.parse(parts[0])))
      .slice(-limit)
      .reverse()
      .map(([time, ip]) => ({ time, ip, network: access.network(ip), name: access.deviceName(ip) }));
    return { source: 'login-log', rows };
  } catch {
    // No login log yet; fall back to the sshd log.
  }
  try {
    const rows = fs
      .readFileSync(SSHD_LOG, 'utf8')
      .split('\n')
      .filter((line) => line.includes('Accepted'))
      .slice(-limit)
      .reverse()
      .map((line) => {
        const m = line.match(/Accepted (\S+) for (\S+) from (\S+) port (\d+)/);
        return m ? { time: null, ip: m[3], network: access.network(m[3]), name: access.deviceName(m[3]) } : null;
      })
      .filter(Boolean);
    return { source: 'sshd-log', rows };
  } catch {
    return null;
  }
}

// Android hides which process owns which port, so for processes started by hand the
// port can only be guessed from the command line (e.g. "http.server 8000", "--port 5000").
function guessPort(command) {
  const m = command.match(/http\.server\s+(\d{2,5})\b/) || command.match(/--port[=\s]+(\d{2,5})\b/);
  const port = m ? Number(m[1]) : null;
  return port && port <= 65535 ? port : null;
}

// Folder and script of a process, read from /proc. The script is the first argument that
// looks like a .js/.mjs/.cjs/.py file. Both are given relative to PROJECTS_DIR when they
// are editable (inside it, not the dashboard), otherwise null.
function processFiles(pid) {
  try {
    const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
    const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
    const scriptArg = argv.slice(1).find((a) => !a.startsWith('-') && /\.(c|m)?js$|\.py$/.test(a));
    const scriptPath = scriptArg ? path.resolve(cwd, scriptArg) : null;
    const folder = files.serviceFolder(cwd);
    let script = null;
    if (scriptPath) {
      const scriptFolder = files.serviceFolder(path.dirname(scriptPath));
      if (scriptFolder !== null) script = [scriptFolder, path.basename(scriptPath)].filter(Boolean).join('/');
    }
    return { folder, script, scriptPath };
  } catch {
    return { folder: null, script: null, scriptPath: null };
  }
}

function parentPid(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) || null;
  } catch {
    return null;
  }
}

// Port written in the script itself: .listen(5000) or .listen(process.env.PORT || 5000).
function portFromSource(scriptPath) {
  try {
    if (!scriptPath || fs.statSync(scriptPath).size > 200 * 1024) return null;
    const src = fs.readFileSync(scriptPath, 'utf8');
    const m = src.match(/\.listen\(\s*(?:[\w.]+\s*(?:\|\||\?\?)\s*)?(\d{2,5})\b/);
    const port = m ? Number(m[1]) : null;
    return port && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

// Every running process of the given names, with run time and command line.
async function processes() {
  const found = [];
  for (const name of DETAIL_PROCESSES) {
    const out = await run('pgrep', ['-a', '-x', name]);
    if (!out) continue;
    for (const line of out.trim().split('\n')) {
      const space = line.indexOf(' ');
      const pid = Number(space === -1 ? line : line.slice(0, space));
      if (!pid || line.includes('<defunct>') || isZombie(pid)) continue;
      // PM2's own CLI and daemon are tools, not services.
      if (/[\/\s]pm2(\s|$)|God Daemon/.test(line)) continue;
      const command = space === -1 ? name : line.slice(space + 1).slice(0, 200);
      const info = processFiles(pid);
      found.push({
        name, pid, command,
        port: guessPort(command) || portFromSource(info.scriptPath),
        folder: info.folder,
        script: info.script,
      });
    }
  }
  // node --watch runs the script as a child process. Mark the watcher and its child,
  // so the child is not stopped by hand (the watcher would start it again anyway).
  for (const p of found) {
    p.ppid = parentPid(p.pid);
    p.watch = p.name === 'node' && /(^|\s)--watch(\s|=|$)/.test(p.command);
  }
  for (const p of found) {
    const parent = found.find((q) => q.pid === p.ppid);
    if (parent && parent.watch) p.watchedBy = parent.pid;
  }
  if (found.length) {
    // etime = how long each process has been running, e.g. "01:23:45" or "2-03:04:05".
    const out = await run('ps', ['-o', 'pid=,etime=', '-p', found.map((p) => p.pid).join(',')]);
    const etimes = new Map();
    for (const line of (out || '').trim().split('\n')) {
      const [pid, etime] = line.trim().split(/\s+/);
      if (pid && etime) etimes.set(Number(pid), etime);
    }
    for (const p of found) {
      p.elapsed = etimes.get(p.pid) || null;
      p.self = p.pid === process.pid;
      if (p.self) Object.assign(p, { port: null, folder: null, script: null });
    }
  }
  return found;
}

// HTTP Basic Auth. Any username, the password from .env. Compared in constant time.
// Returns 'ok', 'missing' (no credentials sent yet) or 'wrong'.
function checkAuth(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return 'missing';
  const decoded = Buffer.from(header.slice(6), 'base64').toString();
  const given = Buffer.from(decoded.slice(decoded.indexOf(':') + 1));
  const expected = Buffer.from(PASSWORD);
  const ok = given.length === expected.length && crypto.timingSafeEqual(given, expected);
  return ok ? 'ok' : 'wrong';
}

// Brute-force protection: after MAX_FAILURES wrong passwords within the window,
// the client IP is blocked for BLOCK_MINUTES.
const MAX_FAILURES = Number(process.env.MAX_FAILURES) || 5;
const BLOCK_MINUTES = Number(process.env.BLOCK_MINUTES) || 15;
const failures = new Map(); // ip -> { count, first, blockedUntil }
const recentFailures = []; // last failed attempts, shown on the dashboard

function clientIp(req) {
  return String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

function isBlocked(ip) {
  const entry = failures.get(ip);
  if (!entry || !entry.blockedUntil) return false;
  if (Date.now() < entry.blockedUntil) return true;
  failures.delete(ip); // block expired
  return false;
}

function recordFailure(ip) {
  const now = Date.now();
  const windowMs = BLOCK_MINUTES * 60 * 1000;
  let entry = failures.get(ip);
  if (!entry || now - entry.first > windowMs) entry = { count: 0, first: now, blockedUntil: 0 };
  entry.count += 1;
  if (entry.count >= MAX_FAILURES) {
    entry.blockedUntil = now + windowMs;
    console.warn(`${new Date().toISOString()} blocked ${ip} after ${entry.count} failed logins`);
  }
  failures.set(ip, entry);
  recentFailures.unshift({ time: new Date(now).toISOString(), ip });
  recentFailures.length = Math.min(recentFailures.length, 10);
  console.warn(`${new Date().toISOString()} failed login from ${ip}`);
}

function securityStatus() {
  const now = Date.now();
  const blocked = [...failures.entries()]
    .filter(([, e]) => e.blockedUntil > now)
    .map(([ip, e]) => ({ ip, until: new Date(e.blockedUntil).toISOString() }));
  return { recentFailures, blocked };
}

// Headers that tell the browser to refuse common attacks (framing, sniffing, foreign scripts).
const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; " +
    "img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

// ---------- Process actions (stop / restart) ----------
// Only processes listed in DETAIL_PROCESSES can be touched, never the dashboard itself
// and never sshd, so the dashboard cannot lock you out of the server.
const MANAGED_LOG = path.join(os.homedir(), 'poky-managed.log');

async function findManaged(pid) {
  const proc = (await processes()).find((p) => p.pid === pid);
  if (!proc) return { error: 'process not found or not allowed', code: 404 };
  if (proc.self) return { error: 'the dashboard cannot stop itself', code: 400 };
  if (proc.name === 'sshd') return { error: 'sshd is protected', code: 400 };
  if (proc.watchedBy) return { error: 'run by node --watch: use the watcher row', code: 400 };
  const pm2List = await pm2.list();
  if ((pm2List || []).some((p) => p.pid === pid)) {
    return { error: 'managed by PM2: use the services card', code: 400 };
  }
  return { proc };
}

// A process that exited but was not collected yet is a "zombie" (state Z). It counts as gone.
const isZombie = (pid) => {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z';
  } catch {
    return false;
  }
};

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return !isZombie(pid);
  } catch {
    return false;
  }
};

// SIGTERM, wait up to 5 seconds, then SIGKILL if it is still running.
async function terminate(pid) {
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  if (alive(pid)) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

// Read how a process was started (command line and working folder) so it can be restarted.
function launchInfo(pid) {
  const argv = fs.readFileSync(`/proc/${pid}/cmdline`).toString().split('\0').filter(Boolean);
  const cwd = fs.readlinkSync(`/proc/${pid}/cwd`);
  if (!argv.length) throw new Error('empty command line');
  // Same environment the process had; never the dashboard's own (PORT, password...).
  const env = processEnv(pid) || cleanEnv();
  return { argv, cwd, env };
}

async function processAction(action, pid) {
  const found = await findManaged(pid);
  if (found.error) return { status: found.code, body: { error: found.error } };

  if (action === 'stop') {
    await terminate(pid);
    console.log(`${new Date().toISOString()} stopped ${pid}: ${found.proc.command}`);
    return { status: 200, body: { ok: true } };
  }

  // restart, watch-on, watch-off
  let info;
  try {
    info = launchInfo(pid);
  } catch (err) {
    return { status: 500, body: { error: `cannot read how the process was started: ${err.message}` } };
  }
  if (action === 'watch-on' || action === 'watch-off') {
    if (found.proc.name !== 'node') return { status: 400, body: { error: 'watch is only for node processes' } };
    info.argv = info.argv.filter((a) => a !== '--watch');
    if (action === 'watch-on') info.argv.splice(1, 0, '--watch');
  }
  await terminate(pid);
  const out = fs.openSync(MANAGED_LOG, 'a');
  const child = spawn(info.argv[0], info.argv.slice(1), {
    cwd: info.cwd,
    env: info.env,
    detached: true, // keeps running even if the dashboard restarts
    stdio: ['ignore', out, out],
  });
  child.unref();
  fs.closeSync(out);
  console.log(`${new Date().toISOString()} restarted ${pid} as ${child.pid}: ${info.argv.join(' ')}`);
  return { status: 200, body: { ok: true, pid: child.pid } };
}

// Actions must come from this dashboard's own page. A foreign site cannot add a custom
// header to a cross-site request (the browser blocks it), so this stops CSRF.
function sameOriginAction(req) {
  if (req.method !== 'POST') return false;
  if (req.headers['x-poky-action'] !== '1') return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).host !== req.headers.host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

// ---------- Port scan ----------
// Android blocks netstat/ss for apps, so open ports are found by trying to connect.
// Scans localhost and HOST (services bound to the Tailscale address only show there).
const SCAN_MAX = Number(process.env.SCAN_MAX_PORT) || 10000;
let portCache = { at: 0, ports: [], tookMs: null };

function probe(host, port, timeout = 300) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeout, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function isPortOpen(port) {
  const hosts = [...new Set(['127.0.0.1', HOST === '0.0.0.0' ? '127.0.0.1' : HOST])];
  for (const h of hosts) if (await probe(h, port)) return true;
  return false;
}

// The scan runs in the background and never delays /api/status: status always returns
// the last finished scan. On a phone some probes wait for their timeout, so a full scan
// can take a while.
let scanRunning = false;

async function runScan() {
  if (scanRunning) return;
  scanRunning = true;
  const started = Date.now();
  try {
    const hosts = [...new Set(['127.0.0.1', HOST === '0.0.0.0' ? '127.0.0.1' : HOST])];
    const open = new Set();
    const queue = [];
    for (let port = 1; port <= SCAN_MAX; port++) queue.push(port);
    const worker = async () => {
      while (queue.length) {
        const port = queue.shift();
        for (const h of hosts) {
          if (await probe(h, port, 150)) {
            open.add(port);
            break;
          }
        }
      }
    };
    await Promise.all(Array.from({ length: 100 }, worker));
    portCache = { at: Date.now(), ports: [...open].sort((a, b) => a - b), tookMs: Date.now() - started };
  } catch (err) {
    console.error('port scan failed', err);
  } finally {
    scanRunning = false;
  }
}

function scanPorts() {
  if (Date.now() - portCache.at > 60000) runScan(); // not awaited
  return portCache.ports;
}

async function status(viewer = {}) {
  const [bat, svc, procs, pm2List, ports] = await Promise.all([
    battery(), services(), processes(), pm2.list(), Promise.resolve(scanPorts()),
  ]);
  for (const svc of pm2List || []) svc.folder = svc.self ? null : files.serviceFolder(svc.cwd);
  for (const p of procs) {
    const managed = (pm2List || []).find((m) => m.pid === p.pid);
    if (managed && !p.self) {
      p.managedBy = 'pm2';
      if (managed.port) p.port = managed.port;
    }
  }
  return {
    time: new Date().toISOString(),
    uptime: os.uptime(),
    load: os.loadavg(),
    cpus: os.cpus().length,
    memory: memory(),
    disk: disk(),
    battery: bat,
    services: svc,
    processes: procs,
    pm2: pm2List,
    ports,
    portScan: { scanning: scanRunning, at: portCache.at || null, tookMs: portCache.tookMs },
    projectsDir: pm2.PROJECTS_DIR,
    dashboardPort: PORT,
    sshLogins: sshLogins(),
    dashboardLogins: access.list(viewer.ip, viewer.ua),
    security: securityStatus(),
    node: process.version,
  };
}

// SERVER_LINKS=פוקי=https://poco-x3-nfc-poky:3000,שימי=https://mi-a3:3000
// Buttons in the header that open each server's own dashboard. The one named like NODE_NAME is
// marked as the current page. Only http(s) addresses are accepted.
function serverLinks() {
  return String(process.env.SERVER_LINKS || '')
    .split(',')
    .map((pair) => {
      const i = pair.indexOf('=');
      return i > 0 ? [pair.slice(0, i).trim(), pair.slice(i + 1).trim()] : null;
    })
    .filter((p) => p && p[0] && /^https?:\/\/[^\s"'<>]+$/.test(p[1]))
    .map(([name, url]) => {
      const here = name === process.env.NODE_NAME;
      return `<a href="${escHtml(url)}"${here ? ' aria-current="page"' : ''}>${escHtml(name)}</a>`;
    })
    .join('');
}

// The page starts with this device's name (title and heading), so the tab is right before any data loads.
const escHtml = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const INDEX = Buffer.from(
  fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')
    .replace('<title>פוקי · ניטור</title>', `<title>${escHtml(peers.NODE_NAME)} · ניטור</title>`)
    .replace('<span id="node-name">פוקי</span>', `<span id="node-name">${escHtml(peers.NODE_NAME)}</span>`)
    .replace('<!--SERVER_LINKS-->', serverLinks())
);

// HTTPS when TLS_CERT and TLS_KEY point to certificate files (e.g. made with mkcert).
// Without them the dashboard stays on plain HTTP.
const TLS_CERT = process.env.TLS_CERT;
const TLS_KEY = process.env.TLS_KEY;
const useTls = Boolean(TLS_CERT && TLS_KEY);
let tlsOptions = null;
if (useTls) {
  try {
    tlsOptions = { cert: fs.readFileSync(TLS_CERT), key: fs.readFileSync(TLS_KEY) };
  } catch (err) {
    console.error(`Cannot read TLS_CERT/TLS_KEY: ${err.message}`);
    process.exit(1);
  }
}

// Read a request body up to `limit` bytes.
function readBody(req, limit = 10240) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      data += chunk;
      if (Buffer.byteLength(data) > limit) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

async function handler(req, res) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
  if (useTls) res.setHeader('Strict-Transport-Security', 'max-age=31536000');

  const ip = clientIp(req);
  if (isBlocked(ip)) {
    res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': String(BLOCK_MINUTES * 60) });
    res.end('Too many failed logins. Try again later.');
    return;
  }

  const auth = checkAuth(req);
  if (auth !== 'ok') {
    if (auth === 'wrong') recordFailure(ip);
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="poky-monitor", charset="UTF-8"' });
    res.end('Authentication required');
    return;
  }

  access.record(ip, req.headers['user-agent']);

  const { pathname } = new URL(req.url, 'http://localhost');

  if (pathname === '/api/status') {
    try {
      const body = JSON.stringify(await status({ ip, ua: req.headers['user-agent'] }));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(body);
    } catch (err) {
      console.error(err);
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'status failed' }));
    }
    return;
  }

  const json = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  // Devices: this one plus the peers from .env, each with its latest status.
  if (pathname === '/api/nodes') {
    return json(200, { self: { label: peers.NODE_NAME }, peers: await peers.overview() });
  }

  // PM2 on another device: POST /api/peers/<id>/pm2/<name>/<start|stop|restart>
  const peerPm2 = pathname.match(/^\/api\/peers\/([a-z0-9-]{1,32})\/pm2\/([a-z0-9-]{1,32})\/(start|stop|restart)$/);
  if (peerPm2) {
    if (req.method !== 'POST' || !sameOriginAction(req)) return json(403, { error: 'forbidden' });
    const result = await peers.pm2Action(peerPm2[1], peerPm2[2], peerPm2[3]);
    return json(result.status, result.body);
  }

  // File editor. Reads are GET (a foreign site cannot read the response); writes are
  // POST with the same CSRF checks as every other action.
  if (pathname === '/api/fs/list' || pathname === '/api/fs/read') {
    const rel = new URL(req.url, 'http://localhost').searchParams.get('path') || '';
    try {
      return json(200, pathname === '/api/fs/list' ? files.list(rel) : files.read(rel));
    } catch (err) {
      return json(400, { error: err.code === 'ENOENT' ? 'not found' : err.message });
    }
  }
  if (pathname === '/api/fs/write') {
    if (!sameOriginAction(req)) return json(403, { error: 'forbidden' });
    try {
      const input = JSON.parse(await readBody(req, files.MAX_BYTES * 2));
      return json(200, files.write(String(input.path || ''), input.content));
    } catch (err) {
      return json(400, { error: err.code === 'ENOENT' ? 'folder not found' : err.message });
    }
  }

  // PM2: POST /api/pm2/<name>/<start|stop|restart|delete>
  const pm2Action = pathname.match(/^\/api\/pm2\/([a-z0-9-]{1,32})\/(start|stop|restart|delete|watch-on|watch-off)$/);
  if (pm2Action) {
    if (!sameOriginAction(req)) return json(403, { error: 'forbidden' });
    const result = await pm2.action(pm2Action[1], pm2Action[2]);
    portCache.at = 0; // rescan ports on next status
    return json(result.status, result.body);
  }

  // PM2: POST /api/pm2 with JSON { name, type, folder, script, port }
  if (pathname === '/api/pm2') {
    if (!sameOriginAction(req)) return json(403, { error: 'forbidden' });
    let input;
    try {
      input = JSON.parse(await readBody(req));
    } catch {
      return json(400, { error: 'invalid JSON' });
    }
    const result = await pm2.create(input, isPortOpen);
    portCache.at = 0;
    return json(result.status, result.body);
  }

  const action = pathname.match(/^\/api\/processes\/(\d+)\/(stop|restart|watch-on|watch-off)$/);
  if (action) {
    if (!sameOriginAction(req)) return json(403, { error: 'forbidden' });
    try {
      const result = await processAction(action[2], Number(action[1]));
      return json(result.status, result.body);
    } catch (err) {
      console.error(err);
      return json(500, { error: 'action failed' });
    }
  }

  if (pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(INDEX);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
}

const server = useTls ? https.createServer(tlsOptions, handler) : http.createServer(handler);

// When HOST is the Tailscale address, it may not exist yet right after boot.
// In that case keep retrying instead of crashing.
function listen() {
  server.listen(PORT, HOST);
}

// Self health check. Android destroys sockets bound to an address whose network went
// away (e.g. Tailscale reconnecting), and the process keeps running without listening.
// Every 30 seconds the dashboard connects to itself; after two failures in a row it
// exits so PM2 starts it again (and listen() waits for the address if needed).
const HEALTH_HOST = HOST === '0.0.0.0' ? '127.0.0.1' : HOST;
let healthFailures = 0;
let healthTimer = null;

function startHealthCheck() {
  if (healthTimer) return;
  healthTimer = setInterval(async () => {
    if (await probe(HEALTH_HOST, PORT, 3000)) {
      healthFailures = 0;
      return;
    }
    healthFailures += 1;
    console.warn(`${new Date().toISOString()} health check failed (${healthFailures}) on ${HEALTH_HOST}:${PORT}`);
    if (healthFailures >= 2) {
      console.warn(`${new Date().toISOString()} not listening anymore, exiting so PM2 restarts the dashboard`);
      process.exit(1);
    }
  }, Number(process.env.HEALTH_INTERVAL_MS) || 30000);
  healthTimer.unref();
}

server.on('listening', () => {
  runScan();
  startHealthCheck();
  console.log(`${new Date().toISOString()} poky-monitor listening on ${useTls ? 'https' : 'http'}://${HOST}:${PORT}`);
});

server.on('error', (err) => {
  if (err.code === 'EADDRNOTAVAIL') {
    console.warn(`${new Date().toISOString()} ${HOST} not available yet (Tailscale down?), retrying in 10s`);
    setTimeout(listen, 10000);
    return;
  }
  console.error(err);
  process.exit(1);
});

listen();
