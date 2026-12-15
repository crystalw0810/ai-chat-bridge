// Shared webhook sender (forwards chat messages to your assistant backend): serial queue, retries on network/429/5xx,
// dead-letter file. Never logs the key.
import fs from 'node:fs';
import path from 'node:path';
import { env, csv, STATE, ensureDir } from './env.mjs';

export function webhookConfig() {
  const url = env('WEBHOOK_URL');
  // Accept the key, "Bearer <key>", or a pasted "Authorization: Bearer <key>" line.
  const key = env('WEBHOOK_KEY').replace(/[\r\n]/g, '').replace(/^authorization:\s*/i, '').replace(/^bearer\s+/i, '').trim();
  const cfg = {
    url, key,
    header: env('WEBHOOK_KEY_HEADER', 'Authorization'),
    prefix: process.env.WEBHOOK_KEY_PREFIX ?? 'Bearer ',
    hosts: new Set(csv('WEBHOOK_ALLOWED_HOSTS')),
    maxAttempts: Number(env('WEBHOOK_MAX_ATTEMPTS', '6')) || 6,
    timeoutMs: Number(env('WEBHOOK_TIMEOUT_MS', '15000')) || 15000,
  };
  const errors = [];
  let u;
  try { u = new URL(url); } catch { errors.push('WEBHOOK_URL missing/invalid'); }
  const localDev = u && ['localhost', '127.0.0.1'].includes(u.hostname);
  if (u && u.protocol !== 'https:' && !(localDev && u.protocol === 'http:')) errors.push('WEBHOOK_URL must be https (plain http only for localhost testing)');
  if (u && !cfg.hosts.has(u.hostname)) errors.push(`WEBHOOK_URL host ${u.hostname} is not listed in WEBHOOK_ALLOWED_HOSTS`);
  if (!key) errors.push('WEBHOOK_KEY missing');
  else if (/^https?:\/\//i.test(key)) errors.push('WEBHOOK_KEY looks like a URL, not the sender key');
  if (!/^[A-Za-z0-9-]+$/.test(cfg.header)) errors.push('WEBHOOK_KEY_HEADER invalid');
  cfg.errors = errors;
  cfg.host = u?.hostname;
  return cfg;
}

export async function postOnce(cfg, payload) {
  const res = await fetch(cfg.url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(cfg.timeoutMs),
    headers: { 'content-type': 'application/json', [cfg.header]: `${cfg.prefix}${cfg.key}` },
    body: JSON.stringify(payload),
  });
  const text = await res.text().catch(() => '');
  let run;
  try { const j = JSON.parse(text); run = j.runUuid || j.backgroundComposerId; } catch {}
  return { ok: res.ok, status: res.status, run, retryAfter: res.headers.get('retry-after'), err: res.ok ? '' : text.slice(0, 160) };
}

export function createSender(cfg, { platform, log }) {
  const queue = [];
  let draining = false;
  const deadLetter = path.join(STATE, `${platform}-failed.jsonl`);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function deliver({ payload, onDone }) {
    for (let attempt = 1; attempt <= cfg.maxAttempts; attempt++) {
      let r;
      try { r = await postOnce(cfg, payload); } catch (e) { r = { status: 0, ok: false, err: e?.name === 'TimeoutError' ? 'timeout' : (e?.cause?.code || e?.name || 'network') }; }
      if (r.ok) { log('info', 'delivered', { id: payload.msg_id || payload.msgid || payload.message_id, status: r.status, run: r.run, attempt }); onDone?.(true); return; }
      const retryable = r.status === 0 || r.status === 429 || r.status >= 500;
      log('warn', 'delivery failed', { id: payload.msg_id || payload.msgid || payload.message_id, status: r.status, err: r.err, attempt, retryable });
      if (!retryable || attempt === cfg.maxAttempts) break;
      await sleep(r.status === 429 && Number(r.retryAfter) > 0 ? Number(r.retryAfter) * 1000 : Math.min(60000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 500));
    }
    try { ensureDir(STATE); fs.appendFileSync(deadLetter, JSON.stringify({ failed_at: new Date().toISOString(), ...payload }) + '\n', { mode: 0o600 }); } catch {}
    log('error', 'gave up; saved to dead-letter', { file: path.basename(deadLetter) });
    onDone?.(false);
  }
  async function drain() {
    if (draining) return;
    draining = true;
    try { while (queue.length) await deliver(queue.shift()); } finally { draining = false; }
  }
  return {
    send(payload, onDone) {
      queue.push({ payload, onDone }); drain();
    },
    pending: () => queue.length,
    flushToDeadLetter(reason) {
      for (const { payload } of queue.splice(0)) {
        try { fs.appendFileSync(deadLetter, JSON.stringify({ failed_at: new Date().toISOString(), reason, ...payload }) + '\n', { mode: 0o600 }); } catch {}
      }
    },
  };
}

export function makeLogger(tag) {
  return (level, msg, extra) => console[level === 'debug' ? 'log' : level](`${new Date().toISOString()} [${tag}] ${msg}${extra ? ' ' + JSON.stringify(extra) : ''}`);
}
