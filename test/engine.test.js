'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { recomputeDuplicates } = require('../lib/engine');

function s(over) {
  return {
    name: 'x',
    headHash: 'h1',
    disabled: false,
    kind: 'mine',
    worktree: false,
    dupCount: 1,
    sameContentCount: 1,
    ...over
  };
}

test('worktree copies are one skill with N checkouts, not duplicates', () => {
  const main = s({ name: 'diagnose', headHash: 'a' });
  const wt = s({ name: 'diagnose', headHash: 'a', worktree: true });
  recomputeDuplicates([main, wt]);
  assert.strictEqual(main.dupCount, 1);
  assert.strictEqual(wt.dupCount, 1);
});

test('vendor packs do not compete with your skills', () => {
  const mine = s({ name: 'pdf', headHash: 'a' });
  const p1 = s({ name: 'pdf', headHash: 'p', kind: 'vendor' });
  const p2 = s({ name: 'pdf', headHash: 'p', kind: 'vendor' });
  recomputeDuplicates([mine, p1, p2]);
  assert.strictEqual(mine.dupCount, 1, 'a plugin shipping pdf is not your duplicate');
  assert.strictEqual(p1.dupCount, 1);
  assert.strictEqual(p2.dupCount, 1);
});

test('two copies you actually own still count', () => {
  const a = s({ name: 'deploy', headHash: 'a' });
  const b = s({ name: 'deploy', headHash: 'b' });
  recomputeDuplicates([a, b]);
  assert.strictEqual(a.dupCount, 2);
  assert.strictEqual(a.sameContentCount, 1, 'different bytes');
  assert.strictEqual(b.dupCount, 2);
});

test('identical bytes are reported separately from identical names', () => {
  const a = s({ name: 'deploy', headHash: 'same' });
  const b = s({ name: 'deploy', headHash: 'same' });
  recomputeDuplicates([a, b]);
  assert.strictEqual(a.dupCount, 2);
  assert.strictEqual(a.sameContentCount, 2);
});

test('disabled copies drop out of the count', () => {
  const a = s({ name: 'deploy' });
  const b = s({ name: 'deploy', disabled: true });
  recomputeDuplicates([a, b]);
  assert.strictEqual(a.dupCount, 1);
  assert.strictEqual(b.dupCount, 1);
});
