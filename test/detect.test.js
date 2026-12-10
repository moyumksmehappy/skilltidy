'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const detect = require('../lib/detect');
const wsl = require('../lib/adapters/wsl');
const { classify } = require('../lib/engine');

// detectHost() depends on the machine, so every assertion is relative to it.
const hostCount = () => detect.detectHost().length;

// The WSL half of detection is Windows-only in production, so it would be dead
// code on a Linux or macOS runner. These tests pass `platform: 'win32'` - the
// same seam as `probeWsl` - and assert the contract everywhere instead of
// asserting nothing off Windows. The mirror case (any other platform short-
// circuits) is covered by the last test in this block.
const WIN = { platform: 'win32' };

test('a throwing wsl.exe does not take the host roots down with it', async () => {
  const res = await detect.detectAll({
    ...WIN,
    probeWsl: () => { throw new Error('spawn EPERM'); }
  });
  assert.strictEqual(res.roots.length, hostCount());
  assert.strictEqual(res.wsl.error, 'spawn EPERM');
  assert.strictEqual(res.wsl.skipped, false);
});

test('a rejected probe is a result, not an exception', async () => {
  const res = await detect.detectAll({
    ...WIN,
    probeWsl: async () => { throw new Error('timed out'); }
  });
  assert.strictEqual(res.roots.length, hostCount());
  assert.strictEqual(res.wsl.error, 'timed out');
});

test('an unavailable wsl.exe is reported instead of searched', async () => {
  let probed = false;
  const res = await detect.detectAll({
    ...WIN,
    wslAvailability: { ok: false, reason: 'PROGRAM BLOCKED BY SECURITY POLICY' },
    probeWsl: () => { probed = true; return []; }
  });
  assert.strictEqual(probed, false, 'must not enumerate a distro it cannot reach');
  assert.strictEqual(res.wsl.error, 'PROGRAM BLOCKED BY SECURITY POLICY');
  assert.strictEqual(res.roots.length, hostCount());
});

test('off Windows the WSL half is skipped, with the reason said out loud', async () => {
  // Whatever this machine is, ask for the other answer.
  const other = process.platform === 'win32' ? 'linux' : 'darwin';
  let probed = false;
  const res = await detect.detectAll({
    platform: other,
    probeWsl: () => { probed = true; return [{ id: 'x', path: 'x' }]; }
  });
  assert.strictEqual(probed, false, 'nothing to enumerate on a platform without WSL');
  assert.strictEqual(res.wsl.skipped, true);
  assert.match(res.wsl.reason, /not running on Windows/);
  assert.strictEqual(res.roots.length, hostCount(), 'host roots are unaffected');
});

test('--no-wsl skips detection and says so', async () => {
  let probed = false;
  const res = await detect.detectAll({ wsl: false, probeWsl: () => { probed = true; return []; } });
  assert.strictEqual(probed, false);
  assert.strictEqual(res.wsl.skipped, true);
  assert.deepStrictEqual(res.wsl.roots, []);
  assert.strictEqual(res.roots.length, hostCount());
  assert.match(res.wsl.reason, /--no-wsl/);
});

test('the skip reason names the switch that was actually used', async () => {
  const res = await detect.detectAll({ wsl: false, skipReason: 'SKILLTIDY_NO_WSL' });
  assert.match(res.wsl.reason, /SKILLTIDY_NO_WSL/);
});

test('distro roots are appended after the host roots', async () => {
  const res = await detect.detectAll({
    ...WIN,
    probeWsl: async () => [{ id: 'wsl-ubuntu-claude', path: '\\\\wsl.localhost\\Ubuntu\\home\\u\\.claude\\skills' }]
  });
  assert.strictEqual(res.roots.length, hostCount() + 1);
  assert.strictEqual(res.roots[res.roots.length - 1].id, 'wsl-ubuntu-claude');
  assert.strictEqual(res.wsl.error, null);
});

test('runWsl resolves - never rejects - when wsl.exe cannot start', async () => {
  // The contract the whole fallback rests on. On a machine where wsl.exe works
  // this returns ok:true; where it is missing or blocked it returns ok:false.
  // Either way it must settle, so callers cannot be crashed or left hanging.
  const r = await wsl.runWsl(['-l', '-q'], { timeout: 5000 });
  assert.strictEqual(typeof r.ok, 'boolean');
  assert.strictEqual(typeof r.out, 'string');
  if (!r.ok) assert.ok(r.err, 'a failed call must carry a reason');
});

/* Detection must cover the XDG data dir: skills installed into
 * `~/.local/share/agent-skills` belong to no single agent tool, and they sit
 * directly inside the folder instead of under a `skills/` segment, so every
 * other candidate in TOOL_HOMES misses them. */

async function withFakeWsl(fn) {
  const saved = {
    listDistros: wsl.listDistros,
    homeDir: wsl.homeDir,
    existsFromHome: wsl.existsFromHome
  };
  try {
    return await fn();
  } finally {
    Object.assign(wsl, saved);
  }
}

test('a skill installer under ~/.local/share is detected in a distro', async () => {
  await withFakeWsl(async () => {
    wsl.listDistros = async () => ['Ubuntu'];
    wsl.homeDir = async () => '/home/u';
    wsl.existsFromHome = async (distro, rel) => rel === '.local/share/agent-skills';

    const roots = await detect.detectWsl(WIN);
    assert.strictEqual(roots.length, 1, 'the XDG folder is a root, the rest are absent');
    const r = roots[0];
    assert.strictEqual(r.id, 'wsl-ubuntu-agent-skills');
    assert.strictEqual(r.scope, 'global');
    assert.strictEqual(r.path, '\\\\wsl.localhost\\Ubuntu\\home\\u\\.local\\share\\agent-skills');
  });
});

test('a distro that cannot report $HOME contributes no roots, and docker-desktop is ignored', async () => {
  await withFakeWsl(async () => {
    const asked = [];
    wsl.listDistros = async () => ['docker-desktop', 'Ubuntu', 'Debian'];
    wsl.homeDir = async (distro) => (distro === 'Debian' ? null : '/home/u');
    wsl.existsFromHome = async (distro, rel) => {
      asked.push(`${distro}:${rel}`);
      return distro === 'Ubuntu' && rel === '.claude/skills';
    };
    wsl.probeFromHome = async () => false;

    const roots = await detect.detectWsl(WIN);
    assert.deepStrictEqual(roots.map((r) => r.id), ['wsl-ubuntu-claude-code'],
      'docker-desktop is filtered before it is asked anything, Debian has no home');
    assert.ok(!asked.some((x) => x.startsWith('docker-desktop')), 'never probe a distro we already dropped');
    assert.strictEqual(roots[0].label, 'WSL Ubuntu / Claude Code (global)');
    assert.strictEqual(roots[0].device, 'WSL Ubuntu');
  });
});

test('a project hint becomes a disabled root when it holds no skills tree', async () => {
  await withFakeWsl(async () => {
    wsl.listDistros = async () => ['Ubuntu'];
    wsl.homeDir = async () => '/home/u';
    wsl.existsFromHome = async (distro, rel) => rel === 'pros';
    wsl.probeFromHome = async (distro, rel) => rel === 'pros';

    const roots = await detect.detectWsl(WIN);
    assert.strictEqual(roots.length, 1);
    assert.strictEqual(roots[0].id, 'wsl-ubuntu-pros-projects');
    assert.strictEqual(roots[0].scope, 'project');
    assert.strictEqual(roots[0].maxDepth, 8);
    assert.strictEqual(roots[0].enabled, true, 'a probe that found `skills` enables the root');

    wsl.probeFromHome = async () => false;
    const again = await detect.detectWsl(WIN);
    assert.strictEqual(again[0].enabled, false, 'and a miss leaves it off, not scanning for nothing');
  });
});

test('a skill directly inside the XDG folder reads as global', () => {
  const base = '\\\\wsl.localhost\\Ubuntu\\home\\u\\.local\\share\\agent-skills';
  const r = classify(base + '\\agy-review', { id: 'x', path: base, scope: 'global' });
  assert.strictEqual(r.isGlobal, true, 'there is no `skills/` segment to rely on here');
});

/* init only enables a project folder when a skills tree is actually inside it;
 * the guess has to stay cheap, so it looks three levels down and no further. */

test('looksLikeSkillsTree finds a tree near the top and refuses to dig for one', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-hint-'));
  try {
    fs.mkdirSync(path.join(root, 'proj', 'skills'), { recursive: true });
    assert.strictEqual(detect.looksLikeSkillsTree(root), true, 'one level down is typical');

    const deep = fs.mkdtempSync(path.join(os.tmpdir(), 'st-hint-deep-'));
    fs.mkdirSync(path.join(deep, 'a', 'b', 'c', 'd', 'e', 'skills'), { recursive: true });
    assert.strictEqual(detect.looksLikeSkillsTree(deep), false, 'a folder that deep is not the project');
    fs.rmSync(deep, { recursive: true, force: true });

    const deps = fs.mkdtempSync(path.join(os.tmpdir(), 'st-hint-dep-'));
    fs.mkdirSync(path.join(deps, 'node_modules', 'pkg', 'skills'), { recursive: true });
    assert.strictEqual(detect.looksLikeSkillsTree(deps), false, 'a dependency is not a skills tree');
    fs.rmSync(deps, { recursive: true, force: true });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
