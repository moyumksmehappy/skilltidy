'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { classify, identity } = require('../lib/origin');

const base = { dir: '/home/u/pros/demo/skills/x', kind: 'mine', repoRemote: '', hasRepo: true };

test('tool-shipped .system skills are upstream', () => {
  const r = classify({ ...base, dir: '\\\\wsl.localhost\\Ubuntu\\home\\u\\.codex\\skills\\.system\\imagegen' });
  assert.strictEqual(r.origin, 'upstream');
  assert.strictEqual(r.originKind, 'bundled');
});

test('vendor paths are upstream without asking git', () => {
  const r = classify({ ...base, kind: 'vendor', repoRemote: 'git@github.com:moyumksmehappy/whatever.git' });
  assert.strictEqual(r.origin, 'upstream', 'a vendor pack stays upstream even inside a repo you own');
  assert.strictEqual(r.originKind, 'oss');
});

test('a repo on your own account is yours', () => {
  const r = classify({ ...base, repoRemote: 'git@github.com:moyumksmehappy/moyu-s-agent-skills.git' });
  assert.strictEqual(r.origin, 'mine');
  assert.strictEqual(r.originKind, 'self');
  assert.strictEqual(r.originConfidence, 'high');
});

test('the company git host counts as yours', () => {
  const r = classify({ ...base, repoRemote: 'git@gitlab.hamedata.cn:ems/sever/ai-customer-service-backend.git' });
  assert.strictEqual(r.origin, 'mine');
  assert.strictEqual(r.originKind, 'team');
});

test('an ip based company remote also counts', () => {
  const r = classify({ ...base, repoRemote: 'ssh://git@192.168.0.230:9542/ems/client/ai-customer-agent.git' });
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
  assert.strictEqual(classify({ ...base, repoRemote: 'git@github.com:moyumksmehappy/x.git' }, cfg).origin, 'upstream');
  assert.strictEqual(classify({ ...base, repoRemote: 'git@corp.example:team/x.git' }, cfg).origin, 'mine');
  assert.deepStrictEqual(identity(cfg).teamHosts, ['corp.example']);
});
