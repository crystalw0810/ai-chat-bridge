// Rolling local chat log (JSONL, 600). Keeps the newest MAX lines.
import fs from 'node:fs';
import path from 'node:path';
import { STATE, ensureDir } from './env.mjs';

const MAX = 5000;
export function logFile(platform) { return path.join(STATE, `${platform}-chat.jsonl`); }
let writes = 0;
export function appendChat(platform, entry) {
  const f = logFile(platform);
  ensureDir(STATE);
  fs.appendFileSync(f, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 });
  try { fs.chmodSync(f, 0o600); } catch {}
  if (++writes % 200 === 0) trim(f);
}
function trim(f) {
  try {
    const lines = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
    if (lines.length > MAX) fs.writeFileSync(f, lines.slice(-MAX).join('\n') + '\n', { mode: 0o600 });
  } catch {}
}
export function readChat(platform, { chat, n = 30 } = {}) {
  let lines = [];
  try { lines = fs.readFileSync(logFile(platform), 'utf8').split('\n').filter(Boolean); } catch { return []; }
  const rows = [];
  for (const l of lines) { try { const j = JSON.parse(l); if (!chat || j.chat === chat) rows.push(j); } catch {} }
  return rows.slice(-n);
}
export function printChat(rows) {
  for (const r of rows) {
    const who = r.dir === 'out' ? 'Assistant' : (r.from_name || r.from || '?');
    let text = r.text || '';
    if (r.attachments?.length) text += ` [${r.attachments.length} attachment(s): ${r.attachments.map((a) => a.path || a.url || a.type).join(', ')}]`;
    console.log(`${r.ts} [${r.chat}${r.account && r.account !== 'default' ? ` via ${r.account}` : ''}] ${who}: ${text.replace(/\n/g, '\n    ')}`);
  }
}
