#!/usr/bin/env node
// Minimal example of the receiving end ("assistant backend"): a webhook that gets one JSON message at a time,
// keeps a PRIVATE memory file per person, asks an assistant for a reply, and sends it back through the bridge helper.
// It exists to show the privacy design: the person key comes from the platform account that sent the message,
// and the assistant only ever sees that one person's memory. Swap ASSISTANT_CMD for your own model call.
//
//   RECEIVER_KEY=change-me ASSISTANT_CMD="node examples/echo-assistant.mjs" node examples/receiver.mjs
//   set in .env:  WEBHOOK_URL=http://localhost:8787/inbound  WEBHOOK_KEY=change-me  WEBHOOK_ALLOWED_HOSTS=localhost
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEMORY = process.env.MEMORY_DIR || path.join(ROOT, 'memory');
const KEY = process.env.RECEIVER_KEY || '';
const ASSISTANT = (process.env.ASSISTANT_CMD || '').split(' ').filter(Boolean);
const DRY = process.env.REPLY_DRY_RUN === '1';
if (KEY.length < 8 || !ASSISTANT.length) { console.error('Set RECEIVER_KEY (8+ chars) and ASSISTANT_CMD.'); process.exit(78); }

// One folder per person. The id is hashed so an odd user id can never escape the folder.
export function personDir(p) {
  const who = p.platform === 'wechat' ? `${p.wechat_account}:${p.from_user}` : p.platform === 'discord' ? p.author_id : String(p.from_userid || p.chat_id || 'unknown');
  const id = crypto.createHash('sha256').update(`${p.platform}:${who}`).digest('hex').slice(0, 16);
  const dir = path.join(MEMORY, p.platform, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
const run = (cmd, input) => new Promise((resolve, reject) => {
  const c = spawn(cmd[0], cmd.slice(1), { stdio: ['pipe', 'pipe', 'inherit'] });
  let out = ''; c.stdout.on('data', (d) => (out += d)); c.on('error', reject);
  c.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`${cmd[0]} exited ${code}`))));
  c.stdin.end(input);
});

export async function handle(p) {
  const dir = personDir(p);
  const memFile = path.join(dir, 'memory.md');
  const memory = fs.existsSync(memFile) ? fs.readFileSync(memFile, 'utf8') : '';
  const text = p.content || '';
  const prompt = `What you remember about this person (private, never mention other people):\n${memory || '(nothing yet)'}\n\nTheir new message:\n${text}\n`;
  const reply = await run(ASSISTANT, prompt);
  fs.appendFileSync(memFile, `- ${new Date().toISOString().slice(0, 10)} they said: ${text.slice(0, 200).replace(/\n/g, ' ')}\n`, { mode: 0o600 });
  if (DRY) { console.log(`[dry run] reply for ${path.basename(dir)}: ${reply}`); return reply; }
  if (p.platform === 'wechat') await run(['node', path.join(ROOT, 'helpers', 'wechat-reply'), p.from_user, '-', '--account', p.wechat_account], reply);
  else if (p.platform === 'discord') await run(['node', path.join(ROOT, 'helpers', 'discord-reply'), p.channel_id, p.message_id], reply);
  else if (p.platform === 'wecom') await run(['node', path.join(ROOT, 'helpers', 'wecom-reply'), p.chat_id, p.req_id || '-'], reply);
  return reply;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  http.createServer((req, res) => {
    const auth = crypto.createHash('sha256').update(String(req.headers.authorization || '')).digest();
    if (req.method !== 'POST' || !crypto.timingSafeEqual(auth, crypto.createHash('sha256').update(`Bearer ${KEY}`).digest())) { res.writeHead(401).end(); return; }
    let body = ''; req.on('data', (d) => { if (body.length < 1e6) body += d; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}'); // ack fast; reply asynchronously
      try { handle(JSON.parse(body)).catch((e) => console.error('handler failed:', e.message)); } catch { console.error('bad json'); }
    });
  }).listen(Number(process.env.PORT || 8787), '127.0.0.1', () => console.log('receiver listening on 127.0.0.1'));
}
