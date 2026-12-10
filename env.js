// Environment hygiene: programs started by the dashboard must never receive the
// dashboard's own settings, and above all not DASHBOARD_PASSWORD.

const fs = require('node:fs');

// Every setting the dashboard reads from .env, plus PM2's per-process variables
// (present when the dashboard itself runs under PM2).
const DASHBOARD_KEYS = new Set([
  'PORT', 'HOST', 'DASHBOARD_PASSWORD', 'TLS_CERT', 'TLS_KEY',
  'SERVICES', 'DETAIL_PROCESSES', 'PROJECTS_DIR', 'SERVICE_BIND', 'SCAN_MAX_PORT',
  'MAX_FAILURES', 'BLOCK_MINUTES', 'LOGIN_LOG', 'SSHD_LOG', 'HEALTH_INTERVAL_MS',
  'PM2_SELF_NAME', 'STATIC_PYTHON',
  'pm_id', 'name', 'pm_cwd', 'pm_exec_path', 'pm_out_log_path', 'pm_err_log_path',
  'pm_pid_path', 'pm_uptime', 'status', 'unique_id', 'NODE_APP_INSTANCE', 'PM2_USAGE',
  'PM2_JSON_PROCESSING', 'axm_actions', 'axm_monitor', 'axm_options', 'axm_dynamic',
  'vizion_running', 'km_link', 'exit_code', 'created_at', 'restart_time', 'unstable_restarts',
  'version', 'node_version', 'prev_restart_delay',
]);

// A copy of the dashboard's environment without its own settings.
function cleanEnv(env = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (!DASHBOARD_KEYS.has(key)) out[key] = value;
  }
  return out;
}

// The environment a running process was started with (same user only), or null.
function processEnv(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
    const out = {};
    for (const entry of raw.split('\0')) {
      const eq = entry.indexOf('=');
      if (eq > 0) out[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    return out;
  } catch {
    return null;
  }
}

module.exports = { cleanEnv, processEnv };
