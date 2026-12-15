#!/usr/bin/env node
/**
 * WeCom AI-bot -> assistant webhook forwarder.
 * Mirrors @wecom/wecom-openclaw-plugin 2026.4.8: same SDK (@wecom/aibot-node-sdk 1.0.6),
 * WebSocket wss://openws.work.weixin.qq.com, aibot_subscribe auth, 30s heartbeat,
 * exponential reconnect. Holds the ONLY connection for the bot, so replies go through
 * this process via a local Unix socket (helpers/wecom-reply).
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import AiBot, { generateReqId } from '@wecom/aibot-node-sdk';
import { env, csv, bool, STATE, ensureDir } from '../lib/env.mjs';
import { webhookConfig, createSender, makeLogger } from '../lib/webhook.mjs';
import { appendChat } from '../lib/chatlog.mjs';
import { heartbeat } from '../lib/heartbeat.mjs';

const log = makeLogger('wecom');
const BUSY_NOTICE = env('BRIDGE_BUSY_NOTICE', 'Still working on it. I will send the answer as a separate message when it is ready.');
const fail = (m) => { console.error(`[wecom] config error: ${m}`); process.exit(78); };

const cfg = {
  botId: env('WECOM_BOT_ID'),
  secret: env('WECOM_SECRET'),
  wsUrl: env('WECOM_WS_URL') || undefined,
  dmAllow: new Set(csv('WECOM_DM_ALLOW')),
  groupPolicy: env('WECOM_GROUP_POLICY', 'open'),
  groupAllow: new Set(csv('WECOM_GROUP_ALLOW')),
  thinking: bool('WECOM_THINKING', true),
  streamWindowMs: Number(env('WECOM_STREAM_WINDOW_MS', '300000')),
  sock: env('WECOM_SOCKET', path.join(STATE, 'wecom.sock')),
  mediaDir: path.join(STATE, 'media', 'wecom'),
};
if (!cfg.botId || !cfg.secret) fail('WECOM_BOT_ID / WECOM_SECRET missing');
if (!['open', 'allowlist', 'disabled'].includes(cfg.groupPolicy)) fail('WECOM_GROUP_POLICY must be open|allowlist|disabled');
const wh = webhookConfig();
if (wh.errors.length) fail(wh.errors.join('; '));
const sender = createSender(wh, { platform: 'wecom', log });

const sdkLogger = {
  debug() {}, info: (...a) => log('info', `sdk: ${a.join(' ')}`.slice(0, 300)),
  warn: (...a) => log('warn', `sdk: ${a.join(' ')}`.slice(0, 300)), error: (...a) => log('error', `sdk: ${a.join(' ')}`.slice(0, 300)),
};
const ws = new AiBot.WSClient({
  botId: cfg.botId, secret: cfg.secret, wsUrl: cfg.wsUrl, logger: sdkLogger,
  heartbeatInterval: 30_000, maxReconnectAttempts: -1, maxAuthFailureAttempts: 5,
  scene: 1, plug_version: '2026.4.8',
});

// req_id -> { headers, streamId, chatId, at, finished, thinking }
const pending = new Map();
const seen = new Map();

function allowed(body) {
  const sender = body.from?.userid || '';
  if (body.chattype === 'group') {
    if (cfg.groupPolicy === 'disabled') return false;
    if (cfg.groupPolicy === 'allowlist' && !cfg.groupAllow.has(body.chatid) && !cfg.groupAllow.has('*')) return false;
    return true;
  }
  return cfg.dmAllow.has('*') || cfg.dmAllow.has(sender);
}

function parse(body) {
  const text = [];
  const media = [];
  const push = (t, o) => o?.url && media.push({ type: t, url: o.url, aeskey: o.aeskey, filename: o.filename || o.file_name });
  if (body.msgtype === 'text') text.push(body.text?.content || '');
  if (body.msgtype === 'voice') text.push(body.voice?.content || '');
  if (body.msgtype === 'image') push('image', body.image);
  if (body.msgtype === 'file') push('file', body.file);
  if (body.msgtype === 'video') push('video', body.video);
  if (body.msgtype === 'mixed') for (const it of body.mixed?.msg_item || []) {
    if (it.msgtype === 'text') text.push(it.text?.content || '');
    if (it.msgtype === 'image') push('image', it.image);
  }
  let quote = null;
  const q = body.quote;
  if (q) {
    if (q.msgtype === 'text') quote = q.text?.content || null;
    else if (q.msgtype === 'voice') quote = q.voice?.content || null;
    else if (q.msgtype === 'image') { push('image', q.image); quote = '[image]'; }
    else if (q.msgtype === 'file') { push('file', q.file); quote = '[file]'; }
  }
  let content = text.filter(Boolean).join('\n').trim();
  if (body.chattype === 'group') content = content.replace(/^(@\S+\s*)+/, '').trim();
  return { content, media, quote };
}

async function saveMedia(msgid, media) {
  const out = [];
  ensureDir(cfg.mediaDir);
  for (let i = 0; i < media.length; i++) {
    const m = media[i];
    try {
      const { buffer, filename } = await ws.downloadFile(m.url, m.aeskey);
      const ext = path.extname(filename || m.filename || '') || ({ image: '.jpg', video: '.mp4' }[m.type] ?? '.bin');
      const p = path.join(cfg.mediaDir, `${msgid}-${i}${ext}`.replace(/[^A-Za-z0-9._-]/g, '_'));
      fs.writeFileSync(p, buffer, { mode: 0o600 });
      out.push({ type: m.type, path: p, filename: filename || m.filename || null, size: buffer.length });
    } catch (e) {
      out.push({ type: m.type, path: null, error: 'download failed' });
      log('warn', 'media download failed', { msgid, type: m.type });
    }
  }
  return out;
}

// ---- liveness: authenticated + server frames (heartbeat acks every 30s) recently ----
// Failure mode seen in practice: socket OPEN, auth frame sent, auth reply never came; the SDK only starts
// its ping/ack dead-connection check AFTER auth, so it sat unauthenticated (isConnected=true) forever.
const hb = heartbeat('wecom');
const AUTH_TIMEOUT_MS = Number(env('WECOM_AUTH_TIMEOUT_MS', '30000'));
const FRAME_MAX_MS = Number(env('WECOM_FRAME_MAX_MS', '80000'));
const mgr = ws.wsManager;
let authed = false, lastFrameAt = 0, authTimer = null, connects = 0;
if (mgr && typeof mgr.handleFrame === 'function') {
  const orig = mgr.handleFrame.bind(mgr);
  mgr.handleFrame = (frame) => { lastFrameAt = Date.now(); return orig(frame); };
} else log('warn', 'SDK internals changed: frame liveness tracking unavailable');
ws.on('connected', () => {
  connects++; authed = false; clearTimeout(authTimer);
  authTimer = setTimeout(() => {
    if (authed) return;
    log('warn', `no auth response within ${AUTH_TIMEOUT_MS / 1000}s; terminating socket to force reconnect`);
    try { mgr.ws?.terminate(); } catch {}
  }, AUTH_TIMEOUT_MS);
  authTimer.unref?.();
});
ws.on('authenticated', () => { authed = true; clearTimeout(authTimer); lastFrameAt = Date.now(); hb.beat(`authenticated (connect #${connects})`); });
ws.on('disconnected', () => { authed = false; clearTimeout(authTimer); });
setInterval(() => {
  if (authed && ws.isConnected && Date.now() - lastFrameAt < FRAME_MAX_MS) hb.beat(`authenticated, last frame ${Math.round((Date.now() - lastFrameAt) / 1000)}s ago`);
}, 15_000);

ws.on('authenticated', () => log('info', 'authenticated (online)', { botId: cfg.botId.slice(0, 6) + '…', dmAllow: [...cfg.dmAllow], groupPolicy: cfg.groupPolicy, webhookHost: wh.host }));
ws.on('disconnected', (r) => log('warn', 'disconnected', { reason: String(r).slice(0, 120) }));
ws.on('reconnecting', (n) => log('warn', 'reconnecting', { attempt: n }));
ws.on('error', (e) => log('error', 'ws error', { msg: String(e?.message || e).slice(0, 160) }));

ws.on('message', async (frame) => {
  const body = frame.body || {};
  const reqId = frame.headers?.req_id;
  try {
    if (!body.msgid || seen.has(body.msgid)) return;
    seen.set(body.msgid, Date.now());
    for (const [k, t] of seen) if (Date.now() - t > 3600_000) seen.delete(k);
    if (!allowed(body)) { log('info', 'dropped (not allowlisted)', { chattype: body.chattype, from: body.from?.userid }); return; }
    const chatId = body.chattype === 'group' ? body.chatid : body.from?.userid;
    const p = { headers: frame.headers, streamId: generateReqId('stream'), chatId, at: Date.now(), finished: false, thinking: false };
    pending.set(reqId, p);
    if (cfg.thinking) ws.replyStream(frame, p.streamId, '<think></think>', false).then(() => { p.thinking = true; }).catch(() => {});
    setTimeout(() => expire(reqId), cfg.streamWindowMs).unref();

    const { content, media, quote } = parse(body);
    const attachments = media.length ? await saveMedia(body.msgid, media) : [];
    const ts = new Date((body.create_time ? body.create_time * (body.create_time < 1e12 ? 1000 : 1) : Date.now())).toISOString();
    appendChat('wecom', { dir: 'in', chat: chatId, chat_type: body.chattype, from: body.from?.userid, text: content, quote, attachments, msgid: body.msgid, req_id: reqId });
    const where = body.chattype === 'group' ? `WeCom group ${chatId}` : 'a WeCom DM';
    const payload = {
      platform: 'wecom',
      context: `New WeCom message from ${body.from?.userid} in ${where} (chat_id ${chatId}, req_id ${reqId}): ${content || '(no text)'}${attachments.length ? ` [${attachments.length} attachment(s)]` : ''}`,
      chat_type: body.chattype, chat_id: chatId, from_userid: body.from?.userid || null, from_name: null,
      msgid: body.msgid, req_id: reqId, msgtype: body.msgtype, content, quote, attachments, timestamp: ts, aibotid: body.aibotid || null,
    };
    log('info', 'queued', { msgid: body.msgid, chattype: body.chattype, chars: content.length, attachments: attachments.length });
    sender.send(payload);
  } catch (e) {
    log('error', 'handler error', { type: e?.name });
  }
});

function expire(reqId) {
  const p = pending.get(reqId);
  if (!p) return;
  if (!p.finished && p.thinking) {
    p.finished = true;
    ws.replyStream({ headers: p.headers }, p.streamId, BUSY_NOTICE, true).catch(() => {});
  }
  setTimeout(() => pending.delete(reqId), 3600_000).unref();
}

function chunks(text, maxBytes) {
  const out = [];
  let cur = '';
  for (const line of text.split(/(?<=\n)/)) {
    if (Buffer.byteLength(cur + line) > maxBytes && cur) { out.push(cur); cur = ''; }
    let l = line;
    while (Buffer.byteLength(l) > maxBytes) { let n = Math.floor(maxBytes / 3); out.push(l.slice(0, n)); l = l.slice(n); }
    cur += l;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

async function reply({ chat_id, req_id, text }) {
  if (!ws.isConnected || !authed) throw new Error('WeCom websocket not connected');
  const p = req_id && req_id !== '-' ? pending.get(req_id) : null;
  const chatId = chat_id || p?.chatId;
  if (!chatId) throw new Error('chat_id required');
  let via = 'send';
  let rest = chunks(text, 4000);
  if (p && !p.finished && Date.now() - p.at < cfg.streamWindowMs) {
    const first = chunks(text, 20000);
    try {
      await ws.replyStream({ headers: p.headers }, p.streamId, first[0], true);
      p.finished = true; via = 'stream';
      rest = first.slice(1).flatMap((c) => chunks(c, 4000));
    } catch (e) { log('warn', 'stream reply failed; falling back to sendMessage', { req_id, msg: String(e?.errmsg || e?.message || e).slice(0, 100) }); }
  }
  for (const c of rest) await ws.sendMessage(chatId, { msgtype: 'markdown', markdown: { content: c } });
  appendChat('wecom', { dir: 'out', chat: chatId, text, req_id: req_id || null, via });
  return { ok: true, via, parts: (via === 'stream' ? 1 : 0) + rest.length };
}

async function sendFile({ chat_id, req_id, file, kind }) {
  if (!ws.isConnected || !authed) throw new Error('WeCom websocket not connected');
  const p = req_id && req_id !== '-' ? pending.get(req_id) : null;
  const chatId = chat_id || p?.chatId;
  const buf = fs.readFileSync(file);
  const type = kind || (/\.(png|jpe?g|gif|webp)$/i.test(file) ? 'image' : 'file');
  const up = await ws.uploadMedia(buf, { type, filename: path.basename(file) });
  await ws.sendMediaMessage(chatId, type, up.media_id);
  appendChat('wecom', { dir: 'out', chat: chatId, text: `[sent ${type}: ${path.basename(file)}]`, req_id: req_id || null, via: 'media' });
  return { ok: true, via: 'media', parts: 1 };
}

// Local control socket for helpers.
ensureDir(path.dirname(cfg.sock));
try { fs.unlinkSync(cfg.sock); } catch {}
const server = net.createServer((c) => {
  let buf = '';
  c.on('data', async (d) => {
    buf += d;
    if (buf.length > 1_000_000) return c.destroy();
    const i = buf.indexOf('\n');
    if (i < 0) return;
    let res;
    try {
      const reqObj = JSON.parse(buf.slice(0, i));
      if (reqObj.op === 'reply') res = await reply(reqObj);
      else if (reqObj.op === 'file') res = await sendFile(reqObj);
      else if (reqObj.op === 'status') res = { ok: true, connected: ws.isConnected, authenticated: authed, lastFrameAgeS: lastFrameAt ? Math.round((Date.now() - lastFrameAt) / 1000) : null, pending: pending.size, queued: sender.pending() };
      else res = { ok: false, error: 'unknown op' };
    } catch (e) { res = { ok: false, error: String(e?.errmsg || e?.message || e).slice(0, 200) }; }
    c.end(JSON.stringify(res) + '\n');
  });
  c.on('error', () => {});
});
server.listen(cfg.sock, () => { fs.chmodSync(cfg.sock, 0o600); log('info', 'control socket ready'); });

ws.connect();

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => {
  log('info', `shutdown ${sig}`);
  sender.flushToDeadLetter('shutdown');
  try { ws.disconnect(); } catch {}
  try { server.close(); fs.unlinkSync(cfg.sock); } catch {}
  process.exit(0);
});
