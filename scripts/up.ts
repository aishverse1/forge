/**
 * One command to run forge for real: starts the Temporal dev server (persistent, in
 * ~/.forge/temporal.db) unless one is already up, a worker, and the tracker intake.
 * Ctrl-C stops what this script started (running tickets are durable and resume next time).
 *
 * Usage: npm run up [-- --poll 15] [--no-intake]
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Connection } from '@temporalio/client';
import { TEMPORAL_ADDRESS } from '../src/config.js';

const { values } = parseArgs({ options: { poll: { type: 'string', default: '15' }, 'no-intake': { type: 'boolean', default: false } } });
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const kids: ChildProcess[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const prefix = (label: string, p: ChildProcess) => {
  for (const s of [p.stdout, p.stderr]) s?.on('data', (d) => { for (const line of String(d).split('\n').filter(Boolean)) console.log(`[${label}] ${line}`); });
};
const stop = () => { for (const k of kids) { try { process.kill(-k.pid!, 'SIGTERM'); } catch { /* gone */ } } };
process.on('SIGINT', () => { console.log('\nstopping (tickets in flight resume on the next npm run up)'); stop(); process.exit(0); });
process.on('SIGTERM', () => { stop(); process.exit(0); });

const reachable = () => Connection.connect({ address: TEMPORAL_ADDRESS, connectTimeout: 1000 }).then((c) => { void c.close(); return true; }, () => false);

if (await reachable()) console.log(`temporal: already running at ${TEMPORAL_ADDRESS}`);
else {
  const port = TEMPORAL_ADDRESS.split(':').pop()!;
  mkdirSync(path.join(homedir(), '.forge'), { recursive: true });
  const t = spawn('temporal', ['server', 'start-dev', '--headless', '--port', port, '--db-filename', path.join(homedir(), '.forge', 'temporal.db'), '--log-level', 'error'], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  t.on('error', (e) => { console.error(`could not start temporal (${e.message}); install it with: brew install temporal`); process.exit(1); });
  prefix('temporal', t); kids.push(t);
  let ok = false;
  for (let i = 0; i < 60 && !ok; i++) { await sleep(500); ok = await reachable(); }
  if (!ok) { console.error('temporal did not come up'); stop(); process.exit(1); }
  console.log(`temporal: started at ${TEMPORAL_ADDRESS} (history in ~/.forge/temporal.db)`);
}

const w = spawn(TSX, [path.join(ROOT, 'src', 'worker.ts')], { cwd: ROOT, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
prefix('worker', w); kids.push(w);
w.on('exit', (code) => { console.error(`worker exited (${code}); stopping`); stop(); process.exit(1); });

if (!values['no-intake']) {
  await sleep(3000);
  const i = spawn(TSX, [path.join(ROOT, 'src', 'cli.ts'), 'intake', '--poll', values.poll!], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  prefix('intake', i);
}
console.log('forge is up. Temporal UI: http://localhost:8233 . Label a ticket "forge" in your tracker, or run: npm run ticket -- start ...');
console.log('Ctrl-C to stop.');
