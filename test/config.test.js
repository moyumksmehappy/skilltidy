'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('../lib/config');
const { sha1 } = require('../lib/util');

test('a root added without an id gets a stable path-derived id', () => {
  const a = config.normalize({ roots: [{ path: 'D:/code' }] });
  const b = config.normalize({ roots: [{ path: 'D:/code' }] });
  assert.strictEqual(a.roots[0].id, 'root-' + sha1('D:/code').slice(0, 8));
  assert.strictEqual(a.roots[0].id, b.roots[0].id, 'same path always maps to the same id');
});

test('an existing root id is never rewritten', () => {
  const cfg = config.normalize({ roots: [{ id: 'wsl-pros', path: '/home/u/pros' }] });
  assert.strictEqual(cfg.roots[0].id, 'wsl-pros');
});

test('recentDays defaults to a week and rejects junk', () => {
  assert.strictEqual(config.normalize({}).recentDays, 7);
  assert.strictEqual(config.normalize({ recentDays: 0 }).recentDays, 7);
  assert.strictEqual(config.normalize({ recentDays: 'abc' }).recentDays, 7);
  assert.strictEqual(config.normalize({ recentDays: 3 }).recentDays, 3);
});

test('a config saved with a UTF-8 BOM is still readable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skilltidy-bom-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '\uFEFF{"staleDays":42}', 'utf8');
  try {
    assert.strictEqual(config.readJson(file).staleDays, 42, 'a BOM must not wipe the config');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
