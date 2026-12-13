// Other devices running poky-monitor ("peers"), shown in this dashboard as one system.
// The server fetches each peer's /api/status over Tailscale and passes it to the browser,
// so the peer's password never reaches the browser. Settings live in .env only:
//   NODE_NAME=Poky                         this device's name in the device bar
//   PEERS=mia3                             ids of the other devices, comma separated
//   PEER_MIA3_URL=https://<host>:3000      address of that device's dashboard
//   PEER_MIA3_PASSWORD=...                 its DASHBOARD_PASSWORD
//   PEER_MIA3_LABEL=Mi A3                  name shown in the device bar (optional)
//   PEER_CA=/path/to/rootCA.pem            CA that signed the peers' certificates (mkcert), for https
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');

const TIMEOUT_MS = 6000;
const CACHE_MS = 8000;
// After a wrong password, wait before trying again: every try counts as a failed login
// on the other device, and after 5 of them it blocks this server for 15 minutes.
const AUTH_BACKOFF_MS = 5 * 60 * 1000;

let ca;
if (process.env.PEER_CA) {
  try {
    ca = fs.readFileSync(process.env.PEER_CA);
  } catch (err) {
    console.error(`Cannot read PEER_CA: ${err.message}`);
  }
}

const PEERS = String(process.env.PEERS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter((id) => /^[a-z0-9-]{1,32}$/.test(id))
  .map((id) => {
    const key = id.toUpperCase().replace(/-/g, '_');
    const url = process.env[`PEER_${key}_URL`];
    let parsed = null;
    try {
      parsed = url ? new URL(url) : null;
    } catch {
      parsed = null;
    }
    return {
      id,
      label: process.env[`PEER_${key}_LABEL`] || id,
      url: parsed,
      password: process.env[`PEER_${key}_PASSWORD`] || '',
    };
  });

const byId = (id) => PEERS.find((p) => p.id === id) || null;

// One HTTP(S) request to a peer's dashboard. Resolves { status, body } or throws.
function request(peer, method, path, { timeout = TIMEOUT_MS } = {}) {
  if (!peer.url) return Promise.reject(new Error('missing URL in .env'));
  if (!peer.password) return Promise.reject(new Error('missing password in .env'));
  const lib = peer.url.protocol === 'https:' ? https : http;
  const auth = Buffer.from(`admin:${peer.password}`).toString('base64');
  return new Promise((resolve, reject) => {
    const req = lib.request(
      {
        protocol: peer.url.protocol,
        hostname: peer.url.hostname,
        port: peer.url.port,
        path,
        method,
        timeout,
        ca,
        headers: {
          Authorization: `Basic ${auth}`,
          'X-Poky-Action': '1',
          'User-Agent': 'poky-monitor-peer',
          ...(method === 'POST' ? { 'Content-Length': 0 } : {}),
        },
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
          if (data.length > 2_000_000) req.destroy(new Error('response too large'));
        });
        res.on('end', () => {
          let body = null;
          try {
            body = JSON.parse(data);
          } catch {
            body = { error: data.slice(0, 200) };
          }
          resolve({ status: res.statusCode, body });
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('no answer (timeout)')));
    req.on('error', reject);
    req.end();
  });
}

// Reasons shown in the device bar (Hebrew, like the rest of the dashboard).
function explain(err, status) {
  if (status === 401) return 'סיסמה שגויה ב-.env (ניסיון חוזר בעוד 5 דקות)';
  if (status === 429) return 'המכשיר חסם את השרת הזה זמנית (יותר מדי סיסמאות שגויות)';
  if (status) return `המכשיר ענה HTTP ${status}`;
  const code = err && err.code;
  if (code === 'ECONNREFUSED') return 'המכשיר מחובר, אבל הדשבורד שלו לא רץ';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'שם המכשיר לא נמצא (Tailscale כבוי?)';
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return 'המכשיר לא זמין (כבוי, או Tailscale כבוי)';
  if ((code && code.startsWith('ERR_TLS')) || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'SELF_SIGNED_CERT_IN_CHAIN') {
    return 'התעודה של המכשיר לא מוכרת (חסר PEER_CA ב-.env)';
  }
  if (err && /missing URL/.test(err.message)) return 'חסרה כתובת ב-.env';
  if (err && /missing password/.test(err.message)) return 'חסרה סיסמה ב-.env';
  if (err && /timeout/.test(err.message)) return 'המכשיר לא עונה (timeout)';
  return (err && err.message) || 'שגיאה לא ידועה';
}

const cache = new Map(); // id -> { at, value }

async function peerStatus(peer) {
  const hit = cache.get(peer.id);
  if (hit && Date.now() - hit.at < (hit.authFailed ? AUTH_BACKOFF_MS : CACHE_MS)) return hit.value;
  let value;
  let authFailed = false;
  try {
    const r = await request(peer, 'GET', '/api/status');
    authFailed = r.status === 401 || r.status === 429;
    value = r.status === 200 ? { ok: true, status: r.body } : { ok: false, error: explain(null, r.status) };
  } catch (err) {
    value = { ok: false, error: explain(err) };
  }
  cache.set(peer.id, { at: Date.now(), value, authFailed });
  return value;
}

// For the browser: every peer with its latest status (or the reason it has none).
async function overview() {
  const results = await Promise.all(PEERS.map(peerStatus));
  return PEERS.map((p, i) => ({
    id: p.id,
    label: p.label,
    host: p.url ? p.url.hostname : null,
    secure: p.url ? p.url.protocol === 'https:' : false,
    ...results[i],
  }));
}

// PM2 start/stop/restart on a peer, passed through with the peer's own checks.
async function pm2Action(id, name, verb) {
  const peer = byId(id);
  if (!peer) return { status: 404, body: { error: 'unknown device' } };
  try {
    const r = await request(peer, 'POST', `/api/pm2/${encodeURIComponent(name)}/${verb}`, { timeout: 30000 });
    cache.delete(peer.id);
    return r.status === 401 || r.status === 429 ? { status: 502, body: { error: explain(null, r.status) } } : r;
  } catch (err) {
    return { status: 502, body: { error: explain(err) } };
  }
}

module.exports = { PEERS, overview, pm2Action, NODE_NAME: process.env.NODE_NAME || 'פוקי' };
