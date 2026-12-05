import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const cfgDir = mkdtempSync(path.join(os.tmpdir(), 'sheepdog-devservers-cfg-'));
process.env.SHEEPDOG_CONFIG_DIR = cfgDir;
const cfg = await import('../server/config.mjs');
const hosts = await import('../server/hosts.mjs');
const devservers = await import('../server/devservers.mjs');
const { run, shellQuote } = await import('../server/util.mjs');

test('isLeasiSession identifies Leasi workspace sessions and excludes non-Leasi repos', () => {
  cfg.resetConfig();
  assert.equal(devservers.isLeasiSession({ cwd: '/data/leasi' }), true);
  assert.equal(devservers.isLeasiSession({ cwd: '/data/leasi/leasi-backend-RV-4154-foo' }), true);
  assert.equal(devservers.isLeasiSession({ cwd: '/tmp/other', repo: 'leasi-frontend' }), true);
  assert.equal(devservers.isLeasiSession({ cwd: '/tmp/other', tmux: { session: 'agy/leasi-4154' } }), true);

  assert.equal(devservers.isLeasiSession({ cwd: '/data/sheepdog', repo: 'sheepdog', tmux: { session: 'agy/sheepdog-server' } }), false);
  assert.equal(devservers.isLeasiSession(null), false);
});

test('extractBranchTarget parses tickets, session numbers, and branches', () => {
  assert.deepEqual(
    devservers.extractBranchTarget({ ticket: 'RV-4154', tmux: { session: 'agy/leasi-4154' } }),
    { kind: 'ticket', number: '4154', label: 'RV-4154' },
  );
  assert.deepEqual(
    devservers.extractBranchTarget({ tmux: { session: 'agy/leasi-4154' } }),
    { kind: 'ticket', number: '4154', label: '4154' },
  );
  assert.deepEqual(
    devservers.extractBranchTarget({ tmux: { session: 'agy/4154' } }),
    { kind: 'ticket', number: '4154', label: '4154' },
  );
  assert.deepEqual(
    devservers.extractBranchTarget({ tmux: { session: 'agy/implement-leasi-4150-2' } }),
    { kind: 'ticket', number: '4150', label: '4150' },
  );
  assert.deepEqual(
    devservers.extractBranchTarget({ tmux: { session: 'agy/leasi-implement-4151-3' } }),
    { kind: 'ticket', number: '4151', label: '4151' },
  );
  assert.deepEqual(
    devservers.extractBranchTarget({ cwd: '/data/leasi/leasi-backend-RV-4153-perf' }),
    { kind: 'ticket', number: '4153', label: 'RV-4153' },
  );
  assert.deepEqual(
    devservers.extractBranchTarget({ tmux: { session: 'agy/main' } }),
    { kind: 'branch', branch: 'main', label: 'main' },
  );
  assert.deepEqual(
    devservers.extractBranchTarget({ branch: 'feature/custom-flow' }),
    { kind: 'branch', branch: 'feature/custom-flow', label: 'feature/custom-flow' },
  );
  assert.equal(devservers.extractBranchTarget({ cwd: '/data/leasi', tmux: { session: 'agy/sso' } }), null);
});

test('leasiServerInfo returns null for non-Leasi sessions and button metadata for Leasi sessions', () => {
  cfg.resetConfig();
  assert.equal(devservers.leasiServerInfo({ cwd: '/data/sheepdog', repo: 'sheepdog' }), null);
  assert.deepEqual(
    devservers.leasiServerInfo({ cwd: '/data/leasi', tmux: { session: 'agy/leasi-4154' } }),
    { target: '4154', canStart: true },
  );
  assert.deepEqual(
    devservers.leasiServerInfo({ cwd: '/data/leasi', tmux: { session: 'agy/notes' } }),
    { target: null, canStart: false },
  );
});

test('startLeasiServers passes host, baseDir, target, and ports to runner', async () => {
  cfg.resetConfig();
  hosts.hostState.set('local', {
    ok: true,
    agents: [
      { pid: 7001, kind: 'agy', cwd: '/data/leasi', tmux: { session: 'agy/leasi-4154', pane: '%10' } },
      { pid: 7002, kind: 'agy', cwd: '/data/sheepdog', repo: 'sheepdog', tmux: { session: 'agy/sheepdog-server', pane: '%11' } },
      { pid: 7003, kind: 'agy', cwd: '/data/leasi', tmux: { session: 'agy/notes', pane: '%12' } },
    ],
  });

  const calls = [];
  const res = await devservers.startLeasiServers(
    { key: 'local:7001' },
    {
      runner: async (host, payload) => {
        calls.push({ hostId: host.id, ...payload });
        return {
          ok: true,
          target: payload.target.label,
          stoppedPids: 2,
          backend: { dir: '/data/leasi/leasi-backend-RV-4154-demo', matched: true, session: 'leasi-server-backend' },
          frontend: { dir: '/data/leasi/leasi-frontend-RV-4154-demo', matched: true, session: 'leasi-server-frontend' },
        };
      },
    },
  );

  assert.equal(res.ok, true);
  assert.equal(res.target, '4154');
  assert.equal(res.stoppedPids, 2);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].hostId, 'local');
  assert.equal(calls[0].baseDir, '/data/leasi');
  assert.deepEqual(calls[0].ports, [3000, 3001]);
  assert.deepEqual(calls[0].target, { kind: 'ticket', number: '4154', label: '4154' });

  await assert.rejects(() => devservers.startLeasiServers({ key: 'local:7002' }), /not a Leasi workspace/);
  await assert.rejects(() => devservers.startLeasiServers({ key: 'local:7003' }), /Could not detect a Leasi branch/);
});

test('START_LEASI_SERVERS_PY passes shellQuote safely and fails cleanly when worktree is missing', async () => {
  const tmpBase = mkdtempSync(path.join(os.tmpdir(), 'sheepdog-leasi-base-'));
  try {
    mkdirSync(path.join(tmpBase, 'leasi-backend'));
    mkdirSync(path.join(tmpBase, 'leasi-frontend'));

    const quoted = shellQuote(devservers.START_LEASI_SERVERS_PY);
    assert.ok(quoted.startsWith("'") && quoted.endsWith("'"));

    const payload = JSON.stringify({
      baseDir: tmpBase,
      target: { kind: 'ticket', number: '4999', label: '4999' },
      ports: [39991, 39992],
      backendSession: 'test-sheepdog-nonexistent-be',
      frontendSession: 'test-sheepdog-nonexistent-fe',
    });
    const out = await run('sh', ['-c', `python3 -c ${quoted}`], { input: payload, timeout: 10000 });
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /No leasi-backend or leasi-frontend worktree found for 4999/);
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('START_LEASI_SERVERS_PY stops a listener on a test port and starts matched worktrees', async () => {
  const tmpBase = mkdtempSync(path.join(os.tmpdir(), 'sheepdog-leasi-run-'));
  const beDir = path.join(tmpBase, 'leasi-backend-RV-4154-demo');
  const feDir = path.join(tmpBase, 'leasi-frontend-RV-4154-demo');
  mkdirSync(beDir);
  mkdirSync(feDir);

  // Pick a free ephemeral port and spawn a dummy Node HTTP listener on it
  const freePort = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });

  const dummy = spawn(
    process.execPath,
    ['-e', `require('net').createServer().listen(${freePort}, '127.0.0.1', () => console.log('READY')); setInterval(() => {}, 1000);`],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  await new Promise((resolve, reject) => {
    dummy.stdout.on('data', (chunk) => {
      if (String(chunk).includes('READY')) resolve();
    });
    dummy.on('error', reject);
    setTimeout(() => reject(new Error('dummy server did not start')), 5000);
  });

  const beSess = `test-sd-be-${process.pid}`;
  const feSess = `test-sd-fe-${process.pid}`;
  try {
    const quoted = shellQuote(devservers.START_LEASI_SERVERS_PY);
    const payload = JSON.stringify({
      baseDir: tmpBase,
      target: { kind: 'ticket', number: '4154', label: '4154' },
      ports: [freePort],
      backendSession: beSess,
      frontendSession: feSess,
    });
    const out = await run('sh', ['-c', `python3 -c ${quoted}`], { input: payload, timeout: 15000 });
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.ok, true, parsed.error);
    assert.equal(parsed.target, '4154');
    assert.ok(parsed.stoppedPids >= 1, 'should have stopped dummy listener');
    assert.equal(parsed.backend.dir, beDir);
    assert.equal(parsed.backend.matched, true);
    assert.equal(parsed.frontend.dir, feDir);
    assert.equal(parsed.frontend.matched, true);
  } finally {
    try { dummy.kill('SIGKILL'); } catch {}
    await run('tmux', ['kill-session', '-t', `=${beSess}`]).catch(() => {});
    await run('tmux', ['kill-session', '-t', `=${feSess}`]).catch(() => {});
    rmSync(tmpBase, { recursive: true, force: true });
  }
});
