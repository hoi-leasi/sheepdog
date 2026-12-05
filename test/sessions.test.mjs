import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(os.tmpdir(), 'sheepdog-sessions-'));
process.env.SHEEPDOG_CONFIG_DIR = dir;
const cfg = await import('../server/config.mjs');
const hosts = await import('../server/hosts.mjs');
const sessions = await import('../server/sessions.mjs');
const { run, shellQuote } = await import('../server/util.mjs');

test('session name normalization and prefixing', () => {
  assert.equal(sessions.buildSessionName('RV 123', 'leasi'), 'agy/leasi-rv-123');
  assert.equal(sessions.buildSessionName('leasi-auth-fix', 'leasi'), 'agy/leasi-auth-fix');
  assert.equal(sessions.buildSessionName('agy/sheepdog-tabs', 'sheepdog'), 'agy/sheepdog-tabs');
  assert.equal(sessions.buildSessionName('claude/rv-99', 'leasi', 'claude'), 'claude/leasi-rv-99');
  assert.equal(sessions.buildSessionName('bugfix', 'sheepdog', 'codex'), 'codex/sheepdog-bugfix');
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

test('addSession supports multiple agent kinds and remembers lastKind', async () => {
  cfg.resetConfig();
  const calls = [];
  const runner = async (host, payload) => {
    calls.push({ hostId: host.id, ...payload });
    return { ok: true, sessionName: payload.sessionName, workspacePath: payload.workspacePath, kind: payload.kind };
  };

  const res = await sessions.addSession(
    { name: 'Fix Auth', workspaceId: 'leasi', kind: 'claude', prompt: 'Check login' },
    { runner },
  );
  assert.equal(res.ok, true);
  assert.equal(res.kind, 'claude');
  assert.equal(res.sessionName, 'claude/leasi-fix-auth');
  assert.equal(calls[0].kind, 'claude');
  assert.equal(calls[0].prompt, 'Check login');
  assert.equal(cfg.getConfig().sessions.lastKind, 'claude');
});

test('manageSession adopts unmanaged sessions into tmux and killSession stops managed ones', async () => {
  cfg.resetConfig();
  hosts.hostState.set('local', {
    ok: true,
    agents: [
      { pid: 4242, kind: 'codex', sessionId: 'sess-abc', cwd: '/data/sheepdog', ticket: 'RV-100', title: 'Fix bug' },
      { pid: 5252, kind: 'claude', sessionId: 'sess-xyz', cwd: '/data/sheepdog', tmux: { session: 'claude/sheepdog-ok', pane: '%1' } },
    ],
  });

  const spawnCalls = [];
  const managed = await sessions.manageSession(
    { key: 'local:4242' },
    { runner: async (host, payload) => { spawnCalls.push({ hostId: host.id, ...payload }); return { ok: true, sessionName: payload.sessionName }; } },
  );
  assert.equal(managed.ok, true);
  assert.equal(managed.sessionName, 'codex/rv-100');
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].resumeId, 'sess-abc');
  assert.equal(spawnCalls[0].replacePid, 4242);
  assert.equal(spawnCalls[0].unique, true);

  const already = await sessions.manageSession({ key: 'local:5252' });
  assert.equal(already.alreadyManaged, true);
  assert.equal(already.sessionName, 'claude/sheepdog-ok');

  const killCalls = [];
  const killed = await sessions.killSession(
    { key: 'local:5252' },
    { runner: async (host, payload) => { killCalls.push({ hostId: host.id, ...payload }); return { ok: true, sessionName: payload.sessionName }; } },
  );
  assert.equal(killed.ok, true);
  assert.equal(killCalls[0].sessionName, 'claude/sheepdog-ok');
  await assert.rejects(() => sessions.killSession({ key: 'local:4242' }), /not running in a Sheepdog-managed terminal/);
});

test('probe.py and terminal.mjs use printable delimiter in tmux -F (safe under LC_ALL=C / SSH)', async () => {
  const { readFileSync } = await import('node:fs');
  const probeSrc = readFileSync(new URL('../server/probe.py', import.meta.url), 'utf8');
  const termSrc = readFileSync(new URL('../server/terminal.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(probeSrc, /"-F",\s*"[^"]*\\t/);
  assert.doesNotMatch(termSrc, /'-F',\s*'[^']*\\t/);
});

test('Enter key in addSessionPrompt submits the add-session dialog', async () => {
  const { readFileSync } = await import('node:fs');
  const appSrc = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(appSrc, /addSessionPrompt:\s*'session-add-submit'/);
});
