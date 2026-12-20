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

/* Reading and writing state. A half-parsed config is the failure mode that
 * costs the most and shows the least: the tool starts with defaults and the
 * user thinks their roots were deleted. */

function withHome(fn) {
  // os.tmpdir() on macOS is under a symlinked /var, and process.cwd()
  // answers with the resolved path - resolve once so a path comparison here
  // tests the migration and not the filesystem's spelling.
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'skilltidy-home-')));
  const saved = {
    home: process.env.SKILLTIDY_HOME,
    userprofile: process.env.USERPROFILE,
    homedir: process.env.HOME
  };
  process.env.SKILLTIDY_HOME = dir;
  // `os.homedir()` decides where the pre-rename `~/.skilldeck` state would be,
  // so a developer who actually has one must not change what these tests see.
  process.env.USERPROFILE = dir;
  process.env.HOME = dir;
  try {
    return fn(dir);
  } finally {
    for (const [key, value] of [
      ['SKILLTIDY_HOME', saved.home],
      ['USERPROFILE', saved.userprofile],
      ['HOME', saved.homedir]
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('a missing or broken file reads as null, never as a throw', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skilltidy-read-'));
  try {
    assert.strictEqual(config.readJson(path.join(dir, 'nope.json')), null);
    const broken = path.join(dir, 'broken.json');
    fs.writeFileSync(broken, '{ not json');
    assert.strictEqual(config.readJson(broken), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeJson creates the directory it writes into, and replaces atomically', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skilltidy-write-'));
  const target = path.join(dir, 'a', 'b', 'state.json');
  try {
    config.writeJson(target, { n: 1 });
    config.writeJson(target, { n: 2 });
    assert.deepStrictEqual(config.readJson(target), { n: 2 });
    assert.strictEqual(fs.existsSync(target + '.tmp'), false, 'no temporary file is left behind');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the access code is generated once, kept, and only rotates when asked', () => {
  withHome(() => {
    const first = config.accessToken();
    assert.match(first, /^[a-f0-9]{16}$/);
    assert.strictEqual(config.accessToken(), first, 'a restart must not invalidate the phone link');
    const rotated = config.accessToken(true);
    assert.notStrictEqual(rotated, first);
    assert.strictEqual(config.accessToken(), rotated);
  });
});

test('a hand-edited access code that is not a code is replaced', () => {
  withHome((dir) => {
    fs.writeFileSync(path.join(dir, 'access-token'), 'not a token!\n');
    const t = config.accessToken();
    assert.match(t, /^[a-f0-9]{16}$/);
  });
});

test('v1 configs get WSL git back on, v2 keeps whatever was chosen', () => {
  const upgraded = config.normalize({ version: 1, git: { enabled: true, wsl: false } });
  assert.strictEqual(upgraded.git.wsl, true, 'drift is a commit count now; a distro is worth waking');
  const optedOut = config.normalize({ version: 2, git: { enabled: true, wsl: false } });
  assert.strictEqual(optedOut.git.wsl, false, 'an explicit choice in a v2 config is not overridden');
});

test('roots are normalised, and a root without a path is dropped', () => {
  const cfg = config.normalize({
    roots: [
      { path: '/home/u/.claude/skills' },
      { label: 'no path' },
      { path: '/p', scope: 'global', kind: 'vendor', enabled: false, maxDepth: 4, label: 'p' }
    ]
  });
  assert.strictEqual(cfg.roots.length, 2);
  assert.strictEqual(cfg.roots[0].label, '/home/u/.claude/skills', 'a root with no label reads as its path');
  assert.strictEqual(cfg.roots[0].scope, 'project');
  assert.strictEqual(cfg.roots[0].kind, 'mine');
  assert.strictEqual(cfg.roots[0].enabled, true);
  assert.strictEqual(cfg.roots[0].maxDepth, undefined, 'no maxDepth unless one was asked for');
  assert.strictEqual(cfg.roots[1].enabled, false);
  assert.strictEqual(cfg.roots[1].maxDepth, 4);
});

test('junk where a list or a number belongs falls back to the default', () => {
  const cfg = config.normalize({ skipDirs: 'not a list', vendorPatterns: null, port: 'eighty', staleDays: 0 });
  const d = config.defaults();
  assert.deepStrictEqual(cfg.skipDirs, d.skipDirs);
  assert.deepStrictEqual(cfg.vendorPatterns, d.vendorPatterns);
  assert.strictEqual(cfg.port, 7788);
  assert.strictEqual(cfg.staleDays, 90);
});

test('new config and invalid origin lists are neutral', () => {
  const empty = { selfOwners: [], teamHosts: [] };
  assert.deepStrictEqual(config.defaults().origin, empty);
  assert.deepStrictEqual(config.normalize({ origin: null }).origin, empty);
  assert.deepStrictEqual(config.normalize({ origin: { selfOwners: [], teamHosts: 'nope' } }).origin, empty);
});

test('local origin choices round-trip without replacing empty lists', () => {
  withHome(() => {
    const origin = { selfOwners: [], teamHosts: ['corp.example'] };
    config.save({ origin });
    assert.deepStrictEqual(config.load().origin, origin);
    const explicit = { selfOwners: ['sample-owner'], teamHosts: [] };
    config.save({ origin: explicit });
    assert.deepStrictEqual(config.load().origin, explicit);
  });
});

test('a legacy install next to the old script is migrated, meta and cache included', () => {
  withHome((home) => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skilltidy-legacy-'));
    try {
      const cfgFile = path.join(legacyDir, 'config.json');
      fs.writeFileSync(cfgFile, JSON.stringify({ roots: [{ id: 'r', path: '/x' }] }));
      fs.mkdirSync(path.join(legacyDir, 'data'));
      fs.writeFileSync(path.join(legacyDir, 'data', 'meta.json'), JSON.stringify({ r: 'same' }));
      fs.writeFileSync(path.join(legacyDir, 'data', 'cache.json'), JSON.stringify({ version: 1 }));

      const out = config.migrateLegacy({
        config: cfgFile,
        meta: path.join(legacyDir, 'data', 'meta.json'),
        cache: path.join(legacyDir, 'data', 'cache.json')
      });
      assert.strictEqual(out.roots[0].path, '/x');
      assert.deepStrictEqual(config.readJson(path.join(home, 'meta.json')), { r: 'same' });
      assert.deepStrictEqual(config.readJson(path.join(home, 'cache.json')), { version: 1 });
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });
});

test('a legacy config that is unreadable migrates nothing', () => {
  withHome(() => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skilltidy-legacy2-'));
    try {
      const cfgFile = path.join(legacyDir, 'config.json');
      fs.writeFileSync(cfgFile, 'not json');
      assert.strictEqual(config.migrateLegacy({ config: cfgFile }), null);
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });
});

test('the old ~/.skilldeck state is adopted on first run, but never over a real config', () => {
  withHome((home) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skilltidy-prev-'));
    try {
      assert.strictEqual(config.adoptPreviousHome(base), null, 'nothing to adopt');

      const prev = path.join(base, '.skilldeck');
      fs.mkdirSync(prev);
      fs.writeFileSync(path.join(prev, 'config.json'), JSON.stringify({ roots: [{ id: 'a', path: '/a' }] }));
      fs.writeFileSync(path.join(prev, 'meta.json'), JSON.stringify({ a: 1 }));

      const adopted = config.adoptPreviousHome(base);
      assert.strictEqual(adopted.roots[0].id, 'a');
      assert.deepStrictEqual(config.readJson(path.join(home, 'config.json')).roots[0].path, '/a');
      assert.deepStrictEqual(config.readJson(path.join(home, 'meta.json')), { a: 1 });
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

test('load() prefers the config that is already there', () => {
  withHome((home) => {
    config.writeJson(path.join(home, 'config.json'), { port: 9001, roots: [{ id: 'r', path: '/p' }] });
    const cfg = config.load();
    assert.strictEqual(cfg.port, 9001);
    assert.strictEqual(cfg.roots[0].id, 'r');
    assert.strictEqual(config.exists(cfg), true);
  });
});

function inCwd(dir, fn) {
  const saved = process.cwd();
  process.chdir(dir);
  try {
    return fn();
  } finally {
    process.chdir(saved);
  }
}

test('findLegacy looks where the old build kept its files, and says no when nothing is there', () => {
  const empty = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'skilltidy-empty-')));
  try {
    assert.strictEqual(inCwd(empty, () => config.findLegacy()), null);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test('a config left next to the old script is migrated on the first run', () => {
  // The upgrade case: no ~/.skilltidy yet, but the previous single-folder build
  // left a config in the working directory. Starting with defaults here would
  // look like the user's roots were deleted.
  withHome((home) => {
    const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'skilltidy-oldbuild-')));
    try {
      fs.writeFileSync(path.join(cwd, 'config.json'), JSON.stringify({ port: 8123, roots: [{ id: 'old', path: '/old' }] }));
      fs.mkdirSync(path.join(cwd, 'data'));
      fs.writeFileSync(path.join(cwd, 'data', 'meta.json'), JSON.stringify({ old: { tags: ['x'] } }));

      const found = inCwd(cwd, () => config.findLegacy());
      assert.strictEqual(path.dirname(found.config), cwd);
      assert.strictEqual(found.meta, path.join(cwd, 'data', 'meta.json'));

      const cfg = inCwd(cwd, () => config.load());
      assert.strictEqual(cfg.port, 8123);
      assert.strictEqual(cfg.roots[0].path, '/old');
      assert.deepStrictEqual(config.readJson(path.join(home, 'meta.json')), { old: { tags: ['x'] } });
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
