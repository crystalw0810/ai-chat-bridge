#!/usr/bin/env node
/**
 * Bind a NEW named WeChat bot account by QR code (follows the login flow of the open
 * openclaw-weixin 2.4.3 plugin, src/auth/login-qr.ts). Run via bin/wechat-qr-login; never polls
 * getupdates, so it can't race any running forwarder.
 *   node wechat/login.mjs <name> [--timeout S] [--max-qr N]
 * State (600): state/wechat/login/<name>.json  {status, qrcodeUrl, qrVersion, ...}  (polled by bin/wechat-qr-login)
 * PIN in:      state/wechat/login/<name>.pin   (digits shown on the phone when status=need_verifycode)
 * On "confirmed": writes state/wechat/accounts/<name>/account.json and exits 0; the supervisor picks up
 * bridge wechat-<name> on its next restart. Exit 3 = already bound, 4 = expired/gave up, 5 = cancelled, 1 = error.
 * Never logs the bot token or the QR link.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { STATE, readJson, writeJson600, ensureDir } from '../lib/env.mjs';
import { checkName, listAccounts, accountDir, accountFile } from './accounts.mjs';

const FIXED_BASE_URL = process.env.WECHAT_ILINK_LOGIN_BASE || 'https://ilinkai.weixin.qq.com';
const BOT_TYPE = '3';
const LONG_POLL_MS = 35_000;
const CLIENT_VERSION = String((2 << 16) | (4 << 8) | 3);
const argv = process.argv.slice(2);
const name = argv[0];
const opt = (k, d) => { const i = argv.indexOf(k); return i > 0 ? Number(argv[i + 1]) : d; };
const TIMEOUT_S = Math.min(Math.max(opt('--timeout', 480), 30), 1800);
const MAX_QR = Math.min(Math.max(opt('--max-qr', 3), 1), 10);
try { if (checkName(name) === 'default') throw new Error('refusing to re-bind the default account from here'); }
catch (e) { console.error(`[login] ${e.message}`); process.exit(2); }

const LDIR = ensureDir(path.join(STATE, 'wechat', 'login'));
const stFile = path.join(LDIR, `${name}.json`);
const pinFile = path.join(LDIR, `${name}.pin`);
try { fs.unlinkSync(pinFile); } catch {}
const log = (m) => console.log(`${new Date().toISOString()} [login:${name}] ${m}`);
const startedAt = new Date().toISOString();
const deadline = Date.now() + TIMEOUT_S * 1000;
let state = { name, status: 'starting', startedAt, deadline: new Date(deadline).toISOString(), qrVersion: 0, maxQr: MAX_QR, pid: process.pid };
const save = (patch) => { state = { ...state, ...patch, updatedAt: new Date().toISOString() }; writeJson600(stFile, state); };
const finish = (code, patch) => { save({ ...patch, done: true, qrcodeUrl: null }); try { fs.unlinkSync(pinFile); } catch {} process.exit(code); };
let stopping = false;
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { stopping = true; log('cancelled'); finish(5, { status: 'cancelled', message: 'login cancelled' }); });

const commonHeaders = () => ({ 'iLink-App-Id': 'bot', 'iLink-App-ClientVersion': CLIENT_VERSION });
const uin = () => Buffer.from(String(crypto.randomBytes(4).readUInt32BE(0)), 'utf-8').toString('base64');
function localTokens() {
  // newest bind first (openclaw sends up to 10 existing tokens so the server can spot "already bound")
  const rows = listAccounts().map((n) => ({ n, a: readJson(accountFile(n), {}) || {} }))
    .filter((r) => r.a.token).sort((x, y) => String(y.a.boundAt || '').localeCompare(String(x.a.boundAt || '')));
  return rows.slice(0, 10).map((r) => r.a.token.trim());
}
async function fetchQr() {
  const res = await fetch(new URL(`ilink/bot/get_bot_qrcode?bot_type=${BOT_TYPE}`, FIXED_BASE_URL + '/'), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json', AuthorizationType: 'ilink_bot_token', 'X-WECHAT-UIN': uin(), ...commonHeaders() },
    body: JSON.stringify({ local_token_list: localTokens() }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`get_bot_qrcode HTTP ${res.status}`);
  const j = JSON.parse(text);
  if (!j.qrcode || !j.qrcode_img_content) throw new Error(`get_bot_qrcode: no qrcode in response (ret ${j.ret ?? '?'})`);
  return j;
}
async function pollStatus(base, qrcode, verify) {
  let ep = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
  if (verify) ep += `&verify_code=${encodeURIComponent(verify)}`;
  try {
    const res = await fetch(new URL(ep, base + '/'), { method: 'GET', headers: commonHeaders(), signal: AbortSignal.timeout(LONG_POLL_MS) });
    const text = await res.text();
    if (!res.ok) throw new Error(`get_qrcode_status HTTP ${res.status}`);
    return JSON.parse(text);
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return { status: 'wait' };
    log(`status poll network error (treated as wait): ${String(e.message || e).slice(0, 120)}`);
    await new Promise((r) => setTimeout(r, 2000));
    return { status: 'wait' };
  }
}
async function newQr(version) {
  const q = await fetchQr();
  save({ status: 'wait', qrVersion: version, qrcodeUrl: q.qrcode_img_content, qrIssuedAt: new Date().toISOString(), message: version > 1 ? 'QR refreshed (previous one expired)' : 'scan with WeChat' });
  log(`QR v${version} issued`);
  return q.qrcode;
}
async function waitPin() {
  while (!stopping && Date.now() < deadline) {
    try { const c = fs.readFileSync(pinFile, 'utf8').trim(); fs.unlinkSync(pinFile); if (c) return c; } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  return null;
}

let base = FIXED_BASE_URL, version = 1, verify, scanned = false;
let qrcode;
try { qrcode = await newQr(version); } catch (e) { log(`error: ${e.message}`); finish(1, { status: 'error', message: e.message }); }
while (!stopping && Date.now() < deadline) {
  const r = await pollStatus(base, qrcode, verify);
  switch (r.status) {
    case 'wait': break;
    case 'scaned':
      if (verify) { log('verify code accepted'); verify = undefined; }
      if (!scanned) { scanned = true; log('scanned; waiting for confirmation on the phone'); }
      save({ status: 'scaned', message: 'scanned; waiting for the user to confirm on the phone', verifyError: null });
      break;
    case 'need_verifycode': {
      const wrong = Boolean(verify);
      log(wrong ? 'verify code rejected; waiting for a new PIN' : 'PIN challenge; waiting for PIN');
      save({ status: 'need_verifycode', verifyError: wrong ? 'the PIN did not match; send the new digits' : null, message: 'enter the digits shown on the phone: wechat-qr-login pin <name> <digits>' });
      verify = await waitPin();
      if (!verify) break;
      save({ status: 'verifying', message: 'PIN submitted' });
      continue;
    }
    case 'expired':
    case 'verify_code_blocked': {
      log(`${r.status} on QR v${version}`);
      verify = undefined; scanned = false;
      if (++version > MAX_QR) finish(4, { status: r.status === 'expired' ? 'expired' : 'verify_code_blocked', message: `QR ${r.status} ${MAX_QR} time(s); start again` });
      qrcode = await newQr(version).catch((e) => finish(1, { status: 'error', message: e.message }));
      break;
    }
    case 'binded_redirect':
      log('already bound (this WeChat user is already connected to one of our bots)');
      finish(3, { status: 'already_bound', message: 'this WeChat user is already bound to an existing bot on this bridge' });
      break;
    case 'scaned_but_redirect':
      if (r.redirect_host) { base = `https://${r.redirect_host}`; log(`IDC redirect to ${r.redirect_host}`); }
      break;
    case 'confirmed': {
      if (!r.ilink_bot_id || !r.bot_token) finish(1, { status: 'error', message: 'confirmed but no bot id/token returned' });
      const dir = ensureDir(accountDir(name));
      const prev = readJson(accountFile(name), {}) || {};
      if (prev.token) for (const f of ['sync.json', 'context-tokens.json', 'typing-tickets.json']) { try { fs.renameSync(path.join(dir, f), path.join(dir, `${f}.prev-bind`)); } catch {} }
      writeJson600(accountFile(name), { accountId: r.ilink_bot_id, token: r.bot_token, baseUrl: r.baseurl || FIXED_BASE_URL, userId: r.ilink_user_id || null, label: prev.label || name, allowFrom: prev.allowFrom || [], boundAt: new Date().toISOString() });
      log(`CONFIRMED bot ${r.ilink_bot_id} user ${String(r.ilink_user_id || '?').slice(0, 8)}…`);
      finish(0, { status: 'confirmed', botId: r.ilink_bot_id, userId: r.ilink_user_id || null, message: 'bound; bridge starting' });
      break;
    }
    default:
      log(`unknown status ${String(r.status).slice(0, 40)}`);
  }
  await new Promise((res) => setTimeout(res, 1000));
}
if (!stopping) finish(4, { status: 'timeout', message: `no confirmation within ${TIMEOUT_S}s; start again` });
