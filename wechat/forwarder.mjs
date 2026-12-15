#!/usr/bin/env node
/**
 * WeChat (iLink bot protocol, as used by openclaw-weixin) -> assistant webhook forwarder.
 * Long-polls ilink/bot/getupdates exactly like openclaw-weixin 2.4.3 monitor.ts:
 * 35s default (server may override via longpolling_timeout_ms), persisted get_updates_buf,
 * errcode -14 => pause 1h, 3 consecutive failures => 30s backoff else 2s retry.
 * Never run two pollers for the same WeChat bot account (they race).
 */
import fs from 'node:fs';
import path from 'node:path';
import { env, csv, bool, STATE, ensureDir, readJson, writeJson600 } from '../lib/env.mjs';
import { webhookConfig, createSender, makeLogger } from '../lib/webhook.mjs';
import { appendChat } from '../lib/chatlog.mjs';
import * as api from './api.mjs';
import * as pending from './pending.mjs';
import { heartbeat } from '../lib/heartbeat.mjs';
import { bridgeName } from './accounts.mjs';

const ACCOUNT = api.ACCOUNT;               // "default" or a named account (env WECHAT_ACCOUNT)
const BRIDGE = bridgeName(ACCOUNT);          // wechat | wechat-<name>
const log = makeLogger(BRIDGE);
const fail = (m) => { console.error(`[${BRIDGE}] config error: ${m}`); process.exit(78); };
let acct;
try { acct = api.loadAccount(); } catch (e) { fail(e.message); }
// Allowlist = the bound user (whoever scanned the QR) + account.json allowFrom + env
// WECHAT_ALLOW_FROM (default account) / WECHAT_ALLOW_FROM_<NAME> (named) + WECHAT_ALLOW_FROM_ALL (every account).
const allowEnv = ACCOUNT === 'default' ? 'WECHAT_ALLOW_FROM' : `WECHAT_ALLOW_FROM_${ACCOUNT.toUpperCase().replace(/-/g, '_')}`;
const allow = new Set([acct.userId, ...(acct.allowFrom || []), ...csv(allowEnv), ...csv('WECHAT_ALLOW_FROM_ALL')].filter(Boolean));
if (!allow.size) fail(`${allowEnv} empty and account has no userId (fail-closed)`);
const typing = bool('WECHAT_TYPING', true);
const QUOTE_LABEL = env('BRIDGE_QUOTE_LABEL', 'quoted');
const wh = webhookConfig();
if (wh.errors.length) fail(wh.errors.join('; '));
const sender = createSender(wh, { platform: ACCOUNT === 'default' ? 'wechat' : BRIDGE, log });
const mediaDir = ACCOUNT === 'default' ? path.join(STATE, 'media', 'wechat') : path.join(STATE, 'media', 'wechat', ACCOUNT);
// Liveness: beat after every getupdates the server actually answered (not client-side aborts).
const hb = heartbeat(BRIDGE);
let polls = 0, aborts = 0, exceptions = 0;

let stopping = false;
const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (stopping) clearTimeout(t), r(); });

function bodyOf(items = []) {
  for (const it of items) {
    if (it.type === 1 && it.text_item?.text != null) {
      const text = String(it.text_item.text);
      const ref = it.ref_msg;
      if (!ref || (ref.message_item && [2, 3, 4, 5].includes(ref.message_item.type))) return text;
      const parts = [ref.title, ref.message_item ? bodyOf([ref.message_item]) : ''].filter(Boolean);
      return parts.length ? `[${QUOTE_LABEL}: ${parts.join(' | ')}]\n${text}` : text;
    }
    if (it.type === 3 && it.voice_item?.text) return it.voice_item.text;
  }
  return '';
}

// Inbound media -> state/media/wechat/<msgKey>/<original file name> (files keep their name and
// extension; images/videos/voice get a sniffed extension). Files stay on the machine running the bridge.
const sniffImageExt = (b) => (b[0] === 0x89 && b[1] === 0x50 ? '.png' : b[0] === 0x47 && b[1] === 0x49 ? '.gif'
  : b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP' ? '.webp' : '.jpg');
function safeName(n, fallback) {
  let s = String(n || '').replace(/[\\/\x00-\x1f\x7f]/g, '_').replace(/^\.+/, '').trim();
  if (Buffer.byteLength(s) > 180) { const ext = path.extname(s).slice(0, 16); s = s.slice(0, 60) + ext; }
  return s || fallback;
}
async function saveMedia(msgKey, items = []) {
  const out = [];
  const dir = path.join(mediaDir, String(msgKey).replace(/[^A-Za-z0-9._-]/g, '_'));
  for (const [i, it] of items.entries()) {
    try {
      let buf, name, type, filename = null;
      if (it.type === 2 && it.image_item?.media) {
        const img = it.image_item;
        const key = img.aeskey ? Buffer.from(img.aeskey, 'hex').toString('base64') : img.media.aes_key;
        buf = await api.downloadMedia(img.media, key); type = 'image'; name = `image-${i + 1}${sniffImageExt(buf)}`;
      } else if (it.type === 4 && it.file_item?.media?.aes_key) {
        buf = await api.downloadMedia(it.file_item.media, it.file_item.media.aes_key); type = 'file';
        filename = it.file_item.file_name || null; name = safeName(filename, `file-${i + 1}.bin`);
      } else if (it.type === 5 && it.video_item?.media?.aes_key) {
        buf = await api.downloadMedia(it.video_item.media, it.video_item.media.aes_key); type = 'video'; name = `video-${i + 1}.mp4`;
      } else if (it.type === 3 && it.voice_item?.media?.aes_key) {
        buf = await api.downloadMedia(it.voice_item.media, it.voice_item.media.aes_key); type = 'voice'; name = `voice-${i + 1}.silk`;
      } else continue;
      ensureDir(dir);
      let p = path.join(dir, name);
      if (fs.existsSync(p)) p = path.join(dir, `${i + 1}-${name}`);
      fs.writeFileSync(p, buf, { mode: 0o600 });
      out.push({ type, path: p, filename: filename || path.basename(p), ext: path.extname(p).toLowerCase(), size: buf.length });
    } catch { out.push({ type: String(it.type), path: null, error: 'download failed' }); log('warn', 'media download failed', { msgKey }); }
  }
  return out;
}
const describeMedia = (media) => media.map((m) => (m.path ? `${m.type} "${m.filename}" (${m.size} bytes) at ${m.path}` : `${m.type} (download failed)`)).join('; ');

async function handle(m) {
  const from = m.from_user_id || '';
  if (m.message_type !== 1) return; // only USER messages
  if (!allow.has(from)) { log('info', 'dropped (not allowlisted)', { from: from.slice(0, 8) + '…' }); return; }
  if (m.context_token) api.setContextToken(from, m.context_token);
  if (typing) api.sendTyping(acct, from, 1, m.context_token).catch(() => {});
  const msgId = String(m.message_id ?? m.client_id ?? m.seq ?? Date.now());
  const content = bodyOf(m.item_list);
  const media = await saveMedia(msgId, m.item_list);
  const ts = new Date(m.create_time_ms || Date.now()).toISOString();
  appendChat('wechat', { dir: 'in', chat: from, from, account: ACCOUNT, text: content, attachments: media, msg_id: msgId });
  // Deliver replies that were queued while this user's context was expired, BEFORE forwarding.
  let pend = null;
  prunePending();
  if (pending.count(from)) {
    pend = await pending.flush(acct, from, m.context_token || api.getContextToken(from), {
      log, onSent: (meta, it) => appendChat('wechat', { dir: 'out', chat: from, account: ACCOUNT, text: it.type === 'text' ? it.text : `[sent file: ${it.name}]`, pending_id: meta.id }),
    }).catch((e) => ({ delivered: [], remaining: pending.count(from), error: String(e?.message || e).slice(0, 160) }));
  }
  let pendNote = '';
  if (pend?.sentNow?.length) pendNote += ` [Before forwarding this message the bridge DELIVERED ${pend.sentNow.length} item(s) of earlier queued replies that had failed because the WeChat context had expired: ${pend.sentNow.map((d) => `(${d.id}) ${d.item}`).join(' | ')}. They are already sent; do NOT redo or resend them.]`;
  if (pend?.remaining) pendNote += ` [${pend.remaining} queued earlier reply(ies) are STILL pending (flush error: ${pend.error || 'unknown'}); the bridge retries on the next message.]`;
  sender.send({
    platform: 'wechat',
    context: `New WeChat message from ${from} (${ACCOUNT === 'default' ? `account ${acct.accountId}` : `WeChat account "${ACCOUNT}" (bot ${acct.accountId}); wechat-reply auto-routes to it`}, msg ${msgId}): ${content || '(no text)'}${media.length ? ` [${media.length} attachment(s): ${describeMedia(media)}]` : ''}${pendNote}`,
    account_id: acct.accountId, wechat_account: ACCOUNT, bot_id: acct.accountId, account_label: acct.label || ACCOUNT, bound_user: acct.userId || null,
    from_user: from, msg_id: msgId, content, media, timestamp: ts,
    session_id: m.session_id || null, has_context_token: Boolean(m.context_token),
    ...(pend ? { pending_delivered: pend.delivered, pending_sent_items: pend.sentNow || [], pending_remaining: pend.remaining, pending_error: pend.error } : {}),
  });
  log('info', 'queued', { msgId, chars: content.length, media: media.length });
}

// Expire queued replies older than 7 days (hourly).
function prunePending() { try { const gone = pending.prune(); if (gone.length) log('warn', 'pending expired (7 days) and dropped', { ids: gone.map((g) => g.id) }); } catch {} }
setInterval(prunePending, 3600_000).unref?.();

async function main() {
  prunePending();
  log('info', 'pending queue', { entries: pending.count() });
  try { await api.post(acct, 'ilink/bot/msg/notifystart', {}, 10000); } catch (e) { log('warn', 'notifystart failed', { msg: String(e.message).slice(0, 80) }); }
  let buf = readJson(api.files.sync, {})?.get_updates_buf ?? '';
  log('info', `online; polling as account ${acct.accountId}${ACCOUNT === 'default' ? '' : ` (${ACCOUNT})`}`, { resumeBufBytes: buf.length, allow: [...allow].map((u) => u.slice(0, 8) + '…'), webhookHost: wh.host });
  let timeout = 35_000, failures = 0;
  while (!stopping) {
    try {
      const r = await api.getUpdates(acct, buf, timeout);
      if (r.longpolling_timeout_ms > 0) timeout = r.longpolling_timeout_ms;
      const isErr = (r.ret !== undefined && r.ret !== 0) || (r.errcode !== undefined && r.errcode !== 0);
      if (isErr) {
        if (r.errcode === api.SESSION_EXPIRED_ERRCODE || r.ret === api.SESSION_EXPIRED_ERRCODE) {
          log('error', 'session expired (errcode -14); pausing 60 min. A new QR login may be required.');
          failures = 0; await sleep(3600_000); continue;
        }
        failures++;
        log('warn', 'getupdates error', { ret: r.ret, errcode: r.errcode, errmsg: String(r.errmsg || '').slice(0, 80), failures });
        if (failures >= 3) { failures = 0; await sleep(30_000); } else await sleep(2000);
        continue;
      }
      failures = 0;
      polls++;
      if (r.aborted) { aborts++; if (aborts === 1 || aborts % 20 === 0) log('info', 'getupdates client timeout (no server reply)', { aborts, polls }); }
      else hb.beat(`getupdates ok (polls ${polls}, aborts ${aborts}, exceptions ${exceptions})`);
      if (r.get_updates_buf) { buf = r.get_updates_buf; writeJson600(api.files.sync, { get_updates_buf: buf }); }
      for (const m of r.msgs || []) { try { await handle(m); } catch (e) { log('error', 'handle failed', { type: e?.name }); } }
    } catch (e) {
      if (stopping) break;
      failures++; exceptions++;
      log('warn', 'getupdates exception', { msg: String(e?.message || e).slice(0, 100), cause: e?.cause?.code || e?.cause?.name, failures });
      if (failures >= 3) { failures = 0; await sleep(30_000); } else await sleep(2000);
    }
  }
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => {
  stopping = true;
  log('info', `shutdown ${sig}`);
  sender.flushToDeadLetter('shutdown');
  try { await api.post(acct, 'ilink/bot/msg/notifystop', {}, 5000); } catch {}
  process.exit(0);
});
main();
