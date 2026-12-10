// PM2 integration: list services, start/stop/restart/delete them, and add new ones.
// The dashboard only ever calls the pm2 binary with an argument list (execFile, no shell),
// so nothing a user types can be run as a shell command.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { cleanEnv } = require('./env');

const SELF_NAME = process.env.PM2_SELF_NAME || 'poky-monitor';
const PROJECTS_DIR = path.resolve(process.env.PROJECTS_DIR || path.join(os.homedir(), 'projects'));
// Address new services listen on. Default: the dashboard's own HOST (Tailscale only).
const SERVICE_BIND = process.env.SERVICE_BIND || process.env.HOST || '127.0.0.1';
const RESERVED_PORTS = new Set([8022, Number(process.env.PORT) || 3000]);
// Python binary used for static sites ('python' on Termux).
const PYTHON = process.env.STATIC_PYTHON || 'python';
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

function pm2(args, extraEnv = {}, timeout = 20000) {
  return new Promise((resolve) => {
    execFile('pm2', args, { timeout, env: { ...cleanEnv(), ...extraEnv } }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout), stderr: String(stderr), error: err });
    });
  });
}

// Returns null when pm2 is not installed or not running.
// For services started by hand with --env-file=<file>: read PORT and whether TLS is set
// from that file. Only these keys are read; nothing else from the file leaves this function.
function envFileInfo(env) {
  const args = [].concat(env.node_args || [], env.interpreter_args || []).join(' ');
  const m = args.match(/--env-file(?:-if-exists)?=(?:"([^"]+)"|(\S+))/);
  if (!m) return {};
  const file = path.resolve(env.pm_cwd || '/', m[1] || m[2]);
  try {
    const values = {};
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const kv = line.match(/^\s*(PORT|TLS_CERT|TLS_KEY)\s*=\s*"?([^"#\r]*)"?/);
      if (kv) values[kv[1]] = kv[2].trim();
    }
    return { port: Number(values.PORT) || null, tls: Boolean(values.TLS_CERT && values.TLS_KEY) };
  } catch {
    return {};
  }
}

async function list() {
  const r = await pm2(['jlist']);
  if (!r.ok) return null;
  let raw;
  try {
    // pm2 may print warnings before the JSON; take from the first "[".
    raw = JSON.parse(r.stdout.slice(r.stdout.indexOf('[')));
  } catch {
    return null;
  }
  return raw.map((p) => {
    const env = p.pm2_env || {};
    const fromFile = env.POKY_PORT ? {} : envFileInfo(env);
    const self = p.name === SELF_NAME;
    return {
      id: p.pm_id,
      name: p.name,
      pid: p.pid || null,
      status: env.status, // online, stopped, errored, launching...
      uptimeSince: env.status === 'online' ? env.pm_uptime : null,
      restarts: env.restart_time || 0,
      memory: p.monit ? p.monit.memory : null,
      cpu: p.monit ? p.monit.cpu : null,
      port: env.POKY_PORT ? Number(env.POKY_PORT) : self ? Number(process.env.PORT) || 3000 : fromFile.port || null,
      tls: self ? Boolean(process.env.TLS_CERT && process.env.TLS_KEY) : Boolean(fromFile.tls),
      cwd: env.pm_cwd || null,
      self: p.name === SELF_NAME,
      watch: env.watch === true,
      // static = Python http.server (watch is pointless there), node = everything else
      kind: env.POKY_TYPE || (/^python/.test(path.basename(env.pm_exec_path || '')) ? 'static' : 'node'),
    };
  });
}

async function find(name) {
  const services = await list();
  if (!services) return { error: 'pm2 is not available', code: 503 };
  const svc = services.find((s) => s.name === name);
  if (!svc) return { error: 'service not found', code: 404 };
  return { svc };
}

async function save() {
  // Persist the list so "pm2 resurrect" at boot brings the same services back.
  await pm2(['save', '--force']);
}

const WATCH_IGNORE = '--ignore-watch=node_modules .git *.log';

async function action(name, verb) {
  const found = await find(name);
  if (found.error) return { status: found.code, body: { error: found.error } };
  if (found.svc.self) return { status: 400, body: { error: 'the dashboard cannot control itself' } };
  const id = String(found.svc.id);
  let r;
  if (verb === 'watch-on' || verb === 'watch-off') {
    if (found.svc.kind !== 'node') return { status: 400, body: { error: 'watch is only for Node services' } };
    // PM2: "restart --watch" turns it on; turning it off needs "stop --watch" then "start".
    r = verb === 'watch-on'
      ? await pm2(['restart', id, '--watch', WATCH_IGNORE])
      : (await pm2(['stop', id, '--watch'])).ok ? await pm2(['start', id]) : { ok: false };
  } else {
    r = await pm2([verb, id]);
  }
  if (!r.ok) return { status: 500, body: { error: `pm2 ${verb} failed` } };
  await save();
  console.log(`${new Date().toISOString()} pm2 ${verb} ${name}`);
  return { status: 200, body: { ok: true } };
}

// A folder inside PROJECTS_DIR, resolved with symlinks, so "../" tricks cannot escape it.
function projectPath(relative) {
  if (typeof relative !== 'string' || !relative.trim()) throw new Error('folder is required');
  const full = path.resolve(PROJECTS_DIR, relative.trim());
  const real = fs.realpathSync(full);
  const root = fs.realpathSync(PROJECTS_DIR);
  if (real !== root && !real.startsWith(root + path.sep)) throw new Error('folder must be inside the projects folder');
  return real;
}

async function create(input, isPortOpen) {
  const name = String(input.name || '').trim();
  const type = input.type;
  const port = Number(input.port);

  if (!NAME_RE.test(name)) return bad('name: lowercase letters, digits and "-", up to 32 characters');
  if (name === SELF_NAME) return bad('this name is reserved');
  if (!['static', 'node'].includes(type)) return bad('type must be static or node');
  if (!Number.isInteger(port) || port < 1025 || port > 65535) return bad('port must be between 1025 and 65535');
  if (RESERVED_PORTS.has(port)) return bad('this port is reserved');

  const existing = await list();
  if (!existing) return { status: 503, body: { error: 'pm2 is not available' } };
  if (existing.some((s) => s.name === name)) return bad('a service with this name already exists');
  if (existing.some((s) => s.port === port)) return bad('another service already uses this port');
  if (await isPortOpen(port)) return bad('something is already listening on this port');

  let dir;
  try {
    dir = projectPath(input.folder);
    if (!fs.statSync(dir).isDirectory()) return bad('folder not found');
  } catch (err) {
    return bad(err.code === 'ENOENT' ? 'folder not found' : err.message);
  }

  let args;
  if (type === 'static') {
    args = ['start', PYTHON, '--name', name, '--interpreter', 'none', '--cwd', dir,
      '--', '-m', 'http.server', String(port), '--bind', SERVICE_BIND];
  } else {
    const script = String(input.script || '').trim();
    if (!/^[\w./-]+\.(c|m)?js$/.test(script)) return bad('script must be a .js file');
    let scriptPath;
    try {
      scriptPath = fs.realpathSync(path.resolve(dir, script));
    } catch {
      return bad('script not found');
    }
    if (!scriptPath.startsWith(dir + path.sep)) return bad('script must be inside the folder');
    args = ['start', scriptPath, '--name', name, '--cwd', dir];
  }

  // POKY_PORT lets the dashboard show the port; PORT and HOST are for the app itself.
  const r = await pm2(args, { POKY_PORT: String(port), POKY_TYPE: type, PORT: String(port), HOST: SERVICE_BIND });
  if (!r.ok) return { status: 500, body: { error: 'pm2 start failed' } };
  await save();
  console.log(`${new Date().toISOString()} pm2 created ${name} (${type}) on ${port} from ${dir}`);
  return { status: 201, body: { ok: true } };
}

function bad(message) {
  return { status: 400, body: { error: message } };
}

module.exports = { list, action, create, SELF_NAME, PROJECTS_DIR, SERVICE_BIND };
