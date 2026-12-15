// Durable outbox for WeChat replies that failed because the user's context token expired
// (sendmessage ret=-2). Layout on the volume:
//   state/wechat/pending/<user>/<id>/meta.json   {id, to, created, items[], attempts, lastError}
//   state/wechat/pending/<user>/<id>/<n>-<name>  copies of files to send
// items: {type:'text', text, clientId, sent} | {type:'file', file, name, clientId, sent}
// Each item keeps a fixed client_id, so a resend after a crash reuses it; an item is marked sent
// (meta.json rewritten atomically) right after its send succeeds; the entry is deleted when all are sent.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as api from './api.mjs';

export const PENDING_DIR = path.join(api.DIR, 'pending');
export const MAX_AGE_MS = 7 * 86400_000;
export const PREFIX = (process.env.BRIDGE_PENDING_PREFIX || '(Earlier reply that could not be delivered at the time)');
const userDir = (to) => path.join(PENDING_DIR, String(to).replace(/[^A-Za-z0-9._@-]/g, '_'));
function writeMeta(dir, meta) {
  const tmp = path.join(dir, `.meta.tmp-${process.pid}`);
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, path.join(dir, 'meta.json'));
}
const readMeta = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch { return null; } };

/** Queue an outbound message. items: [{type:'text', text} | {type:'file', path}] in send order. */
export function queue(to, items, { reason = 'context expired' } = {}) {
  const id = `${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}-${crypto.randomBytes(3).toString('hex')}`;
  const ud = userDir(to);
  fs.mkdirSync(ud, { recursive: true, mode: 0o700 });
  const tmp = path.join(ud, `.tmp-${id}`);
  fs.mkdirSync(tmp, { mode: 0o700 });
  const out = items.map((it, n) => {
    if (it.type === 'text') return { type: 'text', text: it.text, clientId: api.newClientId(), sent: false };
    const name = path.basename(it.path);
    const file = `${n}-${name}`;
    fs.copyFileSync(it.path, path.join(tmp, file)); fs.chmodSync(path.join(tmp, file), 0o600);
    return { type: 'file', file, name, clientId: api.newClientId(), sent: false };
  });
  writeMeta(tmp, { id, to, created: new Date().toISOString(), reason, items: out, attempts: 0, lastError: null });
  fs.renameSync(tmp, path.join(ud, id)); // atomic: a half-written entry is never visible to the flusher
  return id;
}

export function summary(meta) {
  const t = meta.items.filter((i) => i.type === 'text').map((i) => i.text).join(' ').replace(/\s+/g, ' ');
  const f = meta.items.filter((i) => i.type === 'file').map((i) => i.name);
  return `${t.slice(0, 80)}${t.length > 80 ? '…' : ''}${f.length ? ` [files: ${f.join(', ')}]` : ''}`;
}

/** All entries (optionally one user), oldest first. */
export function list(to) {
  const users = to ? [userDir(to)] : (fs.existsSync(PENDING_DIR) ? fs.readdirSync(PENDING_DIR).map((u) => path.join(PENDING_DIR, u)) : []);
  const out = [];
  for (const ud of users) {
    let ids = []; try { ids = fs.readdirSync(ud).filter((n) => !n.startsWith('.')).sort(); } catch {}
    for (const id of ids) { const m = readMeta(path.join(ud, id)); if (m) out.push({ ...m, dir: path.join(ud, id) }); }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}
export const count = (to) => list(to).length;
export function remove(id) {
  for (const e of list()) if (e.id === id) { fs.rmSync(e.dir, { recursive: true, force: true }); return true; }
  return false;
}
/** Delete entries older than 7 days (and stray temp dirs). Returns removed entries. */
export function prune(now = Date.now()) {
  const gone = [];
  for (const e of list()) if (now - Date.parse(e.created) > MAX_AGE_MS) { fs.rmSync(e.dir, { recursive: true, force: true }); gone.push(e); }
  try { for (const u of fs.readdirSync(PENDING_DIR)) for (const n of fs.readdirSync(path.join(PENDING_DIR, u))) {
    const p = path.join(PENDING_DIR, u, n); if (n.startsWith('.tmp-') && now - fs.statSync(p).mtimeMs > 3600_000) fs.rmSync(p, { recursive: true, force: true });
  } } catch {}
  return gone;
}

/**
 * Deliver a user's queue oldest-first with the given (fresh) context token. Stops at the first
 * failure and keeps what is left. Returns {delivered:[{id,created,summary}] (fully sent entries),
 * sentNow:[{id,item}] (every item sent in this call, incl. partial entries), remaining, error}.
 */
export async function flush(acct, to, ctxTok, { log = () => {}, onSent = () => {} } = {}) {
  const delivered = []; const sentNow = [];
  prune();
  for (const e of list(to)) {
    const meta = readMeta(e.dir); if (!meta) continue;
    const firstText = meta.items.findIndex((i) => i.type === 'text');
    try {
      if (firstText < 0 && !meta.prefixSent) {
        meta.prefixClientId ||= api.newClientId(); writeMeta(e.dir, meta);
        await api.sendText(acct, to, PREFIX, ctxTok, { clientId: meta.prefixClientId });
        meta.prefixSent = true; writeMeta(e.dir, meta);
      }
      for (const [n, it] of meta.items.entries()) {
        if (it.sent) continue;
        if (it.type === 'text') await api.sendText(acct, to, n === firstText ? `${PREFIX}\n${it.text}` : it.text, ctxTok, { clientId: it.clientId });
        else await api.sendMediaFile(acct, to, path.join(e.dir, it.file), ctxTok, { name: it.name, clientId: it.clientId });
        it.sent = true; it.sentAt = new Date().toISOString(); writeMeta(e.dir, meta);
        sentNow.push({ id: meta.id, item: it.type === 'text' ? `text "${it.text.replace(/\s+/g, ' ').slice(0, 60)}"` : `file ${it.name}` });
        onSent(meta, it);
      }
      fs.rmSync(e.dir, { recursive: true, force: true });
      delivered.push({ id: meta.id, created: meta.created, summary: summary(meta) });
      log('info', 'pending delivered', { id: meta.id, items: meta.items.length });
    } catch (err) {
      meta.attempts = (meta.attempts || 0) + 1; meta.lastError = `${new Date().toISOString()} ${String(err?.message || err).slice(0, 160)}`;
      try { writeMeta(e.dir, meta); } catch {}
      log('warn', 'pending flush failed; kept', { id: meta.id, err: String(err?.message || err).slice(0, 120) });
      return { delivered, sentNow, remaining: count(to), error: String(err?.message || err).slice(0, 160) };
    }
  }
  return { delivered, sentNow, remaining: count(to), error: null };
}
