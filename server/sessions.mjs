// Spawn and manage Sheepdog-owned tmux terminal sessions in configured workspaces, locally or over SSH.
import { getConfig, updateConfig, DEFAULTS } from './config.mjs';
import { hostState, localPython, NO_PYTHON, SSH_OPTS, validSshTarget } from './hosts.mjs';
import { run, log, shellQuote } from './util.mjs';

export const SESSION_KINDS = ['agy', 'claude', 'codex', 'gemini', 'shell'];

export function normalizeKind(rawKind) {
  const k = String(rawKind || 'gemini').trim().toLowerCase();
  return SESSION_KINDS.includes(k) ? k : 'gemini';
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
import json, os, shutil, subprocess, sys
req = json.loads(sys.stdin.read())
name = req["sessionName"]
tmux_bin = shutil.which("tmux") or next((p for p in ("/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux") if os.path.exists(p)), None)
if not tmux_bin:
    print(json.dumps({"ok": False, "error": "tmux is not installed"}))
    sys.exit(0)
res = subprocess.run([tmux_bin, "kill-session", "-t", f"={name}"], capture_output=True, text=True)
if res.returncode != 0:
    err = (res.stderr or res.stdout or f"Could not stop session {name}").strip()
    print(json.dumps({"ok": False, "error": err}))
    sys.exit(0)
print(json.dumps({"ok": True, "sessionName": name}))
`;

async function runHostPython(host, script, payload, timeoutMs = 15000) {
  const input = JSON.stringify(payload);
  let out;
  if (host.type === 'local') {
    const py = await localPython();
    if (!py) throw new Error(NO_PYTHON);
    out = await run(py, ['-c', script], { input, timeout: Math.min(timeoutMs, 10000) });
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
  const sessionKind = normalizeKind(kind || cfg.sessions?.lastKind || 'gemini');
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

function findAgentAndHost(key, cfg = getConfig()) {
  const idx = String(key || '').lastIndexOf(':');
  if (idx <= 0) throw new Error('Invalid session key');
  const hostId = key.slice(0, idx);
  const pid = Number(key.slice(idx + 1));
  if (!hostId || !pid) throw new Error('Invalid session key');
  const hs = hostState.get(hostId);
  const agent = hs?.agents?.find((a) => a.pid === pid);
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

export async function killSession({ key } = {}, { runner = defaultKillRunner } = {}) {
  const cfg = getConfig();
  const { agent, host } = findAgentAndHost(key, cfg);
  const sessionName = agent.tmux?.session;
  if (!sessionName) throw new Error('This session is not running in a Sheepdog-managed terminal');
  const result = await runner(host, { sessionName });
  log('stopped session', sessionName, 'on', host.name);
  return {
    ok: true,
    sessionName: result.sessionName || sessionName,
    hostId: host.id,
    hostName: host.name,
  };
}
