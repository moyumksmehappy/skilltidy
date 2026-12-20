'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { classify, identity } = require('../lib/origin');
const { normalize } = require('../lib/config');

const local = { origin: { selfOwners: ['sample-owner'], teamHosts: ['corp.example', '192.0.2.10'] } };

const base = { dir: '/home/u/pros/demo/skills/x', kind: 'mine', repoRemote: '', hasRepo: true };

test('tool-shipped .system skills are upstream', () => {
  const r = classify({ ...base, dir: '\\\\wsl.localhost\\Ubuntu\\home\\u\\.codex\\skills\\.system\\imagegen' });
  assert.strictEqual(r.origin, 'upstream');
  assert.strictEqual(r.originKind, 'bundled');
});

test('vendor paths are upstream without asking git', () => {
  const r = classify({ ...base, kind: 'vendor', repoRemote: 'git@github.com:sample-owner/whatever.git' }, local);
  assert.strictEqual(r.origin, 'upstream', 'a vendor pack stays upstream even inside a repo you own');
  assert.strictEqual(r.originKind, 'oss');
});

test('a repo on your own account is yours', () => {
  const r = classify({ ...base, repoRemote: 'git@github.com:sample-owner/example-skills.git' }, local);
  assert.strictEqual(r.origin, 'mine');
  assert.strictEqual(r.originKind, 'self');
  assert.strictEqual(r.originConfidence, 'high');
});

test('the company git host counts as yours', () => {
  const r = classify({ ...base, repoRemote: 'git@git.corp.example:team/example-skills.git' }, local);
  assert.strictEqual(r.origin, 'mine');
  assert.strictEqual(r.originKind, 'team');
});

test('an ip based company remote also counts', () => {
  const r = classify({ ...base, repoRemote: 'ssh://git@192.0.2.10:2222/team/example-skills.git' }, local);
  assert.strictEqual(r.origin, 'mine');
  assert.strictEqual(r.originKind, 'team');
});

test('someone else repo is upstream', () => {
  const r = classify({ ...base, repoRemote: 'https://github.com/langfuse/langfuse.git' });
  assert.strictEqual(r.origin, 'upstream');
  assert.strictEqual(r.originKind, 'oss');
  assert.match(r.originWhy, /langfuse/);
});

test('a local repo with no remote is yours, at medium confidence', () => {
  const r = classify({ ...base, repoRemote: '', hasRepo: true });
  assert.strictEqual(r.origin, 'mine');
  assert.strictEqual(r.originKind, 'local-git');
  assert.strictEqual(r.originConfidence, 'medium');
});

test('a folder outside git is yours, at low confidence', () => {
  const r = classify({ ...base, hasRepo: false });
  assert.strictEqual(r.origin, 'mine');
  assert.strictEqual(r.originKind, 'local');
  assert.strictEqual(r.originConfidence, 'low');
});

test('identity lists are configurable', () => {
  const cfg = { origin: { selfOwners: ['someoneelse'], teamHosts: ['corp.example'] } };
  assert.strictEqual(classify({ ...base, repoRemote: 'git@github.com:sample-owner/x.git' }, cfg).origin, 'upstream');
  assert.strictEqual(classify({ ...base, repoRemote: 'git@corp.example:team/x.git' }, cfg).origin, 'mine');
  assert.deepStrictEqual(identity(cfg).teamHosts, ['corp.example']);
});

test('personal and team remotes require explicit opt-in', () => {
  const personal = { ...base, repoRemote: 'git@github.com:sample-owner/example-skills.git' };
  const team = { ...base, repoRemote: 'git@git.corp.example:team/example-skills.git' };
  const empty = { origin: { selfOwners: [], teamHosts: [] } };
  for (const cfg of [undefined, empty, normalize({}), normalize(empty)]) {
    assert.deepStrictEqual(identity(cfg), empty.origin);
    assert.strictEqual(classify(personal, cfg).originKind, 'oss');
    assert.strictEqual(classify(team, cfg).originKind, 'oss');
  }
  assert.strictEqual(classify(personal, normalize(local)).originKind, 'self');
  assert.strictEqual(classify(team, normalize(local)).originKind, 'team');
});
