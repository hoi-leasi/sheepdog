// Live interactive PTY terminal relay over WebSocket for Sheepdog-managed tmux sessions (local and SSH).
import os from 'node:os';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { getConfig } from './config.mjs';
import { hostState, localPython, NO_PYTHON, validSshTarget } from './hosts.mjs';
import { log, shellQuote } from './util.mjs';

const BRIDGE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pty-bridge.py');
const TMUX_BIN = ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux'].find((p) => existsSync(p)) || 'tmux';

export const SSH_PTY_OPTS = [
  '-tt',
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=6',
  '-o', 'StrictHostKeyChecking=accept-new',
  '-o', 'RemoteCommand=none',
  '-o', 'ControlMaster=auto',
  '-o', `ControlPath=${os.tmpdir()}/sheepdog-%r@%h:%p`,
  '-o', 'ControlPersist=10m',
];

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function resolveTmuxTarget(key, cfg = getConfig(), hostsMap = hostState) {
  const idx = String(key || '').lastIndexOf(':');
  if (idx <= 0) return null;
  const hostId = key.slice(0, idx);
  const pid = Number(key.slice(idx + 1));
  if (!hostId || !pid) return null;
  const hs = hostsMap.get(hostId);
  const agent = hs?.agents?.find((a) => a.pid === pid);
  const host = (cfg.hosts || []).find((h) => h.id === hostId);
  if (!agent || !host || !agent.tmux?.session) return null;
  return { agent, host, tmux: agent.tmux };
}

export function buildAttachCommand(host, tmux, tmuxBin = TMUX_BIN) {
  const session = String(tmux?.session || '').trim();
  if (!session) throw new Error('Missing tmux session name');
  const socket = tmux?.socket ? String(tmux.socket).trim() : '';
  const pane = /^%\d+$/.test(String(tmux?.pane || '')) ? String(tmux.pane) : '';

  if (host.type === 'local') {
    const args = [];
    if (socket) args.push('-S', socket);
    if (pane) args.push('select-window', '-t', pane, ';', 'select-pane', '-t', pane, ';');
    args.push('attach-session', '-t', `=${session}`);
    return [tmuxBin, ...args];
  }

  if (!validSshTarget(host.ssh)) throw new Error('Invalid SSH host');
  const parts = ['PATH="/opt/homebrew/bin:/usr/local/bin:$PATH" exec tmux'];
  if (socket) parts.push('-S', shellQuote(socket));
  if (pane) parts.push('select-window', '-t', shellQuote(pane), '\\;', 'select-pane', '-t', shellQuote(pane), '\\;');
  parts.push('attach-session', '-t', shellQuote(`=${session}`));
  return ['ssh', ...SSH_PTY_OPTS, host.ssh, parts.join(' ')];
}

export function attachTerminalServer(httpServer, { isAllowed, resolveTarget = resolveTmuxTarget, getPython = localPython } = {}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const active = new Set();

  httpServer.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }
    if (url.pathname !== '/api/terminal/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    if (isAllowed && !isAllowed(req)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, url);
    });
  });

  wss.on('connection', async (ws, _req, url) => {
    const key = url.searchParams.get('key') || '';
    const cols = clampInt(url.searchParams.get('cols'), 20, 400, 100);
    const rows = clampInt(url.searchParams.get('rows'), 4, 120, 28);

    if (!/^[\w.-]+:\d+$/.test(key)) {
      ws.close(4400, 'Invalid session key');
      return;
    }

    const target = resolveTarget(key);
    if (!target) {
      ws.close(4404, 'No tmux terminal found for this session');
      return;
    }

    let py;
    try {
      py = await getPython();
    } catch (e) {
      ws.close(4500, e.message || NO_PYTHON);
      return;
    }
    if (!py) {
      ws.close(4500, NO_PYTHON);
      return;
    }

    let cmd;
    try {
      cmd = buildAttachCommand(target.host, target.tmux);
    } catch (e) {
      ws.close(4400, e.message || 'Invalid terminal target');
      return;
    }

    const child = spawn(py, [BRIDGE, String(cols), String(rows), ...cmd], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
    });
    active.add(child);

    const decoder = new StringDecoder('utf8');
    let errText = '';
    let closed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      active.delete(child);
      try { child.stdin.end(); } catch {}
      setTimeout(() => {
        if (!child.killed && child.exitCode === null) {
          try { child.kill('SIGTERM'); } catch {}
        }
      }, 400).unref?.();
    };

    child.stdout.on('data', (chunk) => {
      if (ws.readyState !== 1) return;
      const text = decoder.write(chunk);
      if (text) ws.send(text);
    });

    child.stderr.on('data', (chunk) => {
      errText += chunk.toString('utf8');
      if (errText.length > 2000) errText = errText.slice(-2000);
    });

    child.on('error', (err) => {
      log('pty bridge error:', key, err.message);
      cleanup();
      if (ws.readyState === 1) ws.close(4500, err.message.slice(0, 120));
    });

    child.on('exit', (code) => {
      const tail = decoder.end();
      if (tail && ws.readyState === 1) ws.send(tail);
      cleanup();
      if (ws.readyState === 1) {
        const msg = errText.trim().split('\n').pop() || '';
        ws.close(code === 0 ? 1000 : 4500, msg.slice(0, 120));
      }
    });

    ws.on('message', (raw) => {
      if (closed || !child.stdin.writable) return;
      let msg;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg.type === 'input' && typeof msg.data === 'string' && msg.data.length) {
        try {
          child.stdin.write(`${JSON.stringify({ t: 'i', d: msg.data })}\n`);
        } catch {}
      } else if (msg.type === 'resize') {
        const c = clampInt(msg.cols, 20, 400, cols);
        const r = clampInt(msg.rows, 4, 120, rows);
        try {
          child.stdin.write(`${JSON.stringify({ t: 'r', c, r })}\n`);
        } catch {}
      }
    });

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  const closeAll = () => {
    for (const child of active) {
      try { child.kill('SIGTERM'); } catch {}
    }
    active.clear();
    wss.close();
  };

  return { wss, closeAll };
}
