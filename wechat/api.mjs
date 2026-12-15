// Minimal iLink bot API client mirroring @tencent-weixin/openclaw-weixin 2.4.3 (src/api/api.ts).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { STATE, readJson, writeJson600 } from '../lib/env.mjs';

export const CHANNEL_VERSION = '2.4.3';
const ILINK_APP_ID = 'bot';
const CLIENT_VERSION = String((2 << 16) | (4 << 8) | 3);
export const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com';
export const CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';
export const SESSION_EXPIRED_ERRCODE = -14;
// sendmessage ret=-2 "prepare failed": the user's context token expired (no recent message from them).
export const isContextExpired = (e) => e?.ret === -2;
// Account scope: one process = one account (env WECHAT_ACCOUNT, default "default" = state/wechat/).
import { accountDir, checkName } from './accounts.mjs';
export const ACCOUNT = checkName(process.env.WECHAT_ACCOUNT || 'default');
export const DIR = accountDir(ACCOUNT);
export const files = {
  account: path.join(DIR, 'account.json'),          // {accountId, token, baseUrl, userId}
  sync: path.join(DIR, 'sync.json'),                // {get_updates_buf}
  ctx: path.join(DIR, 'context-tokens.json'),       // {userId: context_token}
  tickets: path.join(DIR, 'typing-tickets.json'),   // {userId: {ticket, at}}
};

export function loadAccount() {
  const a = readJson(files.account);
  if (!a?.token) throw new Error(`no WeChat account "${ACCOUNT}" in ${files.account}${ACCOUNT === 'default' ? '' : ' (bind it with bin/wechat-qr-login ' + ACCOUNT + ')'}`);
  return { ...a, baseUrl: a.baseUrl || DEFAULT_BASE_URL };
}
const baseInfo = () => ({ channel_version: CHANNEL_VERSION, bot_agent: 'OpenClaw' });
const uin = () => Buffer.from(String(crypto.randomBytes(4).readUInt32BE(0)), 'utf-8').toString('base64');

export async function post(acct, endpoint, body, timeoutMs = 15000) {
  const url = new URL(endpoint, acct.baseUrl.endsWith('/') ? acct.baseUrl : acct.baseUrl + '/');
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST', redirect: 'error', signal: ctl.signal,
      headers: {
        'Content-Type': 'application/json', AuthorizationType: 'ilink_bot_token', 'X-WECHAT-UIN': uin(),
        'iLink-App-Id': ILINK_APP_ID, 'iLink-App-ClientVersion': CLIENT_VERSION,
        Authorization: `Bearer ${acct.token}`,
      },
      body: JSON.stringify({ ...body, base_info: baseInfo() }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${endpoint} HTTP ${res.status}`);
    return text ? JSON.parse(text) : {};
  } finally { clearTimeout(t); }
}

export async function getUpdates(acct, buf, timeoutMs) {
  try { return await post(acct, 'ilink/bot/getupdates', { get_updates_buf: buf ?? '' }, timeoutMs); }
  catch (e) { if (e?.name === 'AbortError') return { ret: 0, msgs: [], get_updates_buf: buf, aborted: true }; throw e; }
}

export function getContextToken(user) { return readJson(files.ctx, {})[user]; }
export function setContextToken(user, tok) { const m = readJson(files.ctx, {}); m[user] = tok; writeJson600(files.ctx, m); }

export async function typingTicket(acct, user, ctxTok) {
  const m = readJson(files.tickets, {});
  const hit = m[user];
  if (hit?.ticket && Date.now() - hit.at < 12 * 3600_000) return hit.ticket;
  try {
    const r = await post(acct, 'ilink/bot/getconfig', { ilink_user_id: user, context_token: ctxTok }, 10000);
    if (r.typing_ticket) { m[user] = { ticket: r.typing_ticket, at: Date.now() }; writeJson600(files.tickets, m); }
    return r.typing_ticket || '';
  } catch { return hit?.ticket || ''; }
}

export async function sendTyping(acct, user, status, ctxTok) {
  const ticket = await typingTicket(acct, user, ctxTok);
  if (!ticket) return false;
  await post(acct, 'ilink/bot/sendtyping', { ilink_user_id: user, typing_ticket: ticket, status }, 10000).catch(() => {});
  return true;
}

// iLink answers HTTP 200 with {ret|errcode != 0} on logical failures; surface them.
function checkRet(endpoint, r) {
  const bad = (r?.ret !== undefined && r.ret !== 0) || (r?.errcode !== undefined && r.errcode !== 0);
  if (bad) { const e = new Error(`${endpoint} ret=${r.ret ?? ''} errcode=${r.errcode ?? ''} ${String(r.errmsg || '').slice(0, 80)}`.trim()); e.ret = r.ret; e.errcode = r.errcode; throw e; }
  return r;
}
const newClientId = () => `openclaw-weixin:${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
export { newClientId };
async function sendItem(acct, to, item, ctxTok, clientId = newClientId()) {
  const r = await post(acct, 'ilink/bot/sendmessage', {
    msg: { from_user_id: '', to_user_id: to, client_id: clientId, message_type: 2, message_state: 2,
      item_list: [item], context_token: ctxTok || undefined },
  });
  checkRet('sendmessage', r);
  return clientId;
}
export async function sendText(acct, to, text, ctxTok, { clientId } = {}) {
  return sendItem(acct, to, { type: 1, text_item: { text } }, ctxTok, clientId || undefined);
}

// ---- outbound media: mirrors openclaw-weixin 2.4.3 src/cdn/upload.ts + cdn-upload.ts + messaging/send.ts ----
export const UPLOAD_MEDIA_TYPE = { IMAGE: 1, VIDEO: 2, FILE: 3 };
export const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;   // larger images are refused (send as a file / zip instead)
export const MAX_FILE_BYTES = 100 * 1024 * 1024;   // openclaw-weixin's own media cap (WEIXIN_MEDIA_MAX_BYTES)
const aesEcbPaddedSize = (n) => Math.ceil((n + 1) / 16) * 16;
export function mediaKind(file) { return IMAGE_EXTS.has(path.extname(file).toLowerCase()) ? 'image' : 'file'; }

async function uploadToCdn(acct, to, plaintext, mediaType) {
  const rawsize = plaintext.length;
  const rawfilemd5 = crypto.createHash('md5').update(plaintext).digest('hex');
  const filesize = aesEcbPaddedSize(rawsize);
  const filekey = crypto.randomBytes(16).toString('hex');
  const aeskey = crypto.randomBytes(16);
  const resp = checkRet('getuploadurl', await post(acct, 'ilink/bot/getuploadurl', {
    filekey, media_type: mediaType, to_user_id: to, rawsize, rawfilemd5, filesize, no_need_thumb: true, aeskey: aeskey.toString('hex'),
  }));
  const full = resp.upload_full_url?.trim();
  if (!full && !resp.upload_param) throw new Error('getuploadurl returned no upload URL');
  const cdnUrl = full || `${CDN_BASE_URL}/upload?encrypted_query_param=${encodeURIComponent(resp.upload_param)}&filekey=${encodeURIComponent(filekey)}`;
  const c = crypto.createCipheriv('aes-128-ecb', aeskey, null);
  const ciphertext = Buffer.concat([c.update(plaintext), c.final()]);
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(cdnUrl, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: ciphertext, signal: AbortSignal.timeout(120_000) });
      if (res.status >= 400 && res.status < 500) {
        const msg = res.headers.get('x-error-message') ?? (await res.text()).slice(0, 120);
        const e = new Error(`CDN upload client error ${res.status}: ${msg}`); e.fatal = true; throw e;
      }
      if (res.status !== 200) throw new Error(`CDN upload server error: ${res.headers.get('x-error-message') ?? `status ${res.status}`}`);
      const downloadParam = res.headers.get('x-encrypted-param');
      if (!downloadParam) throw new Error('CDN upload response missing x-encrypted-param header');
      // aes_key = base64 of the HEX string (exactly as openclaw-weixin sends it)
      return { downloadParam, aesKeyB64: Buffer.from(aeskey.toString('hex')).toString('base64'), rawsize, filesize };
    } catch (e) { lastErr = e; if (e.fatal) throw e; }
  }
  throw lastErr;
}

/** Upload a local file and send it as a native image bubble (images) or a file message (everything else). */
export async function sendMediaFile(acct, to, file, ctxTok, { name, clientId } = {}) {
  const st = fs.statSync(file);
  if (!st.isFile()) throw new Error(`not a file: ${file}`);
  if (st.size === 0) throw new Error(`empty file: ${path.basename(file)}`);
  let kind = mediaKind(name || file);
  if (kind === 'image' && st.size > MAX_IMAGE_BYTES) kind = 'file'; // too big for an image bubble: send as a file
  if (st.size > MAX_FILE_BYTES) throw new Error(`${path.basename(file)} is ${(st.size / 1048576).toFixed(1)} MB; limit is ${MAX_FILE_BYTES / 1048576} MB (zip/split it or share a link)`);
  const buf = fs.readFileSync(file);
  if (kind === 'image') {
    const up = await uploadToCdn(acct, to, buf, UPLOAD_MEDIA_TYPE.IMAGE);
    const id = await sendItem(acct, to, { type: 2, image_item: { media: { encrypt_query_param: up.downloadParam, aes_key: up.aesKeyB64, encrypt_type: 1 }, mid_size: up.filesize } }, ctxTok, clientId || undefined);
    return { kind, id, bytes: st.size };
  }
  const up = await uploadToCdn(acct, to, buf, UPLOAD_MEDIA_TYPE.FILE);
  const fileName = name || path.basename(file);
  const id = await sendItem(acct, to, { type: 4, file_item: { media: { encrypt_query_param: up.downloadParam, aes_key: up.aesKeyB64, encrypt_type: 1 }, file_name: fileName, len: String(up.rawsize) } }, ctxTok, clientId || undefined);
  return { kind, id, bytes: st.size, fileName };
}

function parseAesKey(b64) {
  const d = Buffer.from(b64, 'base64');
  if (d.length === 16) return d;
  if (d.length === 32 && /^[0-9a-fA-F]{32}$/.test(d.toString('ascii'))) return Buffer.from(d.toString('ascii'), 'hex');
  throw new Error('bad aes key');
}
export async function downloadMedia(media, aesKeyB64) {
  const url = media.full_url || `${CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param || '')}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`cdn ${res.status}`);
  const enc = Buffer.from(await res.arrayBuffer());
  if (!aesKeyB64) return enc;
  const dec = crypto.createDecipheriv('aes-128-ecb', parseAesKey(aesKeyB64), null);
  return Buffer.concat([dec.update(enc), dec.final()]);
}
export { fs };
