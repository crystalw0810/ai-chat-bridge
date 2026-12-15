// Loads webhook.env (shared webhook URL/key) and .env (platform secrets) from the project root. Existing process env wins (systemd EnvironmentFile).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const STATE = path.join(ROOT, 'state');
for (const f of [process.env.WEBHOOK_ENV_FILE || path.join(ROOT, 'webhook.env'), process.env.ENV_FILE || path.join(ROOT, '.env')]) {
  if (fs.existsSync(f)) dotenv.config({ path: f, quiet: true });
}
export const env = (k, d = '') => (process.env[k] ?? d).toString().trim();
export const csv = (k) => env(k).split(',').map((s) => s.trim()).filter(Boolean);
export const bool = (k, d) => (env(k) === '' ? d : ['1', 'true', 'yes', 'on'].includes(env(k).toLowerCase()));
export function ensureDir(d) { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); return d; }
export function writeJson600(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
export function readJson(file, d = null) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return d; } }
