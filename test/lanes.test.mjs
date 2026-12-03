import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(os.tmpdir(), 'sheepdog-lanes-'));
process.env.SHEEPDOG_CONFIG_DIR = dir;

const cfg = await import('../server/config.mjs');
const { hostState } = await import('../server/hosts.mjs');
const lanes = await import('../server/lanes.mjs');

test('default lanes are planning, implementing, review and misc', () => {
  assert.deepEqual(lanes.getLanes(), ['planning', 'implementing', 'review', 'misc']);
  assert.equal(lanes.defaultLane(), 'misc');
});

test('lanes can be added and removed, and keep at least one lane', () => {
  const afterAdd = lanes.addLane('Testing');
  assert.deepEqual(afterAdd, ['planning', 'implementing', 'review', 'misc', 'Testing']);
  // duplicate (case-insensitive) is a no-op
  assert.deepEqual(lanes.addLane('testing'), ['planning', 'implementing', 'review', 'misc', 'Testing']);
  // "all" and empty names are rejected
  assert.throws(() => lanes.addLane('all'), /Invalid lane/);
  assert.throws(() => lanes.addLane('   '), /Invalid lane/);

  const afterRemove = lanes.removeLane('testing');
  assert.deepEqual(afterRemove, ['planning', 'implementing', 'review', 'misc']);
  assert.throws(() => lanes.removeLane('nonexistent'), /not found/);

  cfg.patchConfig({ 'board.lanes': ['only-lane'] });
  assert.deepEqual(lanes.getLanes(), ['only-lane']);
  assert.throws(() => lanes.removeLane('only-lane'), /Keep at least one lane/);

  cfg.resetConfig();
  assert.deepEqual(lanes.getLanes(), ['planning', 'implementing', 'review', 'misc']);
});

test('sessions default to misc, infer workflow commands, and support manual and session-initiated moves', () => {
  cfg.resetConfig();
  const a1 = { pid: 101, sessionId: 'sid-1', ticket: 'ABC-10', cwd: '/work/app', title: 'General task', prompt: 'check status', tmux: { pane: '%10' } };
  const a2 = { pid: 102, sessionId: 'sid-2', ticket: 'ABC-20', cwd: '/work/api', title: 'Plan feature', prompt: '/leasi-plan ABC-20', tmux: { pane: '%11' } };
  hostState.set('local', { ok: true, at: Date.now(), agents: [a1, a2] });

  // a1 defaults to misc; a2 infers planning from /leasi-plan
  assert.equal(lanes.resolveAgentLane('local', a1), 'misc');
  assert.equal(lanes.resolveAgentLane('local', a2), 'planning');

  // manual move of a2 to implementing sticks across polls while prompt is unchanged
  lanes.moveAgentLane({ key: 'local:sid-2' }, 'implementing', { by: 'user' });
  assert.equal(lanes.resolveAgentLane('local', a2), 'implementing');
  assert.equal(lanes.resolveAgentLane('local', a2), 'implementing');

  // when a2 later receives a new prompt with /leasi-code-review, it moves to review
  a2.prompt = '/leasi-code-review ABC-20';
  assert.equal(lanes.resolveAgentLane('local', a2), 'review');

  // session-initiated move via selfLane + selfLaneAt (e.g. ~/.cache/sheepdog/lanes.json or .sheepdog-lane)
  const futureSec = Date.now() / 1000 + 10;
  a1.selfLane = 'implementing';
  a1.selfLaneAt = futureSec;
  assert.equal(lanes.resolveAgentLane('local', a1), 'implementing');

  // session-initiated move via API / CLI matching by ancestor pids, tmux pane, or ticket
  lanes.moveAgentLane({ pids: [9999, 101] }, 'review', { by: 'agent' });
  assert.equal(lanes.resolveAgentLane('local', a1), 'review');

  lanes.moveAgentLane({ pane: '%10' }, 'planning', { by: 'agent' });
  assert.equal(lanes.resolveAgentLane('local', a1), 'planning');

  lanes.moveAgentLane({ ticket: 'abc-10' }, 'misc', { by: 'agent' });
  assert.equal(lanes.resolveAgentLane('local', a1), 'misc');

  // in-band screen marker [sheepdog:lane=review]
  a1.selfLane = null;
  a1.selfLaneAt = null;
  a1.screen = 'Running checks...\n[sheepdog:lane=review]\nDone.';
  assert.equal(lanes.resolveAgentLane('local', a1), 'review');

  // if the assigned lane is removed from sheepdog, the session falls back to misc
  lanes.addLane('qa');
  lanes.moveAgentLane({ key: 'local:sid-1' }, 'qa', { by: 'user' });
  assert.equal(lanes.resolveAgentLane('local', a1), 'qa');
  lanes.removeLane('qa');
  assert.equal(lanes.resolveAgentLane('local', a1), 'misc');
});

test('lanes can be reordered and adjacent lanes follow the configured order', () => {
  cfg.resetConfig();
  assert.deepEqual(lanes.adjacentLanes('planning'), { prev: null, next: 'implementing' });
  assert.deepEqual(lanes.adjacentLanes('implementing'), { prev: 'planning', next: 'review' });
  assert.deepEqual(lanes.adjacentLanes('review'), { prev: 'implementing', next: 'misc' });
  assert.deepEqual(lanes.adjacentLanes('misc'), { prev: 'review', next: null });

  const reordered = lanes.reorderLanes(['MISC', 'planning', 'review', 'implementing']);
  assert.deepEqual(reordered, ['misc', 'planning', 'review', 'implementing']);
  assert.deepEqual(lanes.adjacentLanes('planning'), { prev: 'misc', next: 'review' });
  assert.deepEqual(lanes.adjacentLanes('review'), { prev: 'planning', next: 'implementing' });
  assert.deepEqual(lanes.adjacentLanes('implementing'), { prev: 'review', next: null });

  // invalid reorders are rejected
  assert.throws(() => lanes.reorderLanes('not-an-array'), /Expected an array/);
  assert.throws(() => lanes.reorderLanes(['planning', 'review']), /include every existing lane/);
  assert.throws(() => lanes.reorderLanes(['planning', 'planning', 'review', 'misc']), /Duplicate lane/);
  assert.throws(() => lanes.reorderLanes(['planning', 'unknown', 'review', 'misc']), /Unknown lane/);

  cfg.patchConfig({ 'board.lanes': ['only'] });
  assert.deepEqual(lanes.adjacentLanes('only'), { prev: null, next: null });

  cfg.resetConfig();
});
