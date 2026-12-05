// Spawn and manage Sheepdog-owned tmux terminal sessions in configured workspaces, locally or over SSH.
import crypto from 'node:crypto';
import { getConfig, updateConfig, DEFAULTS, getState, saveStateSoon } from './config.mjs';
import { hostState, localPython, NO_PYTHON, SSH_OPTS, validSshTarget } from './hosts.mjs';
import { run, log, shellQuote } from './util.mjs';

export const SESSION_KINDS = ['agy', 'claude', 'codex', 'gemini', 'shell'];
const MAX_SESSION_HISTORY = 100;
const STOP_TOMBSTONE_MS = 10000;
const recentlyStopped = new Map();

export function normalizeKind(rawKind) {
  const k = String(rawKind || 'agy').trim().toLowerCase();
  return SESSION_KINDS.includes(k) ? k : 'agy';
}

export function normalizeSessionSlug(rawName) {
  const trimmed = String(rawName || '').trim();
  if (!trimmed) throw new Error('Enter a session name');
  const withoutPrefix = trimmed.replace(/^(?:agy|claude|codex|gemini|shell)\//i, '');
  const slug = withoutPrefix
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 60)
    .replace(/[-_]+$/g, '');
  if (!slug) throw new Error('Use letters or numbers in the session name');
  return slug;
}

export function buildSessionName(rawName, workspaceId, kind = 'agy') {
  const k = normalizeKind(kind);
  const slug = normalizeSessionSlug(rawName);
  const wsId = String(workspaceId || '').trim().toLowerCase();
  const prefix = wsId ? `${wsId}-` : '';
  return prefix && !slug.startsWith(prefix) ? `${k}/${prefix}${slug}` : `${k}/${slug}`;
}

export function listWorkspaces(cfg = getConfig()) {
  const list = cfg.sessions?.workspaces;
  return Array.isArray(list) && list.length ? list : DEFAULTS.sessions.workspaces;
}

export function resolveWorkspace(workspaceId, cfg = getConfig()) {
  const list = listWorkspaces(cfg);
  const id = String(workspaceId || cfg.sessions?.lastWorkspace || list[0]?.id || '').trim();
  const ws = list.find((w) => w.id === id);
  if (!ws || !ws.path) throw new Error('Unknown workspace');
  return ws;
}

export function resolveTargetHost(hostId, cfg = getConfig(), platform = process.platform) {
  const enabled = (cfg.hosts || []).filter((h) => h.enabled);
  if (!enabled.length) throw new Error('No enabled host available');
  const requested = String(hostId || '').trim();
  if (requested) {
    const found = enabled.find((h) => h.id === requested);
    if (!found) throw new Error('Selected host is not enabled');
    return found;
  }
  const remembered = String(cfg.sessions?.lastHostId || '').trim();
  if (remembered) {
    const found = enabled.find((h) => h.id === remembered);
    if (found) return found;
  }
  if (platform === 'darwin') {
    const sshHost = enabled.find((h) => h.type === 'ssh');
    if (sshHost) return sshHost;
  }
  return enabled[0];
}

export const SPAWN_TMUX_PY = `
import json, os, shlex, shutil, signal, subprocess, sys, time
req = json.loads(sys.stdin.read())
base_name = req["sessionName"]
kind = (req.get("kind") or "agy").strip().lower()
resume_id = (req.get("resumeId") or "").strip()
prompt = (req.get("prompt") or "").strip()
replace_pid = int(req.get("replacePid") or 0)
unique = bool(req.get("unique"))
cwd = os.path.expanduser(req["workspacePath"])
if not os.path.isdir(cwd):
    print(json.dumps({"ok": False, "error": f"Workspace folder not found: {cwd}"}))
    sys.exit(0)
tmux_bin = shutil.which("tmux") or next((p for p in ("/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux") if os.path.exists(p)), None)
if not tmux_bin:
    print(json.dumps({"ok": False, "error": "tmux is not installed on this machine. Install tmux so Sheepdog can manage terminal sessions."}))
    sys.exit(0)

name = base_name
if unique:
    n = 2
    while subprocess.run([tmux_bin, "has-session", "-t", f"={name}"], capture_output=True, text=True).returncode == 0:
        name = f"{base_name}-{n}"
        n += 1
else:
    has = subprocess.run([tmux_bin, "has-session", "-t", f"={name}"], capture_output=True, text=True)
    if has.returncode == 0:
        print(json.dumps({"ok": False, "error": f"Session {name} already exists"}))
        sys.exit(0)

shell = os.environ.get("SHELL") or "/bin/bash"
if kind == "shell":
    inner = f"exec {shlex.quote(shell)} -l"
else:
    if kind == "agy":
        gcloud_bin = os.path.expanduser("~/.local/bin/agy-gcloud")
        prog = '"$HOME/.local/bin/agy-gcloud"' if os.path.exists(gcloud_bin) else "agy"
    elif kind in ("claude", "codex", "gemini"):
        prog = kind
    else:
        prog = "agy"

    args = []
    if resume_id:
        if kind == "codex":
            args = ["resume", shlex.quote(resume_id)]
        else:
            args = ["--resume", shlex.quote(resume_id)]
    elif prompt:
        if kind == "agy":
            args = ["--prompt-interactive", shlex.quote(prompt)]
        elif kind == "gemini":
            args = ["-i", shlex.quote(prompt)]
        else:
            args = [shlex.quote(prompt)]
    launch = f"{prog} {' '.join(args)}".strip()
    if resume_id:
        # If resuming fails immediately (e.g. empty/unwritten session), fall back to a fresh interactive session
        inner = f'export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"; {launch} || {prog}; exec {shlex.quote(shell)}'
    else:
        inner = f'export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"; {launch}; exec {shlex.quote(shell)}'

cmd = f"{shlex.quote(shell)} -lic {shlex.quote(inner)}"
res = subprocess.run(
    [tmux_bin, "new-session", "-d", "-x", "140", "-y", "40", "-s", name, "-c", cwd, cmd],
    capture_output=True,
    text=True,
)
if res.returncode != 0:
    err = (res.stderr or res.stdout or "Failed to start tmux session").strip()
    print(json.dumps({"ok": False, "error": err}))
    sys.exit(0)
subprocess.run([tmux_bin, "set-option", "-t", f"={name}:", "@agent-managed", "1"], capture_output=True)
subprocess.run([tmux_bin, "set-option", "-t", f"={name}:", "@sheepdog-managed", "1"], capture_output=True)
subprocess.run([tmux_bin, "set-option", "-t", f"={name}:", "@sheepdog-kind", kind], capture_output=True)
subprocess.run([tmux_bin, "set-option", "-t", f"={name}:", "@agent-last-attach", str(int(time.time()))], capture_output=True)
if replace_pid > 1 and replace_pid != os.getpid():
    try:
        os.kill(replace_pid, signal.SIGTERM)
    except OSError:
        pass
print(json.dumps({"ok": True, "sessionName": name, "workspacePath": cwd, "kind": kind}))
`;

export const KILL_TMUX_PY = `
import json, os, shutil, signal, subprocess, sys, time
req = json.loads(sys.stdin.read())
name = (req.get("sessionName") or "").strip()
pid = int(req.get("pid") or 0)
tmux_stopped = False
pid_stopped = False

if name:
    tmux_bin = shutil.which("tmux") or next((p for p in ("/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux") if os.path.exists(p)), None)
    if tmux_bin:
        res = subprocess.run([tmux_bin, "kill-session", "-t", f"={name}"], capture_output=True, text=True)
        if res.returncode == 0:
            tmux_stopped = True
        else:
            err = (res.stderr or res.stdout or "").strip()
            low = err.lower()
            if "can't find session" in low or "no server running" in low or "no current client" in low:
                tmux_stopped = True
            elif not pid:
                print(json.dumps({"ok": False, "error": err or f"Could not stop session {name}"}))
                sys.exit(0)
    elif not pid:
        print(json.dumps({"ok": False, "error": "tmux is not installed"}))
        sys.exit(0)

if pid > 1 and pid != os.getpid():
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        pid_stopped = True
    except PermissionError:
        if not tmux_stopped:
            print(json.dumps({"ok": False, "error": f"Permission denied stopping process {pid}"}))
            sys.exit(0)
    else:
        try:
            os.kill(pid, signal.SIGTERM)
        except ProcessLookupError:
            pid_stopped = True
        except PermissionError:
            if not tmux_stopped:
                print(json.dumps({"ok": False, "error": f"Permission denied stopping process {pid}"}))
                sys.exit(0)
        else:
            for _ in range(15):
                time.sleep(0.1)
                try:
                    os.kill(pid, 0)
                except ProcessLookupError:
                    pid_stopped = True
                    break
            if not pid_stopped:
                try:
                    os.kill(pid, signal.SIGKILL)
                    pid_stopped = True
                except ProcessLookupError:
                    pid_stopped = True
                except PermissionError:
                    if not tmux_stopped:
                        print(json.dumps({"ok": False, "error": f"Permission denied stopping process {pid}"}))
                        sys.exit(0)

print(json.dumps({"ok": True, "sessionName": name or None, "pid": pid or None, "tmuxStopped": tmux_stopped, "pidStopped": pid_stopped}))
`;
export const STOP_SESSION_PY = KILL_TMUX_PY;

export async function runHostPython(host, script, payload, timeoutMs = 15000) {
  const input = JSON.stringify(payload);
  let out;
  if (host.type === 'local') {
    const py = await localPython();
    if (!py) throw new Error(NO_PYTHON);
    out = await run(py, ['-c', script], { input, timeout: timeoutMs });
  } else {
    if (!validSshTarget(host.ssh)) throw new Error('Invalid SSH host');
    out = await run('ssh', [...SSH_OPTS, host.ssh, 'python3', '-c', shellQuote(script)], { input, timeout: timeoutMs });
  }
  let parsed;
  try {
    parsed = JSON.parse(String(out || '').trim());
  } catch {
    throw new Error('Unexpected response from host');
  }
  if (!parsed.ok) throw new Error(parsed.error || 'Operation failed');
  return parsed;
}

const defaultSpawnRunner = (host, payload) => runHostPython(host, SPAWN_TMUX_PY, payload, 15000);
const defaultKillRunner = (host, payload) => runHostPython(host, KILL_TMUX_PY, payload, 10000);

export async function addSession({ name, workspaceId, hostId, kind, prompt } = {}, { runner = defaultSpawnRunner } = {}) {
  const cfg = getConfig();
  const ws = resolveWorkspace(workspaceId, cfg);
  const host = resolveTargetHost(hostId, cfg);
  const sessionKind = normalizeKind(kind || cfg.sessions?.lastKind || 'agy');
  const sessionName = buildSessionName(name, ws.id, sessionKind);
  const result = await runner(host, {
    sessionName,
    workspacePath: ws.path,
    kind: sessionKind,
    prompt: String(prompt || '').trim(),
  });
  updateConfig((c) => {
    c.sessions ||= structuredClone(DEFAULTS.sessions);
    c.sessions.lastWorkspace = ws.id;
    c.sessions.lastHostId = host.id;
    c.sessions.lastKind = sessionKind;
  });
  log('started session', result.sessionName || sessionName, `(${sessionKind})`, 'in', ws.path, 'on', host.name);
  return {
    ok: true,
    sessionName: result.sessionName || sessionName,
    kind: sessionKind,
    workspace: ws,
    hostId: host.id,
    hostName: host.name,
  };
}

function purgeExpiredTombstones(now = Date.now()) {
  for (const [k, exp] of recentlyStopped) {
    if (exp <= now) recentlyStopped.delete(k);
  }
}

function markRecentlyStopped(hostId, agent, ttlMs = STOP_TOMBSTONE_MS) {
  const exp = Date.now() + ttlMs;
  if (agent.pid) recentlyStopped.set(`${hostId}:pid:${agent.pid}`, exp);
  if (agent.tmux?.session) recentlyStopped.set(`${hostId}:tmux:${agent.tmux.session}`, exp);
  if (agent.sessionId && !agent.pid) recentlyStopped.set(`${hostId}:sid:${agent.sessionId}`, exp);
}

function clearRecentlyStopped(hostId, { sessionName, sessionId } = {}) {
  if (sessionName) recentlyStopped.delete(`${hostId}:tmux:${sessionName}`);
  if (sessionId) recentlyStopped.delete(`${hostId}:sid:${sessionId}`);
}

export function isRecentlyStopped(hostId, agent) {
  purgeExpiredTombstones();
  if (!agent) return false;
  if (agent.pid && recentlyStopped.has(`${hostId}:pid:${agent.pid}`)) return true;
  if (agent.tmux?.session && recentlyStopped.has(`${hostId}:tmux:${agent.tmux.session}`)) return true;
  if (agent.sessionId && !agent.pid && recentlyStopped.has(`${hostId}:sid:${agent.sessionId}`)) return true;
  return false;
}

export function listSessionHistory() {
  const st = getState();
  const list = Array.isArray(st.sessionHistory) ? st.sessionHistory : [];
  return list.map((e) => ({ ...e }));
}

export function recordSessionHistory(entry) {
  const st = getState();
  const list = Array.isArray(st.sessionHistory) ? st.sessionHistory : (st.sessionHistory = []);
  const item = {
    id: entry.id || crypto.randomUUID(),
    hostId: entry.hostId,
    hostName: entry.hostName || entry.hostId,
    kind: normalizeKind(entry.kind || 'agy'),
    sessionName: entry.sessionName || null,
    sessionId: entry.sessionId || null,
    cwd: entry.cwd || null,
    repo: entry.repo || null,
    branch: entry.branch || null,
    ticket: entry.ticket || null,
    title: entry.title || null,
    prompt: entry.prompt || null,
    lane: entry.lane || null,
    tokens: entry.tokens ?? null,
    contextPct: entry.contextPct ?? null,
    stoppedAt: entry.stoppedAt || Date.now(),
  };
  st.sessionHistory = [
    item,
    ...list.filter((e) => {
      if (item.sessionId && e.sessionId) return !(e.hostId === item.hostId && e.sessionId === item.sessionId);
      if (item.sessionName && e.sessionName && !item.sessionId && !e.sessionId) {
        return !(e.hostId === item.hostId && e.sessionName === item.sessionName);
      }
      return true;
    }),
  ].slice(0, MAX_SESSION_HISTORY);
  saveStateSoon();
  return { ...item };
}

export function removeSessionHistory(id) {
  const target = String(id || '').trim();
  if (!target) throw new Error('Missing history session id');
  const st = getState();
  const list = Array.isArray(st.sessionHistory) ? st.sessionHistory : [];
  const next = list.filter((e) => e.id !== target);
  const removed = next.length !== list.length;
  st.sessionHistory = next;
  if (removed) saveStateSoon();
  return { ok: true, removed };
}

export function clearSessionHistory() {
  const st = getState();
  st.sessionHistory = [];
  saveStateSoon();
  return { ok: true };
}

export function findAgentAndHost(key, cfg = getConfig()) {
  const idx = String(key || '').lastIndexOf(':');
  if (idx <= 0) throw new Error('Invalid session key');
  const hostId = key.slice(0, idx);
  const ident = key.slice(idx + 1).trim();
  if (!hostId || !ident) throw new Error('Invalid session key');
  const hs = hostState.get(hostId);
  const pid = /^\d+$/.test(ident) ? Number(ident) : 0;
  const agent = hs?.agents?.find((a) => (pid ? a.pid === pid : a.sessionId === ident));
  const host = (cfg.hosts || []).find((h) => h.id === hostId);
  if (!agent || !host) throw new Error('Session not found');
  return { agent, host };
}

export async function manageSession({ key, killOld = true } = {}, { runner = defaultSpawnRunner } = {}) {
  const cfg = getConfig();
  const { agent, host } = findAgentAndHost(key, cfg);
  if (agent.tmux?.pane) {
    return {
      ok: true,
      alreadyManaged: true,
      sessionName: agent.tmux.session,
      hostId: host.id,
      hostName: host.name,
    };
  }
  const kind = normalizeKind(agent.kind || 'agy');
  const rawName = agent.ticket || agent.title || agent.repo || `${kind}-${agent.pid}`;
  const sessionName = buildSessionName(rawName, '', kind);
  const workspacePath = agent.cwd || '~';
  const result = await runner(host, {
    sessionName,
    workspacePath,
    kind,
    resumeId: agent.sessionId || '',
    replacePid: killOld ? agent.pid : 0,
    unique: true,
  });
  log('adopted session', key, '-> tmux', result.sessionName || sessionName, 'on', host.name);
  return {
    ok: true,
    sessionName: result.sessionName || sessionName,
    kind,
    hostId: host.id,
    hostName: host.name,
  };
}

export async function killSession({ key, lane } = {}, { runner = defaultKillRunner } = {}) {
  const cfg = getConfig();
  const { agent, host } = findAgentAndHost(key, cfg);
  const sessionName = agent.tmux?.session || '';
  const pid = Number(agent.pid) || 0;
  let result = null;
  if (sessionName || pid) {
    result = await runner(host, { sessionName, pid });
  }
  const historyEntry = recordSessionHistory({
    hostId: host.id,
    hostName: host.name,
    kind: agent.kind || 'agy',
    sessionName: sessionName || null,
    sessionId: agent.sessionId || null,
    cwd: agent.cwd || null,
    repo: agent.repo || null,
    branch: agent.branch || null,
    ticket: agent.ticket || null,
    title: agent.title || null,
    prompt: agent.prompt || null,
    lane: lane || agent.lane || null,
    tokens: agent.tokens ?? null,
    contextPct: agent.contextPct ?? null,
  });
  markRecentlyStopped(host.id, agent);
  const hs = hostState.get(host.id);
  if (hs && Array.isArray(hs.agents)) {
    hs.agents = hs.agents.filter((a) => a !== agent && !(pid && a.pid === pid) && !(sessionName && a.tmux?.session === sessionName));
  }
  log('stopped & removed session', sessionName || (pid ? `pid ${pid}` : agent.sessionId || key), 'on', host.name);
  return {
    ok: true,
    sessionName: result?.sessionName || sessionName || null,
    pid: pid || null,
    hostId: host.id,
    hostName: host.name,
    historyEntry,
  };
}

export async function resumeSession({ id } = {}, { runner = defaultSpawnRunner } = {}) {
  const targetId = String(id || '').trim();
  if (!targetId) throw new Error('Missing history session id');
  const st = getState();
  const list = Array.isArray(st.sessionHistory) ? st.sessionHistory : [];
  const entry = list.find((e) => e.id === targetId);
  if (!entry) throw new Error('Session not found in history');

  const cfg = getConfig();
  const host = (cfg.hosts || []).find((h) => h.id === entry.hostId && h.enabled);
  if (!host) throw new Error(`Host "${entry.hostName || entry.hostId}" is not available or disabled`);

  const kind = normalizeKind(entry.kind || 'agy');
  const rawName = entry.sessionName || entry.ticket || entry.title || entry.repo || kind;
  const sessionName = entry.sessionName || buildSessionName(rawName, '', kind);
  const workspacePath = entry.cwd || '~';

  const result = await runner(host, {
    sessionName,
    workspacePath,
    kind,
    resumeId: entry.sessionId || '',
    unique: true,
  });

  const finalName = result.sessionName || sessionName;
  clearRecentlyStopped(host.id, { sessionName: finalName, sessionId: entry.sessionId });

  if (entry.lane && entry.sessionId) {
    const map = (st.agentLanes ||= {});
    const laneRec = { lane: entry.lane, at: Date.now() / 1000, by: 'user', sig: null, prompt: entry.prompt || null };
    map[`${host.id}:${entry.sessionId}`] = laneRec;
    map[`${host.id}:sid:${entry.sessionId}`] = laneRec;
  }

  st.sessionHistory = list.filter((e) => e.id !== targetId);
  saveStateSoon();

  log('resumed session', finalName, `(${kind})`, 'in', workspacePath, 'on', host.name);
  return {
    ok: true,
    sessionName: finalName,
    kind,
    hostId: host.id,
    hostName: host.name,
    resumedFromId: targetId,
  };
}
