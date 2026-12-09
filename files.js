// File editor backend: list, read and write text files of services under PROJECTS_DIR.
// Guard rails: no paths outside PROJECTS_DIR (symlinks resolved), never the dashboard's
// own folder, no dotfiles (.env, .git), no certificates, no node_modules, text files only.

const fs = require('node:fs');
const path = require('node:path');
const { PROJECTS_DIR } = require('./pm2');

const SELF_DIR = fs.realpathSync(__dirname);
const MAX_BYTES = 200 * 1024;
const TEXT_EXT = new Set([
  '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.json', '.md', '.txt',
  '.py', '.svg', '.xml', '.yml', '.yaml', '.csv',
]);
const BLOCKED_NAMES = new Set(['node_modules', 'certs']);

function root() {
  return fs.realpathSync(PROJECTS_DIR);
}

// Check every part of a path relative to PROJECTS_DIR.
function checkParts(relative) {
  const parts = relative.split(/[\\/]+/).filter(Boolean);
  for (const part of parts) {
    if (part === '..') throw new Error('invalid path');
    if (part.startsWith('.')) throw new Error('hidden files are not editable');
    if (BLOCKED_NAMES.has(part)) throw new Error('this folder is not editable');
  }
  const last = parts[parts.length - 1] || '';
  if (/\.(pem|key|crt)$/i.test(last)) throw new Error('certificates are not editable');
  return parts;
}

function insideRoot(real) {
  const r = root();
  return real === r || real.startsWith(r + path.sep);
}

function notSelf(real) {
  return !(real === SELF_DIR || real.startsWith(SELF_DIR + path.sep));
}

// Resolve an existing path (file or folder).
function resolveExisting(relative) {
  checkParts(relative);
  const real = fs.realpathSync(path.resolve(root(), relative));
  if (!insideRoot(real)) throw new Error('path must be inside the projects folder');
  if (!notSelf(real)) throw new Error("the dashboard's own files are not editable here");
  return real;
}

// Resolve a file that may not exist yet: its folder must exist and pass the checks.
function resolveForWrite(relative) {
  const parts = checkParts(relative);
  if (!parts.length) throw new Error('file name is required');
  const name = parts[parts.length - 1];
  if (!TEXT_EXT.has(path.extname(name).toLowerCase())) throw new Error('only text files can be edited');
  const dir = resolveExisting(parts.slice(0, -1).join('/'));
  const target = path.join(dir, name);
  if (fs.existsSync(target)) {
    const real = fs.realpathSync(target);
    if (!insideRoot(real) || !notSelf(real)) throw new Error('path must be inside the projects folder');
    return real;
  }
  return target;
}

function list(relative = '') {
  const dir = resolveExisting(relative);
  if (!fs.statSync(dir).isDirectory()) throw new Error('not a folder');
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => !e.name.startsWith('.') && !BLOCKED_NAMES.has(e.name))
    .filter((e) => notSelf(path.join(dir, e.name)))
    .map((e) => {
      const isDir = e.isDirectory();
      const editable = !isDir && TEXT_EXT.has(path.extname(e.name).toLowerCase()) && !/\.(pem|key|crt)$/i.test(e.name);
      let size = null;
      try {
        if (!isDir) size = fs.statSync(path.join(dir, e.name)).size;
      } catch {
        /* ignore */
      }
      return { name: e.name, type: isDir ? 'dir' : 'file', editable, size };
    })
    .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
  return { path: path.relative(root(), dir).split(path.sep).join('/'), entries };
}

function read(relative) {
  const file = resolveExisting(relative);
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error('not a file');
  if (!TEXT_EXT.has(path.extname(file).toLowerCase())) throw new Error('only text files can be edited');
  if (stat.size > MAX_BYTES) throw new Error('file is too large to edit here (200 KB max)');
  return { path: relative, content: fs.readFileSync(file, 'utf8') };
}

function write(relative, content) {
  if (typeof content !== 'string') throw new Error('content must be text');
  if (Buffer.byteLength(content) > MAX_BYTES) throw new Error('file is too large (200 KB max)');
  const file = resolveForWrite(relative);
  // Write to a temp file, then rename: a crash mid-write never leaves a half file.
  const tmp = path.join(path.dirname(file), `.poky-tmp-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, file);
  console.log(`${new Date().toISOString()} edited ${relative}`);
  return { ok: true };
}

// Folder of a service, relative to PROJECTS_DIR, or null if it is outside / is the dashboard.
function serviceFolder(cwd) {
  if (!cwd) return null;
  try {
    const real = fs.realpathSync(cwd);
    if (!insideRoot(real) || !notSelf(real)) return null;
    return path.relative(root(), real).split(path.sep).join('/');
  } catch {
    return null;
  }
}

module.exports = { list, read, write, serviceFolder, MAX_BYTES };
