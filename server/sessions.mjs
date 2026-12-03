// Spawn a new managed Gemini (agy) tmux session in a configured workspace, locally or over SSH.
import { getConfig, updateConfig, DEFAULTS } from './config.mjs';
import { localPython, NO_PYTHON, SSH_OPTS, validSshTarget } from './hosts.mjs';
import { run, log, shellQuote } from './util.mjs';

export function normalizeSessionSlug(rawName) {
  const trimmed = String(rawName || '').trim();
  if (!trimmed) throw new Error('Enter a session name');
  const withoutPrefix = trimmed.replace(/^agy\//i, '');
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

export function buildSessionName(rawName, workspaceId) {
  const slug = normalizeSessionSlug(rawName);
  const wsId = String(workspaceId || '').trim().toLowerCase();
  const prefix = wsId ? `${wsId}-` : '';
  return prefix && !slug.startsWith(prefix) ? `agy/${prefix}${slug}` : `agy/${slug}`;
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
import json, os, shlex, subprocess, sys, time
req = json.loads(sys.stdin.read())
name = req["sessionName"]
cwd = os.path.expanduser(req["workspacePath"])
if not os.path.isdir(cwd):
    print(json.dumps({"ok": False, "error": f"Workspace folder not found: {cwd}"}))
    sys.exit(0)
has = subprocess.run(["tmux", "has-session", "-t", f"={name}"], capture_output=True, text=True)
if has.returncode == 0:
    print(json.dumps({"ok": False, "error": f"Session {name} already exists"}))
    sys.exit(0)
shell = os.environ.get("SHELL") or "/bin/bash"
inner = f'"$HOME/.local/bin/agy-gcloud"; exec {shlex.quote(shell)}'
cmd = f"{shlex.quote(shell)} -lic {shlex.quote(inner)}"
res = subprocess.run(["tmux", "new-session", "-d", "-s", name, "-c", cwd, cmd], capture_output=True, text=True)
if res.returncode != 0:
    err = (res.stderr or res.stdout or "Failed to start tmux session").strip()
    print(json.dumps({"ok": False, "error": err}))
    sys.exit(0)
subprocess.run(["tmux", "set-option", "-t", f"={name}:", "@agent-managed", "1"], capture_output=True)
subprocess.run(["tmux", "set-option", "-t", f"={name}:", "@agent-last-attach", str(int(time.time()))], capture_output=True)
print(json.dumps({"ok": True, "sessionName": name, "workspacePath": cwd}))
`;

async function defaultSpawnRunner(host, payload) {
  const input = JSON.stringify(payload);
  let out;
  if (host.type === 'local') {
    const py = await localPython();
    if (!py) throw new Error(NO_PYTHON);
    out = await run(py, ['-c', SPAWN_TMUX_PY], { input, timeout: 10000 });
  } else {
    if (!validSshTarget(host.ssh)) throw new Error('Invalid SSH host');
    out = await run('ssh', [...SSH_OPTS, host.ssh, 'python3', '-c', shellQuote(SPAWN_TMUX_PY)], { input, timeout: 15000 });
  }
  let parsed;
  try {
    parsed = JSON.parse(String(out || '').trim());
  } catch {
    throw new Error('Unexpected response while starting session');
  }
  if (!parsed.ok) throw new Error(parsed.error || 'Failed to start session');
  return parsed;
}

export async function addSession({ name, workspaceId, hostId } = {}, { runner = defaultSpawnRunner } = {}) {
  const cfg = getConfig();
  const ws = resolveWorkspace(workspaceId, cfg);
  const host = resolveTargetHost(hostId, cfg);
  const sessionName = buildSessionName(name, ws.id);
  const result = await runner(host, { sessionName, workspacePath: ws.path });
  updateConfig((c) => {
    c.sessions ||= structuredClone(DEFAULTS.sessions);
    c.sessions.lastWorkspace = ws.id;
    c.sessions.lastHostId = host.id;
  });
  log('started session', sessionName, 'in', ws.path, 'on', host.name);
  return {
    ok: true,
    sessionName: result.sessionName || sessionName,
    workspace: ws,
    hostId: host.id,
    hostName: host.name,
  };
}
