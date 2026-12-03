#!/usr/bin/env node
// Start Sheepdog and open the board in the browser (pass --no-open to skip),
// or move/manage lanes from inside an agent session:
//   sheepdog lane <lane> [--ticket ID] [--pid PID] [--session SID] [--cwd DIR] [--key KEY]
//   sheepdog lanes [add <lane> | remove <lane>]
import os from 'node:os';
import path from 'node:path';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';

const port = Number(process.env.SHEEPDOG_PORT || 4848);
const args = process.argv.slice(2);
const cmd = args[0];

function ancestorPids() {
  const pids = [];
  let cur = process.ppid;
  for (let i = 0; i < 16 && cur && cur > 1; i++) {
    pids.push(cur);
    try {
      const out = execFileSync('ps', ['-o', 'ppid=', '-p', String(cur)], { encoding: 'utf8', timeout: 1500 }).trim();
      cur = Number(out);
    } catch {
      break;
    }
  }
  return pids;
}

function writeLaneCache(lane, opts) {
  const cacheFile = path.join(os.homedir(), '.cache', 'sheepdog', 'lanes.json');
  let data = {};
  try { data = JSON.parse(readFileSync(cacheFile, 'utf8')); } catch {}
  if (!data || typeof data !== 'object' || Array.isArray(data)) data = {};
  const entry = { lane, at: Date.now() / 1000 };
  for (const p of opts.pids || []) data[`pid:${p}`] = entry;
  if (opts.pane) data[`pane:${opts.pane}`] = entry;
  if (opts.sessionId) data[`sid:${opts.sessionId}`] = entry;
  if (opts.cwd) data[`cwd:${opts.cwd.replace(/\/+$/, '')}`] = entry;
  mkdirSync(path.dirname(cacheFile), { recursive: true });
  const tmp = `${cacheFile}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2));
  renameSync(tmp, cacheFile);
}

async function callServer(endpoint, body) {
  const url = `http://127.0.0.1:${port}${endpoint}`;
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(2500),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
  return d;
}

if (cmd === 'lane' || cmd === 'lanes') {
  const rest = args.slice(1);
  if (cmd === 'lanes' && !rest.length) {
    try {
      const d = await callServer('/api/lanes');
      console.log(d.lanes.join('\n'));
    } catch {
      const { getLanes } = await import('../server/lanes.mjs');
      console.log(getLanes().join('\n'));
    }
    process.exit(0);
  }
  if ((cmd === 'lanes' && (rest[0] === 'add' || rest[0] === 'remove')) || rest[0] === '--add' || rest[0] === '--remove') {
    const action = (rest[0] === 'add' || rest[0] === '--add') ? 'add' : 'remove';
    const name = rest.slice(1).join(' ').trim();
    if (!name) { console.error(`Usage: sheepdog lanes ${action} <lane>`); process.exit(1); }
    try {
      const d = await callServer(`/api/lanes/${action}`, { name });
      console.log(`Lanes: ${d.lanes.join(', ')}`);
    } catch {
      const { addLane, removeLane } = await import('../server/lanes.mjs');
      const lanes = action === 'add' ? addLane(name) : removeLane(name);
      console.log(`Lanes: ${lanes.join(', ')}`);
    }
    process.exit(0);
  }

  let lane = '';
  const opts = { pids: ancestorPids(), pane: process.env.TMUX_PANE || '', key: process.env.SHEEPDOG_AGENT_KEY || '' };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--ticket' && rest[i + 1]) opts.ticket = rest[++i];
    else if (a === '--pid' && rest[i + 1]) opts.pid = Number(rest[++i]);
    else if (a === '--session' && rest[i + 1]) opts.sessionId = rest[++i];
    else if (a === '--cwd' && rest[i + 1]) opts.cwd = rest[++i];
    else if (a === '--key' && rest[i + 1]) opts.key = rest[++i];
    else if (!a.startsWith('-') && !lane) lane = a;
  }
  if (!lane) {
    console.error('Usage: sheepdog lane <lane> [--ticket ID] [--pid PID] [--session SID] [--cwd DIR]');
    process.exit(1);
  }
  if (opts.pid) opts.pids.unshift(opts.pid);
  writeLaneCache(lane, opts);
  try {
    await callServer('/api/lanes/move', { ...opts, lane, by: 'agent' });
  } catch {}
  console.log(`Moved session to lane "${lane}".`);
  process.exit(0);
}

await import('../server/index.mjs');

if (!process.argv.includes('--no-open')) {
  const url = `http://127.0.0.1:${port}/`;
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  setTimeout(() => spawn(opener, [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref(), 800);
}
