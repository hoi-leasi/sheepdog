// Stop any dev servers on ports 3000/3001 and start Leasi backend & frontend for a session's branch/ticket, locally or over SSH.
import path from 'node:path';
import { getConfig } from './config.mjs';
import { findAgentAndHost, listWorkspaces, runHostPython } from './sessions.mjs';
import { log } from './util.mjs';

const DEFAULT_LEASI_ROOT = '/data/leasi';
export const LEASI_SERVER_PORTS = [3000, 3001];
export const BACKEND_TMUX_SESSION = 'leasi-server-backend';
export const FRONTEND_TMUX_SESSION = 'leasi-server-frontend';

function normalizeDir(p) {
  return String(p || '').trim().replace(/\/+$/, '');
}

export function resolveLeasiRoot(agent, cfg = getConfig()) {
  const workspaces = listWorkspaces(cfg);
  const leasiWs = workspaces.find((w) => String(w.id || '').toLowerCase() === 'leasi');
  const configured = normalizeDir(leasiWs?.path || DEFAULT_LEASI_ROOT) || DEFAULT_LEASI_ROOT;
  const cwd = normalizeDir(agent?.cwd);
  if (cwd) {
    // If the agent is inside a specific worktree (e.g. /data/leasi/leasi-backend-RV-4154-...), return its parent dir.
    const base = path.posix.basename(cwd);
    if (/^leasi-(?:backend|frontend|common|project|agents|migration|mobile|operator)(?:$|-)/i.test(base)) {
      const parent = normalizeDir(path.posix.dirname(cwd));
      if (parent && parent !== '.') return parent;
    }
    if (cwd === configured || cwd.startsWith(`${configured}/`)) return configured;
  }
  return configured;
}

export function isLeasiSession(agent, cfg = getConfig()) {
  if (!agent) return false;
  const leasiRoot = resolveLeasiRoot(agent, cfg);
  const cwd = normalizeDir(agent.cwd);
  if (cwd && (cwd === leasiRoot || cwd.startsWith(`${leasiRoot}/`))) return true;
  const repo = String(agent.repo || '').trim().toLowerCase();
  if (repo === 'leasi' || repo.startsWith('leasi-')) return true;
  const sess = String(agent.tmux?.session || '').trim().toLowerCase();
  if (sess) {
    const bare = sess.replace(/^(?:agy|claude|codex|gemini|shell)\//, '');
    if (bare === 'leasi' || bare.startsWith('leasi-') || bare.includes('-leasi-')) return true;
  }
  return false;
}

export function extractBranchTarget(agent) {
  if (!agent) return null;

  // 1. Explicit ticket (e.g. RV-4154)
  const ticketMatch = String(agent.ticket || '').match(/\b([A-Z][A-Z0-9]{1,9})-(\d{2,6})\b/i);
  if (ticketMatch) {
    const prefix = ticketMatch[1].toUpperCase();
    const number = ticketMatch[2];
    return { kind: 'ticket', number, label: `${prefix}-${number}` };
  }

  // 2. RV-NNNN in branch, cwd, tmux session, or title
  const rvSources = [agent.branch, agent.cwd, agent.tmux?.session, agent.title];
  for (const src of rvSources) {
    const m = String(src || '').match(/(?:^|[^a-z0-9])rv[-_]?(\d{3,6})(?:$|[^0-9])/i);
    if (m) return { kind: 'ticket', number: m[1], label: `RV-${m[1]}` };
  }

  // 3. Session name patterns like agy/leasi-4154, agy/4154, agy/leasi-implement-4151-3, agy/implement-leasi-4150-2, agy/3864review
  const rawSess = String(agent.tmux?.session || '').trim();
  if (rawSess) {
    const bare = rawSess.replace(/^(?:agy|claude|codex|gemini|shell)\//i, '');
    const patterns = [
      /(?:^|[-_])leasi[-_](?:implement[-_])?(\d{3,6})(?=$|[-_]|review)/i,
      /(?:^|[-_])implement[-_]leasi[-_](\d{3,6})(?=$|[-_]|review)/i,
      /^(\d{3,6})(?=$|[-_]|review)/i,
    ];
    for (const re of patterns) {
      const m = bare.match(re);
      if (m) return { kind: 'ticket', number: m[1], label: m[1] };
    }
    if (/^(?:leasi[-_])?(main|master|dev|staging)$/i.test(bare)) {
      const br = bare.replace(/^leasi[-_]/i, '').toLowerCase();
      return { kind: 'branch', branch: br, label: br };
    }
  }

  // 4. Git branch on the agent
  const branch = String(agent.branch || '').trim();
  if (branch && branch !== 'HEAD') {
    return { kind: 'branch', branch, label: branch };
  }

  return null;
}

export function leasiServerInfo(agent, cfg = getConfig()) {
  if (!isLeasiSession(agent, cfg)) return null;
  const target = extractBranchTarget(agent);
  return {
    target: target?.label || null,
    canStart: !!target,
  };
}

export const START_LEASI_SERVERS_PY = `
import json, os, re, shlex, shutil, signal, subprocess, sys, time

req = json.loads(sys.stdin.read())
base_dir = os.path.expanduser(req["baseDir"])
target = req["target"]
ports = [int(p) for p in req.get("ports", [3000, 3001])]
backend_session = req.get("backendSession") or "leasi-server-backend"
frontend_session = req.get("frontendSession") or "leasi-server-frontend"

if not os.path.isdir(base_dir):
    print(json.dumps({"ok": False, "error": f"Leasi folder not found: {base_dir}"}))
    sys.exit(0)

def git_worktrees(repo_dir):
    if not os.path.isdir(repo_dir):
        return []
    try:
        out = subprocess.check_output(
            ["git", "-C", repo_dir, "worktree", "list", "--porcelain"],
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=5,
        )
    except Exception:
        return []
    items = []
    cur = {}
    for line in out.splitlines():
        if not line.strip():
            if cur.get("path"):
                items.append(cur)
            cur = {}
        elif line.startswith("worktree "):
            cur["path"] = line[9:].strip()
        elif line.startswith("branch "):
            br = line[7:].strip()
            if br.startswith("refs/heads/"):
                br = br[len("refs/heads/"):]
            cur["branch"] = br
    if cur.get("path"):
        items.append(cur)
    return items

def find_repo_dir(repo_name):
    main_dir = os.path.join(base_dir, repo_name)
    has_main = os.path.isdir(main_dir)
    kind = target.get("kind")

    if kind == "branch":
        br = (target.get("branch") or "").strip()
        if br.lower() in ("main", "master"):
            return (main_dir, True) if has_main else (None, False)
        for wt in git_worktrees(main_dir):
            wpath = wt.get("path", "")
            wbr = wt.get("branch", "")
            if wpath and os.path.isdir(wpath) and (wbr == br or wbr.endswith("/" + br)):
                return (wpath, True)
        direct = os.path.join(base_dir, f"{repo_name}-{br}")
        if os.path.isdir(direct):
            return (direct, True)
        return (main_dir if has_main else None, False)

    if kind == "ticket":
        num = str(target.get("number") or "").strip()
        pat = re.compile(rf"(?:^|[-_/])(?:rv[-_]?)?{re.escape(num)}(?:$|[-_])", re.IGNORECASE)
        matches = []
        prefix = f"{repo_name}-"
        try:
            for entry in os.listdir(base_dir):
                if not entry.startswith(prefix):
                    continue
                full = os.path.join(base_dir, entry)
                if not os.path.isdir(full):
                    continue
                rest = entry[len(prefix):]
                if pat.search(rest):
                    try:
                        mtime = os.path.getmtime(full)
                    except OSError:
                        mtime = 0
                    matches.append((mtime, full))
        except OSError:
            pass
        if matches:
            matches.sort(reverse=True)
            return (matches[0][1], True)

        for wt in git_worktrees(main_dir):
            wpath = wt.get("path", "")
            wbr = wt.get("branch", "")
            if wpath and os.path.isdir(wpath) and wbr and pat.search(wbr):
                return (wpath, True)
        return (main_dir if has_main else None, False)

    return (main_dir if has_main else None, False)

backend_dir, backend_matched = find_repo_dir("leasi-backend")
frontend_dir, frontend_matched = find_repo_dir("leasi-frontend")

if not backend_matched and not frontend_matched:
    label = target.get("label") or target.get("number") or target.get("branch") or "this branch"
    print(json.dumps({"ok": False, "error": f"No leasi-backend or leasi-frontend worktree found for {label} in {base_dir}"}))
    sys.exit(0)

if not backend_dir and not frontend_dir:
    print(json.dumps({"ok": False, "error": f"Neither leasi-backend nor leasi-frontend found in {base_dir}"}))
    sys.exit(0)

tmux_bin = shutil.which("tmux") or next(
    (p for p in ("/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux") if os.path.exists(p)),
    None,
)

# 1. Stop any previous Sheepdog-started Leasi server tmux sessions
if tmux_bin:
    for sess in (backend_session, frontend_session):
        subprocess.run([tmux_bin, "kill-session", "-t", f"={sess}"], capture_output=True)

# 2. Find and stop all processes listening on the target ports (3000 & 3001) and their dev-server trees
my_pid = os.getpid()

def listening_pids():
    pids = set()
    lsof_bin = shutil.which("lsof")
    if lsof_bin:
        for port in ports:
            try:
                res = subprocess.run(
                    [lsof_bin, "-nP", f"-tiTCP:{port}", "-sTCP:LISTEN"],
                    capture_output=True,
                    text=True,
                    timeout=5,
                )
                for line in res.stdout.splitlines():
                    s = line.strip()
                    if s.isdigit():
                        p = int(s)
                        if p > 1 and p != my_pid:
                            pids.add(p)
            except Exception:
                pass
    ss_bin = shutil.which("ss")
    if ss_bin:
        try:
            res = subprocess.run([ss_bin, "-tlnp"], capture_output=True, text=True, timeout=5)
            port_re = re.compile(r":(" + "|".join(str(p) for p in ports) + r")\\b")
            for line in res.stdout.splitlines():
                cols = line.split()
                if len(cols) < 4 or not port_re.search(cols[3]):
                    continue
                for m in re.finditer(r"pid=(\\d+)", line):
                    p = int(m.group(1))
                    if p > 1 and p != my_pid:
                        pids.add(p)
        except Exception:
            pass
    return pids

def proc_table():
    procs = {}
    children = {}
    try:
        res = subprocess.run(["ps", "-eo", "pid=,ppid=,comm=,args="], capture_output=True, text=True, timeout=5)
        for line in res.stdout.splitlines():
            parts = line.strip().split(None, 3)
            if len(parts) < 3 or not parts[0].isdigit() or not parts[1].isdigit():
                continue
            pid, ppid = int(parts[0]), int(parts[1])
            comm = parts[2]
            args = parts[3] if len(parts) > 3 else comm
            procs[pid] = (ppid, comm, args)
            children.setdefault(ppid, []).append(pid)
    except Exception:
        pass
    return procs, children

PROTECTED_COMMS = {"bash", "zsh", "fish", "tmux", "tmux:", "sshd", "systemd", "init", "launchd", "login"}
DEV_ARG_TOKENS = ("ts-node", "nodemon", "next dev", "next start", "next-server", "concurrently", "i18nexus", "npm", "leasi-backend", "leasi-frontend")

def is_dev_wrapper(comm, args):
    c = os.path.basename(comm or "").lower()
    if c in PROTECTED_COMMS:
        return False
    if c in ("npm", "nodemon", "concurrently", "next", "next-server", "ts-node", "i18nexus", "pnpm", "yarn"):
        return True
    if c in ("node", "sh", "dash"):
        a = (args or "").lower()
        return any(tok in a for tok in DEV_ARG_TOKENS)
    return False

def expand_dev_tree(seed_pids):
    if not seed_pids:
        return set()
    procs, children = proc_table()
    protected_pids = {1, my_pid}
    anc = my_pid
    while anc in procs:
        ppid = procs[anc][0]
        if ppid <= 1 or ppid in protected_pids:
            break
        protected_pids.add(ppid)
        anc = ppid

    roots = set()
    for pid in seed_pids:
        if pid in protected_pids:
            continue
        cur = pid
        while cur in procs:
            ppid, comm, args = procs[cur]
            if ppid in protected_pids or ppid not in procs:
                break
            p_ppid, p_comm, p_args = procs[ppid]
            if is_dev_wrapper(p_comm, p_args):
                cur = ppid
            else:
                break
        roots.add(cur)

    victim_pids = {p for p in seed_pids if p not in protected_pids}
    stack = list(roots)
    while stack:
        p = stack.pop()
        if p in protected_pids:
            continue
        victim_pids.add(p)
        for ch in children.get(p, []):
            if ch not in victim_pids and ch not in protected_pids:
                stack.append(ch)
    return victim_pids

stopped_pids = set()
initial_listeners = listening_pids()
if initial_listeners:
    targets = expand_dev_tree(initial_listeners)
    for p in targets:
        try:
            os.kill(p, signal.SIGTERM)
            stopped_pids.add(p)
        except OSError:
            pass
    deadline = time.time() + 4.0
    while time.time() < deadline:
        if not listening_pids():
            break
        time.sleep(0.2)
    remaining = listening_pids()
    if remaining:
        for p in expand_dev_tree(remaining):
            try:
                os.kill(p, signal.SIGKILL)
                stopped_pids.add(p)
            except OSError:
                pass
        deadline = time.time() + 2.0
        while time.time() < deadline:
            if not listening_pids():
                break
            time.sleep(0.2)

still_busy = listening_pids()
if still_busy:
    print(json.dumps({"ok": False, "error": f"Ports {ports} are still in use by PID(s) {sorted(still_busy)}"}))
    sys.exit(0)

# 3. Start backend and frontend dev servers
shell = os.environ.get("SHELL") or "/bin/bash"

def start_server(work_dir, session_name, log_name):
    inner = (
        'export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"; '
        'if ! command -v npm >/dev/null 2>&1 && [ -s "$HOME/.nvm/nvm.sh" ]; then . "$HOME/.nvm/nvm.sh"; fi; '
        'npm run dev; '
        'echo "[server exited with code $?]"; '
        f'exec {shlex.quote(shell)}'
    )
    if tmux_bin:
        cmd = f"{shlex.quote(shell)} -lic {shlex.quote(inner)}"
        res = subprocess.run(
            [tmux_bin, "new-session", "-d", "-x", "140", "-y", "40", "-s", session_name, "-c", work_dir, cmd],
            capture_output=True,
            text=True,
        )
        if res.returncode != 0:
            err = (res.stderr or res.stdout or f"Failed to start {session_name}").strip()
            raise RuntimeError(err)
        return {"dir": work_dir, "session": session_name}
    else:
        log_path = f"/tmp/{log_name}.log"
        with open(log_path, "ab") as lf:
            proc = subprocess.Popen(
                [shell, "-lic", 'export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"; if ! command -v npm >/dev/null 2>&1 && [ -s "$HOME/.nvm/nvm.sh" ]; then . "$HOME/.nvm/nvm.sh"; fi; exec npm run dev'],
                cwd=work_dir,
                stdin=subprocess.DEVNULL,
                stdout=lf,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        return {"dir": work_dir, "pid": proc.pid, "log": log_path}

result = {
    "ok": True,
    "target": target.get("label") or target.get("number") or target.get("branch"),
    "stoppedPids": len(stopped_pids),
    "backend": None,
    "frontend": None,
}

try:
    if backend_dir:
        info = start_server(backend_dir, backend_session, "leasi-server-backend")
        info["matched"] = backend_matched
        result["backend"] = info
    if frontend_dir:
        info = start_server(frontend_dir, frontend_session, "leasi-server-frontend")
        info["matched"] = frontend_matched
        result["frontend"] = info
except Exception as e:
    print(json.dumps({"ok": False, "error": str(e)}))
    sys.exit(0)

print(json.dumps(result))
`;

const defaultStartRunner = (host, payload) => runHostPython(host, START_LEASI_SERVERS_PY, payload, 25000);

export async function startLeasiServers({ key } = {}, { runner = defaultStartRunner } = {}) {
  const cfg = getConfig();
  const { agent, host } = findAgentAndHost(key, cfg);
  if (!isLeasiSession(agent, cfg)) {
    throw new Error('This session is not a Leasi workspace session');
  }
  const target = extractBranchTarget(agent);
  if (!target) {
    throw new Error('Could not detect a Leasi branch or ticket number for this session');
  }
  const baseDir = resolveLeasiRoot(agent, cfg);
  const res = await runner(host, {
    baseDir,
    target,
    ports: LEASI_SERVER_PORTS,
    backendSession: BACKEND_TMUX_SESSION,
    frontendSession: FRONTEND_TMUX_SESSION,
  });
  log(
    'started Leasi servers for',
    target.label,
    'on',
    host.name,
    'backend:',
    res.backend?.dir || 'none',
    'frontend:',
    res.frontend?.dir || 'none',
  );
  return {
    ok: true,
    target: res.target || target.label,
    hostId: host.id,
    hostName: host.name,
    stoppedPids: res.stoppedPids || 0,
    backend: res.backend || null,
    frontend: res.frontend || null,
  };
}
