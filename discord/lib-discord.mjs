// Shared helpers for helpers/discord-reply. Reads the bot token from
// ../.env (dotenv parse, never printed). Discord REST only.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');
const API = 'https://discord.com/api/v10';

export function token() {
  const envFile = process.env.ENV_FILE || path.join(ROOT, '.env');
  const parsed = dotenv.parse(fs.readFileSync(envFile));
  const t = (parsed.DISCORD_BOT_TOKEN || '').trim();
  if (t.length < 20) throw new Error('DISCORD_BOT_TOKEN missing in .env');
  return t;
}

export function snowflake(name, v) {
  if (!/^\d{15,22}$/.test(v || '')) {
    console.error(`${name} must be a Discord id (digits)`);
    process.exit(2);
  }
  return v;
}

export async function api(method, route, body) {
  const tok = token();
  for (let attempt = 0; attempt < 6; attempt++) {
    let res;
    try {
      res = await fetch(API + route, {
        method,
        redirect: 'error',
        headers: {
          authorization: `Bot ${tok}`,
          'user-agent': 'DiscordBot (ai-chat-bridge, 1.0)',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      if (attempt === 5) throw new Error(`network error: ${e?.cause?.code || e?.name}`);
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      continue;
    }
    if (res.status === 429) {
      const j = await res.json().catch(() => ({}));
      await new Promise((r) => setTimeout(r, Math.ceil((j.retry_after || 1) * 1000) + 100));
      continue;
    }
    if (res.status >= 500 && attempt < 5) {
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      continue;
    }
    const text = await res.text();
    if (!res.ok) {
      let msg = text.slice(0, 300);
      try { const j = JSON.parse(text); msg = `${j.code ?? ''} ${j.message ?? ''}`.trim(); } catch {}
      throw new Error(`Discord ${method} ${route.split('?')[0]} -> ${res.status} ${msg}`);
    }
    return text ? JSON.parse(text) : null;
  }
  throw new Error('Discord rate limit / retries exhausted');
}
