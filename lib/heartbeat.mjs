// Liveness heartbeat: a bridge calls beat() ONLY while genuinely connected.
// supervisor.mjs treats a stale run/<name>.alive (mtime) as a hung bridge and restarts it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RUNDIR = process.env.BRIDGE_RUNDIR || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'run');

export function heartbeat(name) {
  const file = path.join(RUNDIR, `${name}.alive`);
  try { fs.unlinkSync(file); } catch {} // a fresh process must earn its first beat
  let last = 0;
  return {
    file,
    beat(detail = '') {
      last = Date.now();
      try { fs.writeFileSync(file, `${new Date(last).toISOString()} pid ${process.pid} ${detail}\n`, { mode: 0o600 }); } catch {}
    },
    get lastBeat() { return last; },
  };
}
