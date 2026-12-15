#!/usr/bin/env node
// Runs the enabled bridges as child processes and keeps them healthy.
//  - Restarts a bridge when it exits (backoff 2s..60s).
//  - Restarts a bridge whose heartbeat file (run/<bridge>.alive) goes stale: a bridge only beats while it is
//    genuinely connected, so a "running but silently disconnected" process gets replaced.
//  - Every WeChat account bound with bin/wechat-qr-login becomes its own bridge, "wechat-<name>".
// Enable bridges with BRIDGES_ENABLED=discord,wecom,wechat (comma list) in .env. Run: node supervisor.mjs
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, STATE, env, csv, ensureDir } from './lib/env.mjs';

const RUN = process.env.BRIDGE_RUNDIR || path.join(ROOT, 'run');
const LOGS = ensureDir(path.join(STATE, 'logs'));
ensureDir(RUN);
const LOG_MAX = 5 * 1024 * 1024;

const defs = {
  discord: { script: 'discord/forwarder.mjs', limit: 180 },
  wecom: { script: 'wecom/forwarder.mjs', limit: 180 },
  wechat: { script: 'wechat/forwarder.mjs', limit: 300, env: { WECHAT_ACCOUNT: 'default' } },
};
const accountsDir = path.join(STATE, 'wechat', 'accounts');
function discover() {
  const wanted = new Set(csv('BRIDGES_ENABLED'));
  try {
    for (const n of fs.readdirSync(accountsDir)) {
      if (/^[a-z0-9][a-z0-9_-]{0,31}$/.test(n) && fs.existsSync(path.join(accountsDir, n, 'account.json'))) {
        defs[`wechat-${n}`] ||= { script: 'wechat/forwarder.mjs', limit: 300, env: { WECHAT_ACCOUNT: n } };
        wanted.add(`wechat-${n}`);
      }
    }
  } catch {}
  return [...wanted].filter((b) => defs[b]);
}

const state = {};
const log = (m) => console.log(`${new Date().toISOString()} [supervisor] ${m}`);
function appendLog(name, line) {
  const f = path.join(LOGS, `${name}.log`);
  try {
    if (fs.existsSync(f) && fs.statSync(f).size > LOG_MAX) fs.renameSync(f, `${f}.1`);
    fs.appendFileSync(f, line.endsWith('\n') ? line : line + '\n', { mode: 0o600 });
  } catch {}
}
function pipe(stream, name) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { appendLog(name, buf.slice(0, i)); buf = buf.slice(i + 1); } });
}
const hbFile = (b) => path.join(RUN, `${b}.alive`);
const hbAge = (b) => { try { return (Date.now() - fs.statSync(hbFile(b)).mtimeMs) / 1000; } catch { return null; } };

function start(b) {
  const s = (state[b] ||= { child: null, backoff: 2000, startedAt: 0, timer: null, stopping: false });
  if (s.child) return;
  try { fs.unlinkSync(hbFile(b)); } catch {}
  const d = defs[b];
  const child = spawn(process.execPath, [path.join(ROOT, d.script)], {
    cwd: ROOT, env: { ...process.env, BRIDGE_RUNDIR: RUN, ...(d.env || {}) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  s.child = child; s.startedAt = Date.now();
  pipe(child.stdout, b); pipe(child.stderr, b);
  log(`${b}: started (pid ${child.pid})`);
  child.on('exit', (code, sig) => {
    s.child = null;
    log(`${b}: exited (code ${code}, signal ${sig})`);
    if (s.stopping) return;
    if (Date.now() - s.startedAt > 600_000) s.backoff = 2000;
    s.timer = setTimeout(() => start(b), s.backoff);
    s.backoff = Math.min(60_000, s.backoff * 2);
  });
}

function tick() {
  for (const b of discover()) {
    const s = state[b];
    if (!s || (!s.child && !s.timer)) { start(b); continue; }
    if (!s.child) continue;
    const age = hbAge(b), up = (Date.now() - s.startedAt) / 1000, limit = defs[b].limit;
    if ((age != null && age > limit) || (age == null && up > limit)) {
      log(`${b}: no heartbeat for ${Math.round(age ?? up)}s (limit ${limit}s); restarting`);
      s.backoff = 2000;
      s.child.kill('SIGTERM');
      setTimeout(() => s.child?.kill('SIGKILL'), 10_000).unref();
    }
  }
}

if (!discover().length) { console.error('Nothing to run. Set BRIDGES_ENABLED=discord,wecom,wechat in .env (and bind WeChat accounts with bin/wechat-qr-login).'); process.exit(78); }
setInterval(tick, 15_000);
tick();
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => {
  log(`${sig}: stopping bridges`);
  for (const s of Object.values(state)) { s.stopping = true; clearTimeout(s.timer); s.child?.kill('SIGTERM'); }
  setTimeout(() => process.exit(0), 3000);
});
