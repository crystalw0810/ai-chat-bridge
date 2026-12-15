#!/usr/bin/env node
/**
 * Discord -> assistant webhook forwarder (inbound only).
 *
 * Holds the Discord Gateway for the bot, and for every message from an
 * allowlisted author in an allowlisted guild channel (or a DM, if enabled)
 * POSTs a JSON event to WEBHOOK_URL. It never posts replies; the assistant
 * backend replies itself (see helpers/discord-reply). Secrets are never logged.
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { Client, GatewayIntentBits, Partials, Events, ChannelType, Status } from 'discord.js';
import { heartbeat } from '../lib/heartbeat.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: process.env.ENV_FILE || path.join(ROOT, '.env'), quiet: true });
// Shared webhook URL/key for all chat forwarders (Discord/WeCom/WeChat).
dotenv.config({ path: process.env.WEBHOOK_ENV_FILE || path.join(ROOT, 'webhook.env'), quiet: true });

const env = (k, d = '') => (process.env[k] ?? d).toString().trim();
const csv = (k) => env(k).split(',').map((s) => s.trim()).filter(Boolean);
const bool = (k, d) => (env(k) === '' ? d : ['1', 'true', 'yes', 'on'].includes(env(k).toLowerCase()));
const int = (k, d) => (env(k) === '' ? d : Number.parseInt(env(k), 10));

function fail(msg) { console.error(`[forwarder] config error: ${msg}`); process.exit(78); }

const cfg = {
  token: env('DISCORD_BOT_TOKEN'),
  guildId: env('FWD_GUILD_ID'),
  channels: new Set(csv('FWD_CHANNEL_ALLOWLIST')),
  authors: new Set(csv('FWD_AUTHOR_ALLOWLIST')),
  dms: bool('FWD_FORWARD_DMS', true),
  typing: bool('FWD_TYPING', true),
  ackReaction: env('FWD_ACK_REACTION'),
  failReaction: env('FWD_FAIL_REACTION', '⚠️'),
  url: env('WEBHOOK_URL'),
  // Strip CR/LF: a trailing newline in the key breaks the HTTP/2 header block.
  key: env('WEBHOOK_KEY').replace(/[\r\n]/g, '').replace(/^authorization:\s*/i, '').replace(/^bearer\s+/i, '').trim(),
  keyHeader: env('WEBHOOK_KEY_HEADER', 'Authorization'),
  keyPrefix: process.env.WEBHOOK_KEY_PREFIX ?? 'Bearer ',
  allowedHosts: new Set(csv('WEBHOOK_ALLOWED_HOSTS')),
  maxAttempts: int('WEBHOOK_MAX_ATTEMPTS', 6),
  timeoutMs: int('WEBHOOK_TIMEOUT_MS', 15000),
  deadLetter: env('FWD_DEAD_LETTER', path.join(ROOT, 'state', 'discord-failed.jsonl')),
};

if (cfg.token.length < 20) fail('DISCORD_BOT_TOKEN missing');
if (!/^\d{15,22}$/.test(cfg.guildId)) fail('FWD_GUILD_ID must be one guild id');
if (!cfg.channels.size) fail('FWD_CHANNEL_ALLOWLIST is empty (fail-closed)');
if (!cfg.authors.size) fail('FWD_AUTHOR_ALLOWLIST is empty (fail-closed)');
if (!cfg.key) fail('WEBHOOK_KEY missing');
if (/^https?:\/\//i.test(cfg.key)) fail('WEBHOOK_KEY looks like a URL, not the sender key');
if (!/^[A-Za-z0-9-]+$/.test(cfg.keyHeader)) fail('WEBHOOK_KEY_HEADER invalid');
let target;
try { target = new URL(cfg.url); } catch { fail('WEBHOOK_URL missing or invalid'); }
if (target.protocol !== 'https:' && !(target.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(target.hostname))) fail('WEBHOOK_URL must be https (plain http only for localhost testing)');
if (!cfg.allowedHosts.has(target.hostname)) fail(`WEBHOOK_URL host ${target.hostname} not in WEBHOOK_ALLOWED_HOSTS`);

const log = (level, msg, extra) =>
  console[level](`${new Date().toISOString()} [forwarder] ${msg}${extra ? ' ' + JSON.stringify(extra) : ''}`);

// ---- delivery queue (serial, preserves message order) ----
const queue = [];
let draining = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function postOnce(payload) {
  const res = await fetch(cfg.url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(cfg.timeoutMs),
    headers: { 'content-type': 'application/json', [cfg.keyHeader]: `${cfg.keyPrefix}${cfg.key}` },
    body: JSON.stringify(payload),
  });
  const text = await res.text().catch(() => '');
  let run;
  try { const j = JSON.parse(text); run = j.runUuid || j.backgroundComposerId; } catch {}
  return { status: res.status, ok: res.ok, run, errText: res.ok ? '' : text.slice(0, 160), retryAfter: res.headers.get('retry-after') };
}

async function deliver(item) {
  const { payload, message } = item;
  for (let attempt = 1; attempt <= cfg.maxAttempts; attempt++) {
    let r;
    try {
      r = await postOnce(payload);
    } catch (e) {
      r = { status: 0, ok: false, errText: e?.name === 'TimeoutError' ? 'timeout' : (e?.cause?.code || e?.name || 'network') };
    }
    if (r.ok) {
      log('info', 'delivered', { messageId: payload.message_id, channelId: payload.channel_id, status: r.status, run: r.run, attempt });
      if (cfg.ackReaction) message.react(cfg.ackReaction).catch(() => {});
      return;
    }
    const retryable = r.status === 0 || r.status === 429 || r.status >= 500;
    log('warn', 'delivery failed', { messageId: payload.message_id, status: r.status, err: r.errText, attempt, retryable });
    if (!retryable || attempt === cfg.maxAttempts) break;
    const backoff = r.status === 429 && Number(r.retryAfter) > 0
      ? Number(r.retryAfter) * 1000
      : Math.min(60000, 1000 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 500);
    await sleep(backoff);
  }
  try {
    fs.mkdirSync(path.dirname(cfg.deadLetter), { recursive: true, mode: 0o700 });
    fs.appendFileSync(cfg.deadLetter, JSON.stringify({ failed_at: new Date().toISOString(), ...payload }) + '\n', { mode: 0o600 });
  } catch {}
  log('error', 'gave up; saved to dead-letter file', { messageId: payload.message_id });
  if (cfg.failReaction) message.react(cfg.failReaction).catch(() => {});
}

async function drain() {
  if (draining) return;
  draining = true;
  try { while (queue.length) await deliver(queue.shift()); } finally { draining = false; }
}

// ---- Discord ----
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.DirectMessages],
  partials: [Partials.Channel],
});

const seen = new Map();
function dedupe(id) {
  const now = Date.now();
  for (const [k, t] of seen) if (t < now) seen.delete(k);
  if (seen.has(id)) return true;
  seen.set(id, now + 10 * 60 * 1000);
  return false;
}

client.once(Events.ClientReady, (c) => {
  log('info', `online as ${c.user.tag}`, {
    id: c.user.id, guild: cfg.guildId, channels: [...cfg.channels], authors: [...cfg.authors],
    dms: cfg.dms, webhookHost: target.hostname, keyHeader: cfg.keyHeader,
  });
});

client.on(Events.MessageCreate, (message) => {
  try {
    if (message.author.id === client.user.id || message.author.bot) return;
    if (!cfg.authors.has(message.author.id)) return;
    const isDm = message.channel.type === ChannelType.DM;
    let channelName;
    let parentId = null;
    if (isDm) {
      if (!cfg.dms) return;
      channelName = 'DM';
    } else {
      if (message.guildId !== cfg.guildId) return;
      parentId = message.channel.isThread?.() ? message.channel.parentId : null;
      if (!cfg.channels.has(message.channelId) && !(parentId && cfg.channels.has(parentId))) return;
      channelName = message.channel.name;
    }
    if (dedupe(message.id)) return;

    if (cfg.typing) message.channel.sendTyping().catch(() => {});

    const attachments = [...message.attachments.values()].map((a) => a.url);
    const where = isDm ? 'a Discord DM' : `Discord #${channelName}`;
    const payload = {
      context: `New message from ${message.author.username} in ${where} (channel ${message.channelId}, message ${message.id}): ${message.content || '(no text)'}${attachments.length ? ` [${attachments.length} attachment(s)]` : ''}`,
      platform: 'discord',
      source: 'discord',
      guild_id: isDm ? null : message.guildId,
      channel_id: message.channelId,
      channel_name: channelName,
      parent_channel_id: parentId,
      is_dm: isDm,
      author_id: message.author.id,
      author_name: message.member?.displayName || message.author.globalName || message.author.username,
      author_username: message.author.username,
      message_id: message.id,
      content: message.content || '',
      attachments,
      timestamp: message.createdAt.toISOString(),
      reply_to_message_id: message.reference?.messageId || null,
    };
    log('info', 'queued', { messageId: message.id, channelId: message.channelId, chars: payload.content.length, attachments: attachments.length });
    queue.push({ payload, message });
    drain();
  } catch (e) {
    log('error', 'handler error', { type: e?.name });
  }
});

client.on(Events.Error, (e) => log('error', 'client error', { type: e?.name }));

// ---- connection-state logging + liveness heartbeat (run/discord.alive) ----
// Failure mode this guards against: process alive, gateway silently dead, nothing forwarded.
// beat() only while the shard is READY and Discord acked a gateway heartbeat recently.
const hb = heartbeat('discord');
const HB_ACK_MAX_MS = int('FWD_HB_ACK_MAX_MS', 150_000); // gateway heartbeat interval is ~41s
const SELF_EXIT_MS = int('FWD_SELF_EXIT_MS', 300_000);   // unhealthy this long => exit so the supervisor restarts
const startedAt = Date.now();
let lastHealthy = 0;
let lastState = '';
const statusName = (n) => Object.keys(Status).find((k) => Status[k] === n) ?? String(n);
function gatewayHealth() {
  const shard = client.ws.shards.first();
  if (!shard) return { ok: false, state: 'no-shard' };
  const ackAge = shard.lastPingTimestamp > 0 ? Date.now() - shard.lastPingTimestamp : Infinity;
  const ok = shard.status === Status.Ready && ackAge < HB_ACK_MAX_MS;
  return { ok, state: statusName(shard.status), ackAgeS: Number.isFinite(ackAge) ? Math.round(ackAge / 1000) : null, ping: shard.ping };
}
function check() {
  const h = gatewayHealth();
  if (!h.ok && h.state === 'Ready' && h.ackAgeS == null && Date.now() - startedAt < 90_000) return; // first heartbeat ack pending
  const state = h.ok ? 'healthy' : `unhealthy:${h.state}${h.ackAgeS == null ? '' : `/ack${h.ackAgeS > HB_ACK_MAX_MS / 1000 ? '-stale' : ''}`}`;
  if (state !== lastState) { log(h.ok ? 'info' : 'warn', `gateway ${state}`, h); lastState = state; }
  if (h.ok) { lastHealthy = Date.now(); hb.beat(`ready ping ${h.ping}ms ack ${h.ackAgeS}s ago`); return; }
  if (Date.now() - Math.max(lastHealthy, startedAt) > SELF_EXIT_MS) {
    log('error', `gateway unhealthy for >${SELF_EXIT_MS / 1000}s; exiting so the supervisor restarts a fresh process`, h);
    process.exit(1);
  }
}
setInterval(check, 20_000);
client.once(Events.ClientReady, () => setTimeout(check, 1000));

client.on(Events.ShardDisconnect, (ev, id) => {
  log('error', 'shard disconnected (will not reconnect); exiting for restart', { shard: id, code: ev?.code });
  process.exit(1);
});
client.on(Events.Invalidated, () => { log('error', 'session invalidated; exiting for restart'); process.exit(1); });
client.on(Events.ShardReconnecting, (id) => log('warn', 'shard reconnecting', { shard: id }));
client.on(Events.ShardResume, (id, replayed) => log('info', 'shard resumed', { shard: id, replayed }));
client.on(Events.ShardReady, (id) => log('info', 'shard ready', { shard: id }));
client.on(Events.ShardError, (e, id) => log('error', 'shard error', { shard: id, type: e?.name, code: e?.code, msg: String(e?.message || '').slice(0, 120) }));
client.on(Events.Warn, (m) => log('warn', 'client warn', { msg: String(m).slice(0, 160) }));
// Selected gateway debug lines (connection lifecycle only; never anything mentioning the token).
const DEBUG_RE = /zombie|resum|reconnect|identif|destroy|clos|disconnect|connecting|invalid|hello/i;
client.on(Events.Debug, (m) => {
  const s = String(m);
  if (/token/i.test(s) || /Heartbeat acknowledged/i.test(s) || !DEBUG_RE.test(s)) return;
  log('info', 'gw', { msg: s.replace(/\s+/g, ' ').slice(0, 200) });
});

client.login(cfg.token).catch((e) => {
  log('error', 'login failed', { type: e?.name, code: e?.code });
  process.exit(1);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    log('info', `shutdown ${sig}; ${queue.length} undelivered in queue`);
    for (const item of queue) {
      try { fs.appendFileSync(cfg.deadLetter, JSON.stringify({ failed_at: new Date().toISOString(), reason: 'shutdown', ...item.payload }) + '\n', { mode: 0o600 }); } catch {}
    }
    client.destroy();
    process.exit(0);
  });
}
