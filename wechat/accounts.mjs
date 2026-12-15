// WeChat bot accounts (iLink protocol). `default` keeps its layout in
// state/wechat/; every additional named account lives in state/wechat/accounts/<name>/ with the same
// files (account.json, sync.json, context-tokens.json, typing-tickets.json, pending/).
// Each account runs as its own forwarder process: bridge `wechat` (default) or `wechat-<name>`.
import fs from 'node:fs';
import path from 'node:path';
import { STATE, readJson, writeJson600 } from '../lib/env.mjs';

export const WECHAT_DIR = path.join(STATE, 'wechat');
export const ACCOUNTS_DIR = path.join(WECHAT_DIR, 'accounts');
export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export function checkName(name) {
  if (name === 'default') return name;
  if (!NAME_RE.test(name || '')) throw new Error(`bad account name "${name}" (use a-z 0-9 _ -, max 32, e.g. alice)`);
  return name;
}
export const accountDir = (name = 'default') => (checkName(name) === 'default' ? WECHAT_DIR : path.join(ACCOUNTS_DIR, name));
export const accountFile = (name) => path.join(accountDir(name), 'account.json');
export const bridgeName = (name) => (name === 'default' ? 'wechat' : `wechat-${name}`);
export const nameFromBridge = (b) => (b === 'wechat' ? 'default' : b.startsWith('wechat-') ? b.slice(7) : null);

export function listAccounts() {
  const out = [];
  if (fs.existsSync(accountFile('default'))) out.push('default');
  try { for (const n of fs.readdirSync(ACCOUNTS_DIR).sort()) if (NAME_RE.test(n) && fs.existsSync(path.join(ACCOUNTS_DIR, n, 'account.json'))) out.push(n); } catch {}
  return out;
}
export function accountInfo(name) {
  const a = readJson(accountFile(name), {}) || {};
  return { name, bridge: bridgeName(name), botId: a.accountId || null, userId: a.userId || null, allowFrom: a.allowFrom || [], label: a.label || name, boundAt: a.boundAt || null };
}
/** Add/remove a user on an account's allowFrom list (the bound user is always allowed). */
export function setAllowed(name, user, on) {
  const f = accountFile(name);
  const a = readJson(f);
  if (!a?.token) throw new Error(`no account "${name}"`);
  const s = new Set(a.allowFrom || []);
  if (on) s.add(user); else s.delete(user);
  a.allowFrom = [...s];
  writeJson600(f, a);
  return a.allowFrom;
}
/**
 * Which account should send to `to`? Override wins. Otherwise: the account whose bound user is `to`,
 * then an account that allows `to` and holds a context token for it (newest token file first),
 * then any account holding a context token for it, then `default`.
 */
export function resolveForUser(to, override) {
  if (override) { checkName(override); if (!fs.existsSync(accountFile(override))) throw new Error(`no WeChat account "${override}"`); return override; }
  const scored = [];
  for (const n of listAccounts()) {
    const info = accountInfo(n);
    const ctxFile = path.join(accountDir(n), 'context-tokens.json');
    const hasCtx = Boolean((readJson(ctxFile, {}) || {})[to]);
    let mtime = 0; try { mtime = fs.statSync(ctxFile).mtimeMs; } catch {}
    const score = (info.userId === to ? 4 : 0) + (info.allowFrom.includes(to) ? 2 : 0) + (hasCtx ? 1 : 0);
    if (score) scored.push({ n, score, mtime });
  }
  scored.sort((a, b) => b.score - a.score || b.mtime - a.mtime);
  return scored[0]?.n || 'default';
}
