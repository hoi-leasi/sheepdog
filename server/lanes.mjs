// Lanes: configurable workflow buckets (default: planning, implementing, review, misc).
// Sessions can be moved manually from the board UI or moved by the sessions themselves
// (via POST /api/lanes/move, `sheepdog lane <name>`, ~/.cache/sheepdog/lanes.json, .sheepdog-lane,
// or [sheepdog:lane=<name>] markers in terminal output / prompts).
import { getConfig, updateConfig, getState, saveStateSoon } from './config.mjs';
import { hostState } from './hosts.mjs';

export const DEFAULT_LANES = ['planning', 'implementing', 'review', 'misc'];

export const normLane = (name) => String(name || '').trim().toLowerCase();

export function validLaneName(name) {
  if (typeof name !== 'string') return null;
  const t = name.trim();
  const low = t.toLowerCase();
  if (!t || t.length > 40 || low === 'all' || !/^[\p{L}\p{N} _./-]+$/u.test(t)) return null;
  return t;
}

export function getLanes(c = getConfig()) {
  const list = c?.board?.lanes;
  return Array.isArray(list) && list.length ? list : DEFAULT_LANES;
}

export function matchLane(name, lanes = getLanes()) {
  const want = normLane(name);
  if (!want) return null;
  return lanes.find((l) => normLane(l) === want) || null;
}

export function defaultLane(lanes = getLanes()) {
  return matchLane('misc', lanes) || lanes.at(-1) || lanes[0] || 'misc';
}

export function addLane(name) {
  const clean = validLaneName(name);
  if (!clean) throw new Error('Invalid lane name (use 1–40 letters, numbers, spaces, hyphens or underscores, not "all")');
  const current = getLanes();
  const existing = matchLane(clean, current);
  if (existing) return current;
  if (current.length >= 20) throw new Error('Maximum of 20 lanes reached');
  const next = [...current, clean];
  updateConfig((c) => { c.board.lanes = next; });
  return getLanes();
}

export function removeLane(name) {
  const current = getLanes();
  const target = matchLane(name, current);
  if (!target) throw new Error(`Lane "${name}" not found`);
  if (current.length <= 1) throw new Error('Keep at least one lane');
  const next = current.filter((l) => normLane(l) !== normLane(target));
  updateConfig((c) => { c.board.lanes = next; });
  return getLanes();
}

export function reorderLanes(order) {
  if (!Array.isArray(order)) throw new Error('Expected an array of lanes');
  const current = getLanes();
  if (order.length !== current.length) throw new Error('Lane reorder must include every existing lane');
  const seen = new Set();
  const next = [];
  for (const name of order) {
    const target = matchLane(name, current);
    if (!target) throw new Error(`Unknown lane "${name}"`);
    const key = normLane(target);
    if (seen.has(key)) throw new Error(`Duplicate lane "${target}"`);
    seen.add(key);
    next.push(target);
  }
  updateConfig((c) => { c.board.lanes = next; });
  return getLanes();
}

export function adjacentLanes(currentLane, lanes = getLanes()) {
  if (!Array.isArray(lanes) || lanes.length <= 1) return { prev: null, next: null };
  const idx = lanes.findIndex((l) => normLane(l) === normLane(currentLane));
  if (idx === -1) return { prev: null, next: null };
  return {
    prev: idx > 0 ? lanes[idx - 1] : null,
    next: idx < lanes.length - 1 ? lanes[idx + 1] : null,
  };
}

// Extract explicit in-band lane markers like [sheepdog:lane=review], [[lane:review]], [lane:review], or SHEEPDOG_LANE=review.
const MARKER_RE = /(?:\[sheepdog:lane=|\[\[lane:|\[lane:|SHEEPDOG_LANE=)([A-Za-z0-9 _./-]+?)(?:\]\]|\]|(?=\s|$))/gi;
export function extractLaneMarker(...texts) {
  let found = null;
  for (const txt of texts) {
    if (!txt) continue;
    for (const m of String(txt).matchAll(MARKER_RE)) {
      const candidate = m[1]?.trim();
      if (candidate) found = candidate;
    }
  }
  return found;
}

// Infer initial workflow lane from slash/skill commands in prompt or title (e.g. /leasi-plan, /leasi-implement, /leasi-code-review).
export function inferWorkflowLane(prompt, title) {
  const combined = `${prompt || ''}\n${title || ''}`;
  if (!combined.trim()) return null;
  if (/(?:^|\s)[/$](?:leasi-plan|plan|grill-me)\b/i.test(combined)) return 'planning';
  if (/(?:^|\s)[/$](?:leasi-implement|implement)\b/i.test(combined)) return 'implementing';
  if (/(?:^|\s)[/$](?:leasi-code-review|leasi-fix-review|code-review|fix-review|review)\b/i.test(combined)) return 'review';
  return null;
}

// All storage keys in state.agentLanes that can identify this agent across polls and restarts.
export function agentLaneKeys(hostId, a) {
  const keys = [];
  if (a.sessionId) {
    keys.push(`${hostId}:${a.sessionId}`);
    keys.push(`${hostId}:sid:${a.sessionId}`);
  }
  if (a.pid) {
    keys.push(`${hostId}:${a.pid}`);
    keys.push(`${hostId}:pid:${a.pid}`);
  }
  return [...new Set(keys)];
}

function storeEntry(keys, entry) {
  const st = getState();
  const map = (st.agentLanes ||= {});
  for (const k of keys) map[k] = entry;
  saveStateSoon();
}

/**
 * Compute and persist the active lane for an agent during boardState().
 * Priority:
 *   1. Newer session-reported move (`a.selfLane` with `a.selfLaneAt` > stored `entry.at`, or a new marker `sig`)
 *   2. Newer workflow command in `a.prompt` when the prompt itself changed since last seen
 *   3. Stored assignment (`st.agentLanes`) from user manual move or prior session move
 *   4. Initial workflow inference or fallback default lane ('misc')
 */
export function resolveAgentLane(hostId, a, lanes = getLanes()) {
  const st = getState();
  const map = (st.agentLanes ||= {});
  const keys = agentLaneKeys(hostId, a);
  let entry = null;
  for (const k of keys) {
    if (map[k] && (!entry || (map[k].at || 0) > (entry.at || 0))) entry = map[k];
  }

  let dirty = false;
  const nowSec = Date.now() / 1000;

  // 1. Check explicit self-reported lane from probe.py (lanes.json / .sheepdog-lane / screen marker) or live screen marker
  const markerLane = extractLaneMarker(a.screen, a.prompt, a.title);
  const rawSelfLane = a.selfLane || markerLane;
  const matchedSelf = rawSelfLane ? matchLane(rawSelfLane, lanes) : null;
  if (matchedSelf) {
    const selfAt = Number(a.selfLaneAt) || 0;
    const sig = a.selfLane ? `self:${normLane(matchedSelf)}:${selfAt || a.prompt || ''}` : `marker:${normLane(matchedSelf)}:${a.prompt || ''}`;
    const unseenSig = sig && (!entry || entry.sig !== sig);
    if (unseenSig && (!selfAt || !entry || selfAt >= (entry.at || 0))) {
      entry = { lane: matchedSelf, at: Math.max(selfAt, nowSec), by: 'agent', sig, prompt: a.prompt || entry?.prompt || null };
      dirty = true;
    }
  }

  // 2. Check workflow command inference when prompt changes (or on first sight)
  const rawInferred = inferWorkflowLane(a.prompt, a.title);
  const matchedInferred = rawInferred ? matchLane(rawInferred, lanes) : null;
  if (matchedInferred) {
    const curPrompt = a.prompt || a.title || '';
    if (!entry) {
      entry = { lane: matchedInferred, at: a.lastActivity || nowSec, by: 'agent', sig: entry?.sig || null, prompt: curPrompt };
      dirty = true;
    } else if (curPrompt && entry.prompt !== undefined && entry.prompt !== curPrompt) {
      // The session received a new prompt with a workflow slash command
      entry = { ...entry, lane: matchedInferred, at: nowSec, by: 'agent', prompt: curPrompt };
      dirty = true;
    }
  }

  // Keep current prompt recorded so future prompt changes can be detected accurately
  if (entry && a.prompt && entry.prompt !== a.prompt) {
    entry = { ...entry, prompt: a.prompt };
    dirty = true;
  }

  const validStored = entry?.lane ? matchLane(entry.lane, lanes) : null;
  const finalLane = validStored || defaultLane(lanes);

  if (dirty && entry && keys.length) {
    storeEntry(keys, { ...entry, lane: finalLane });
  } else if (entry && validStored && keys.some((k) => !map[k])) {
    // Sync across pid and sessionId keys once sessionId becomes known
    storeEntry(keys, { ...entry, lane: validStored });
  }

  return finalLane;
}

/**
 * Move one or more matching sessions to `laneName` (called by the UI or by an agent session via API/CLI/Herder).
 * `target` can specify:
 *   - key: `${hostId}:${sessionId || pid}` or `${hostId}:${pid}`
 *   - pid / pids: process ID(s) (including ancestor PIDs from a child shell)
 *   - sessionId: session UUID
 *   - ticket: ticket ID (e.g. "RV-123")
 *   - no / agent: agent number or search query
 *   - cwd: working directory
 */
export function moveAgentLane(target = {}, laneName = target.lane, { by = 'user' } = {}) {
  const lanes = getLanes();
  const canonical = matchLane(laneName, lanes);
  if (!canonical) {
    throw new Error(`Unknown lane "${laneName}". Available lanes: ${lanes.join(', ')}`);
  }

  const nowSec = Date.now() / 1000;
  const wantKey = String(target.key || '').trim();
  const wantSid = String(target.sessionId || target.session || '').trim();
  const wantTicket = String(target.ticket || '').trim().toUpperCase();
  const wantPane = String(target.pane || '').trim();
  const wantCwd = String(target.cwd || '').trim().replace(/\/+$/, '');
  const wantNo = target.no != null ? Number(target.no) : null;
  const wantHost = String(target.host || '').trim();
  const wantPids = new Set(
    [target.pid, ...(Array.isArray(target.pids) ? target.pids : [])]
      .map((p) => Number(p))
      .filter((p) => Number.isInteger(p) && p > 0)
  );

  const matchedKeys = new Set();
  const matchedAgents = [];

  for (const [hostId, hs] of hostState.entries()) {
    if (wantHost && hostId !== wantHost) continue;
    for (const a of hs?.agents || []) {
      if (a.headless || a.parent) continue;
      const aKeys = agentLaneKeys(hostId, a);
      const aCwd = String(a.cwd || '').replace(/\/+$/, '');
      let hit = false;
      if (wantKey && aKeys.includes(wantKey)) hit = true;
      else if (wantSid && a.sessionId === wantSid) hit = true;
      else if (wantPids.size && a.pid && wantPids.has(Number(a.pid))) hit = true;
      else if (wantPane && a.tmux?.pane === wantPane) hit = true;
      else if (wantTicket && a.ticket && a.ticket.toUpperCase() === wantTicket) hit = true;
      else if (wantNo != null && a.no === wantNo) hit = true;
      else if (wantCwd && aCwd && (aCwd === wantCwd || wantCwd.startsWith(aCwd + '/'))) hit = true;

      if (hit) {
        for (const k of aKeys) matchedKeys.add(k);
        matchedAgents.push({ hostId, a });
      }
    }
  }

  if (wantKey) matchedKeys.add(wantKey);
  if (wantSid) matchedKeys.add(`${wantHost || 'local'}:${wantSid}`);
  for (const pid of wantPids) matchedKeys.add(`${wantHost || 'local'}:${pid}`);

  if (!matchedKeys.size) {
    throw new Error('Specify which session to move (key, ticket, pid, sessionId, or cwd)');
  }

  const st = getState();
  const map = (st.agentLanes ||= {});
  let prevSig = null;
  let prevPrompt = null;
  let prevAt = 0;
  for (const k of matchedKeys) {
    if (map[k]?.sig) prevSig = map[k].sig;
    if (map[k]?.prompt) prevPrompt = map[k].prompt;
    if ((map[k]?.at || 0) > prevAt) prevAt = map[k].at;
  }
  for (const { a } of matchedAgents) {
    if (a.prompt) prevPrompt = a.prompt;
    a.lane = canonical;
  }

  const entry = { lane: canonical, at: Math.max(nowSec, prevAt + 0.001), by, sig: prevSig, prompt: prevPrompt };
  storeEntry([...matchedKeys], entry);

  return { ok: true, lane: canonical, keys: [...matchedKeys], matched: matchedAgents.length };
}
