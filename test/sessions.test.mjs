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

test('manageSession adopts unmanaged sessions into tmux and killSession stops both managed and unmanaged ones', async () => {
  cfg.resetConfig();
  sessions.clearSessionHistory();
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
    { key: 'local:5252', lane: 'implementing' },
    { runner: async (host, payload) => { killCalls.push({ hostId: host.id, ...payload }); return { ok: true, sessionName: payload.sessionName, pid: payload.pid }; } },
  );
  assert.equal(killed.ok, true);
  assert.equal(killCalls[0].sessionName, 'claude/sheepdog-ok');
  assert.equal(killCalls[0].pid, 5252);
  assert.equal(killed.historyEntry.lane, 'implementing');
  assert.equal(killed.historyEntry.sessionId, 'sess-xyz');
  assert.equal(hosts.hostState.get('local').agents.some((a) => a.pid === 5252), false);
  assert.equal(sessions.isRecentlyStopped('local', { pid: 5252, tmux: { session: 'claude/sheepdog-ok' } }), true);

  const killedUnmanaged = await sessions.killSession(
    { key: 'local:4242', lane: 'planning' },
    { runner: async (host, payload) => { killCalls.push({ hostId: host.id, ...payload }); return { ok: true, sessionName: null, pid: payload.pid }; } },
  );
  assert.equal(killedUnmanaged.ok, true);
  assert.equal(killCalls[1].sessionName, '');
  assert.equal(killCalls[1].pid, 4242);
  assert.equal(hosts.hostState.get('local').agents.length, 0);
  assert.equal(sessions.listSessionHistory().length, 2);
});

test('resumeSession restarts a removed session on its host, restores lane, and removes it from history', async () => {
  cfg.resetConfig();
  sessions.clearSessionHistory();
  cfg.updateConfig((c) => {
    c.hosts.push({ id: 'ssh-vm', name: 'Dev VM', type: 'ssh', ssh: 'dev-vm', enabled: true });
  });
  hosts.hostState.set('ssh-vm', {
    ok: true,
    agents: [
      {
        pid: 9001,
        kind: 'agy',
        sessionId: 'conv-12345',
        cwd: '/data/leasi',
        repo: 'leasi-backend',
        branch: 'feat/rv-500',
        ticket: 'RV-500',
        title: 'Build feature',
        prompt: '/leasi-implement RV-500',
        tmux: { session: 'agy/leasi-rv-500', pane: '%3' },
      },
    ],
  });

  const killed = await sessions.killSession(
    { key: 'ssh-vm:9001', lane: 'implementing' },
    { runner: async () => ({ ok: true, sessionName: 'agy/leasi-rv-500', pid: 9001 }) },
  );
  const histId = killed.historyEntry.id;
  assert.equal(sessions.listSessionHistory().length, 1);

  const spawnCalls = [];
  const resumed = await sessions.resumeSession(
    { id: histId },
    {
      runner: async (host, payload) => {
        spawnCalls.push({ hostId: host.id, ...payload });
        return { ok: true, sessionName: payload.sessionName };
      },
    },
  );
  assert.equal(resumed.ok, true);
  assert.equal(resumed.hostId, 'ssh-vm');
  assert.equal(resumed.sessionName, 'agy/leasi-rv-500');
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].workspacePath, '/data/leasi');
  assert.equal(spawnCalls[0].kind, 'agy');
  assert.equal(spawnCalls[0].resumeId, 'conv-12345');
  assert.equal(spawnCalls[0].unique, true);
  assert.equal(sessions.listSessionHistory().length, 0);
  assert.equal(cfg.getState().agentLanes['ssh-vm:conv-12345'].lane, 'implementing');
  assert.equal(sessions.isRecentlyStopped('ssh-vm', { tmux: { session: 'agy/leasi-rv-500' } }), false);

  await assert.rejects(() => sessions.resumeSession({ id: 'missing-id' }), /not found in history/);
});

test('session history deduplicates by hostId+sessionId and supports remove and clear', () => {
  sessions.clearSessionHistory();
  const a = sessions.recordSessionHistory({ hostId: 'local', hostName: 'This Mac', kind: 'claude', sessionId: 's1', title: 'First' });
  const b = sessions.recordSessionHistory({ hostId: 'local', hostName: 'This Mac', kind: 'claude', sessionId: 's1', title: 'Updated' });
  const c = sessions.recordSessionHistory({ hostId: 'local', hostName: 'This Mac', kind: 'codex', sessionId: 's2', title: 'Second' });
  assert.equal(sessions.listSessionHistory().length, 2);
  assert.equal(sessions.listSessionHistory()[0].id, c.id);
  assert.equal(sessions.listSessionHistory()[1].title, 'Updated');
  assert.notEqual(a.id, b.id);

  sessions.removeSessionHistory(c.id);
  assert.equal(sessions.listSessionHistory().length, 1);

  sessions.clearSessionHistory();
  assert.equal(sessions.listSessionHistory().length, 0);
});

test('STOP_SESSION_PY stops a running process and succeeds if already exited', async () => {
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  const quoted = shellQuote(sessions.STOP_SESSION_PY);
  const out = await run('sh', ['-c', `python3 -c ${quoted}`], {
    input: JSON.stringify({ sessionName: '', pid: child.pid }),
    timeout: 10000,
  });
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.equal(parsed.pidStopped, true);

  // Calling again on the already-exited PID should still succeed cleanly
  const out2 = await run('sh', ['-c', `python3 -c ${quoted}`], {
    input: JSON.stringify({ sessionName: '', pid: child.pid }),
    timeout: 10000,
  });
  assert.equal(JSON.parse(out2.trim()).ok, true);
});

test('UI includes Stop & remove button and History tab with Resume action', async () => {
  const { readFileSync } = await import('node:fs');
  const appSrc = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(appSrc, /Stop & remove/);
  assert.match(appSrc, /HISTORY_LANE/);
  assert.match(appSrc, /'history-resume'/);
  assert.match(appSrc, /\/api\/sessions\/resume/);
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
