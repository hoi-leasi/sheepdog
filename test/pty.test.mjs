import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { buildAttachCommand, resolveTmuxTarget, attachTerminalServer } from '../server/pty.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE = path.join(ROOT, 'server', 'pty-bridge.py');

test('buildAttachCommand builds local tmux attach command with optional socket and pane', () => {
  const local = { id: 'local', type: 'local' };
  assert.deepEqual(
    buildAttachCommand(local, { session: 'agy/work-1' }, '/usr/bin/tmux'),
    ['/usr/bin/tmux', 'attach-session', '-t', '=agy/work-1'],
  );
  assert.deepEqual(
    buildAttachCommand(local, { session: 'agy/work-1', socket: '/tmp/tmux-1000/default', pane: '%12' }, '/usr/bin/tmux'),
    ['/usr/bin/tmux', '-S', '/tmp/tmux-1000/default', 'select-window', '-t', '%12', ';', 'select-pane', '-t', '%12', ';', 'attach-session', '-t', '=agy/work-1'],
  );
});

test('buildAttachCommand builds SSH tmux attach command with -tt and shell quoting', () => {
  const remote = { id: 'ssh-dev', type: 'ssh', ssh: 'devbox' };
  const cmd = buildAttachCommand(remote, { session: 'claude/demo-1', pane: '%3' });
  assert.equal(cmd[0], 'ssh');
  assert.ok(cmd.includes('-tt'), 'must allocate a remote PTY with -tt');
  assert.ok(!cmd.includes('RequestTTY=no'), 'must not disable TTY allocation');
  assert.equal(cmd.at(-2), 'devbox');
  assert.match(cmd.at(-1), /exec tmux select-window -t '%3' \\; select-pane -t '%3' \\; attach-session -t '=claude\/demo-1'/);

  assert.throws(
    () => buildAttachCommand({ id: 'bad', type: 'ssh', ssh: '-oProxyCommand=evil' }, { session: 's' }),
    /Invalid SSH host/,
  );
});

test('resolveTmuxTarget returns host and tmux metadata only for live tmux agents', () => {
  const cfg = { hosts: [{ id: 'local', type: 'local', enabled: true }] };
  const hostsMap = new Map([
    ['local', {
      agents: [
        { pid: 101, tmux: { session: 'agy/demo', pane: '%1', socket: '/tmp/t' } },
        { pid: 202 },
      ],
    }],
  ]);
  const hit = resolveTmuxTarget('local:101', cfg, hostsMap);
  assert.equal(hit?.tmux?.session, 'agy/demo');
  assert.equal(resolveTmuxTarget('local:202', cfg, hostsMap), null);
  assert.equal(resolveTmuxTarget('local:999', cfg, hostsMap), null);
});

test('pty-bridge.py relays interactive Enter input and resize events in a real PTY', async () => {
  const script = 'import os, sys; sz = os.get_terminal_size(); print(f"READY {sz.columns}x{sz.lines}", flush=True); line = sys.stdin.readline(); print(f"GOT:{line.strip()}", flush=True)';
  const child = spawn('python3', [BRIDGE, '92', '26', 'python3', '-c', script], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let out = '';
  const waitFor = (substr, timeoutMs = 4000) => new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      if (out.includes(substr)) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error(`Timed out waiting for ${substr}; got: ${JSON.stringify(out)}`));
      setTimeout(check, 25);
    };
    check();
  });

  child.stdout.on('data', (c) => { out += c.toString('utf8'); });

  await waitFor('READY 92x26');
  // Send resize and then just Enter (answering a prompt directly without typing text)
  child.stdin.write(`${JSON.stringify({ t: 'r', c: 110, r: 30 })}\n`);
  child.stdin.write(`${JSON.stringify({ t: 'i', d: '\r' })}\n`);
  await waitFor('GOT:');

  child.stdin.end();
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(code, 0);
});

test('attachTerminalServer enforces origin check and rejects invalid or missing sessions', async () => {
  const server = http.createServer((_req, res) => res.writeHead(404).end());
  const termServer = attachTerminalServer(server, {
    isAllowed: (req) => req.headers.origin !== 'http://evil.example',
    resolveTarget: () => null,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // Disallowed origin gets 403
    await assert.rejects(
      () => new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminal/ws?key=local:123`, { origin: 'http://evil.example' });
        ws.on('open', () => resolve());
        ws.on('error', (err) => reject(err));
      }),
      /403/,
    );

    // Invalid key closes with 4400
    const badKeyClose = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminal/ws?key=bad`);
      ws.on('close', (code) => resolve(code));
    });
    assert.equal(badKeyClose, 4400);

    // Missing session closes with 4404
    const missingClose = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminal/ws?key=local:123`);
      ws.on('close', (code) => resolve(code));
    });
    assert.equal(missingClose, 4404);
  } finally {
    termServer.closeAll();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('board UI embeds xterm.js terminal directly without a separate card chat textarea', () => {
  const html = readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const appJs = readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  assert.match(html, /\/vendor\/xterm\.css/);
  assert.match(html, /\/vendor\/xterm\.js/);
  assert.match(html, /\/vendor\/addon-fit\.js/);
  assert.match(appJs, /\/api\/terminal\/ws/);
  assert.match(appJs, /card-term-wrap/);
  assert.doesNotMatch(appJs, /class="field card-input"/);
});
