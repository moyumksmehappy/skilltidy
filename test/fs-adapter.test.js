'use strict';

/**
 * The filesystem adapter is the only way skills get onto the list on Windows,
 * macOS and Linux, and it had no test of its own - the scan tests always used
 * a tree shallow enough to hide the depth limit, the dot-directory rules and
 * the "a skill folder is not descended into" rule.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const adapter = require('../lib/adapters/fs');
const { HEAD_BYTES } = require('../lib/util');

function tree(spec) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-fs-'));
  for (const [rel, body] of Object.entries(spec)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (body !== null) fs.writeFileSync(file, body);
  }
  return root;
}

const skill = (name) => `---\nname: ${name}\ndescription: test\n---\n`;

test('a plain tree yields one entry per manifest, enabled or not', async () => {
  const root = tree({
    '.claude/skills/live/SKILL.md': skill('live'),
    '.claude/skills/parked/SKILL.md.disabled': skill('parked')
  });
  try {
    const got = await adapter.list(root);
    const byName = Object.fromEntries(got.map((x) => [x.file, x]));
    assert.deepStrictEqual(Object.keys(byName).sort(), ['SKILL.md', 'SKILL.md.disabled']);
    assert.strictEqual(byName['SKILL.md'].disabled, false);
    assert.strictEqual(byName['SKILL.md.disabled'].disabled, true);
    assert.ok(byName['SKILL.md'].head.includes('name: live'), 'the head is read, not just the name');
    assert.ok(byName['SKILL.md'].size > 0);
    assert.strictEqual(typeof byName['SKILL.md'].mtime, 'number');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a folder holding a manifest is a skill, not a place to keep looking', async () => {
  const root = tree({
    '.agents/skills/outer/SKILL.md': skill('outer'),
    '.agents/skills/outer/examples/SKILL.md': skill('nested')
  });
  try {
    const got = await adapter.list(root);
    assert.strictEqual(got.length, 1, 'a skill inside a skill is not a second skill');
    assert.strictEqual(path.basename(got[0].dir), 'outer');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('hidden directories are skipped unless an agent tool lives there', async () => {
  const root = tree({
    '.git/skills/ignored/SKILL.md': skill('ignored'),
    '.next/deep/SKILL.md': skill('ignored-too'),
    '.codex/skills/kept/SKILL.md': skill('kept')
  });
  try {
    const got = await adapter.list(root);
    assert.strictEqual(got.length, 1, 'only the tool directory survives the dot rule');
    assert.ok(got[0].dir.includes('.codex'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('skipDirs is applied case-insensitively, and maxDepth is a hard stop', async () => {
  const root = tree({
    'node_modules/pkg/SKILL.md': skill('dep'),
    'a/b/c/d/e/SKILL.md': skill('deep')
  });
  try {
    const skipped = await adapter.list(root, { skipDirs: ['NODE_MODULES'] });
    assert.strictEqual(skipped.length, 1, 'the dependency tree is skipped');
    assert.ok(skipped[0].dir.endsWith(path.join('a', 'b', 'c', 'd', 'e')));

    const shallow = await adapter.list(root, { skipDirs: ['node_modules'], maxDepth: 2 });
    assert.strictEqual(shallow.length, 0, 'a depth limit that stops before the manifest finds nothing');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the manifest name is matched in any case, and a read failure is an empty head', async () => {
  const root = tree({ 'skills/x/skill.md': skill('lower') });
  try {
    const got = await adapter.list(root);
    assert.strictEqual(got.length, 1);
    assert.strictEqual(got[0].file, 'skill.md', 'the name on disk is reported as it is');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  assert.strictEqual(await adapter.readHead(path.join(root, 'gone.md')), '');
});

test('readHead stops at HEAD_BYTES, so a huge skill cannot be pulled in whole', async () => {
  const root = tree({});
  try {
    const big = path.join(root, 'big.md');
    fs.writeFileSync(big, 'x'.repeat(HEAD_BYTES * 3));
    const head = await adapter.readHead(big);
    assert.strictEqual(head.length, HEAD_BYTES);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
