import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(os.tmpdir(), 'sheepdog-sessions-'));
process.env.SHEEPDOG_CONFIG_DIR = dir;
const cfg = await import('../server/config.mjs');
const sessions = await import('../server/sessions.mjs');
const { run, shellQuote } = await import('../server/util.mjs');

test('session name normalization and prefixing', () => {
  assert.equal(sessions.buildSessionName('RV 123', 'leasi'), 'agy/leasi-rv-123');
  assert.equal(sessions.buildSessionName('leasi-auth-fix', 'leasi'), 'agy/leasi-auth-fix');
  assert.equal(sessions.buildSessionName('agy/sheepdog-tabs', 'sheepdog'), 'agy/sheepdog-tabs');
  assert.equal(sessions.buildSessionName('fix:bug.1', 'sheepdog'), 'agy/sheepdog-fix-bug-1');
  assert.throws(() => sessions.buildSessionName('', 'leasi'), /Enter a session name/);
  assert.throws(() => sessions.buildSessionName('---', 'leasi'), /letters or numbers/);
});

test('workspace defaults and resolution', () => {
  const list = sessions.listWorkspaces();
  assert.deepEqual(list.map((w) => [w.id, w.path]), [
    ['leasi', '/data/leasi/'],
    ['sheepdog', '/data/sheepdog/'],
  ]);
  assert.equal(sessions.resolveWorkspace('sheepdog').path, '/data/sheepdog/');
  assert.throws(() => sessions.resolveWorkspace('unknown'), /Unknown workspace/);
});

test('target host selection prefers explicit, remembered, then ssh on macOS', () => {
  const hosts = [
    { id: 'local', name: 'This Mac', type: 'local', enabled: true },
    { id: 'ssh-vm', name: 'Dev VM', type: 'ssh', ssh: 'dev-vm', enabled: true },
  ];
  assert.equal(sessions.resolveTargetHost('', { hosts, sessions: {} }, 'darwin').id, 'ssh-vm');
  assert.equal(sessions.resolveTargetHost('', { hosts, sessions: {} }, 'linux').id, 'local');
  assert.equal(sessions.resolveTargetHost('', { hosts, sessions: { lastHostId: 'local' } }, 'darwin').id, 'local');
  assert.equal(sessions.resolveTargetHost('ssh-vm', { hosts, sessions: { lastHostId: 'local' } }, 'linux').id, 'ssh-vm');
  assert.throws(() => sessions.resolveTargetHost('', { hosts: [], sessions: {} }, 'linux'), /No enabled host/);
});

test('addSession spawns via runner and remembers last workspace and host', async () => {
  cfg.resetConfig();
  const calls = [];
  const runner = async (host, payload) => {
    calls.push({ hostId: host.id, ...payload });
    return { ok: true, sessionName: payload.sessionName, workspacePath: payload.workspacePath };
  };

  const res = await sessions.addSession({ name: 'Test Feature', workspaceId: 'sheepdog' }, { runner });
  assert.equal(res.ok, true);
  assert.equal(res.sessionName, 'agy/sheepdog-test-feature');
  assert.equal(res.workspace.path, '/data/sheepdog/');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionName, 'agy/sheepdog-test-feature');
  assert.equal(calls[0].workspacePath, '/data/sheepdog/');

  assert.equal(cfg.getConfig().sessions.lastWorkspace, 'sheepdog');
  assert.equal(cfg.getConfig().sessions.lastHostId, 'local');
});

test('shellQuote safely passes SPAWN_TMUX_PY through a POSIX/zsh remote shell', async () => {
  const quoted = shellQuote(sessions.SPAWN_TMUX_PY);
  assert.ok(quoted.startsWith("'") && quoted.endsWith("'"));

  const payload = JSON.stringify({ sessionName: 'agy/test', workspacePath: '/nonexistent-sheepdog-ws-check' });
  const out = await run('sh', ['-c', `python3 -c ${quoted}`], { input: payload, timeout: 10000 });
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /Workspace folder not found/);
});
