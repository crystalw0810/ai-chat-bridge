// Plumbing test: bridge sender -> example receiver -> per-person private memory.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('messages from two people land in two separate private memories', async () => {
  const mem = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-mem-'));
  const env = { ...process.env, RECEIVER_KEY: 'test-secret-key', ASSISTANT_CMD: 'node examples/echo-assistant.mjs', REPLY_DRY_RUN: '1', MEMORY_DIR: mem, PORT: '18787' };
  const rec = spawn(process.execPath, ['examples/receiver.mjs'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await sleep(800);
    const post = (body, key = 'test-secret-key') => fetch('http://127.0.0.1:18787/inbound', { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post({ platform: 'wechat', wechat_account: 'alice', from_user: 'u1', content: 'hello from alice' }, 'wrong')).status, 401);
    assert.equal((await post({ platform: 'wechat', wechat_account: 'alice', from_user: 'u1', content: 'hello from alice' })).status, 200);
    assert.equal((await post({ platform: 'wechat', wechat_account: 'bob', from_user: 'u2', content: 'hello from bob' })).status, 200);
    await sleep(1500);
    const dirs = fs.readdirSync(path.join(mem, 'wechat'));
    assert.equal(dirs.length, 2);
    const notes = dirs.map((d) => fs.readFileSync(path.join(mem, 'wechat', d, 'memory.md'), 'utf8'));
    assert.ok(notes.some((n) => n.includes('alice') && !n.includes('bob')));
    assert.ok(notes.some((n) => n.includes('bob') && !n.includes('alice')));
  } finally { rec.kill(); fs.rmSync(mem, { recursive: true, force: true }); }
});
