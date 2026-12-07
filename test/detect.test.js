'use strict';

const test = require('node:test');
const assert = require('node:assert');
const detect = require('../lib/detect');
const wsl = require('../lib/adapters/wsl');
const { classify } = require('../lib/engine');

// detectHost() depends on the machine, so every assertion is relative to it.
const hostCount = () => detect.detectHost().length;

test('a throwing wsl.exe does not take the host roots down with it', async () => {
  const res = await detect.detectAll({
    probeWsl: () => { throw new Error('spawn EPERM'); }
  });
  assert.strictEqual(res.roots.length, hostCount());
  assert.strictEqual(res.wsl.error, 'spawn EPERM');
  assert.strictEqual(res.wsl.skipped, false);
});

test('a rejected probe is a result, not an exception', async () => {
  const res = await detect.detectAll({
    probeWsl: async () => { throw new Error('timed out'); }
  });
  assert.strictEqual(res.roots.length, hostCount());
  assert.strictEqual(res.wsl.error, 'timed out');
});

test('an unavailable wsl.exe is reported instead of searched', async () => {
  let probed = false;
  const res = await detect.detectAll({
    wslAvailability: { ok: false, reason: 'PROGRAM BLOCKED BY SECURITY POLICY' },
    probeWsl: () => { probed = true; return []; }
  });
  assert.strictEqual(probed, false, 'must not enumerate a distro it cannot reach');
  assert.strictEqual(res.wsl.error, 'PROGRAM BLOCKED BY SECURITY POLICY');
  assert.strictEqual(res.roots.length, hostCount());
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

    const roots = await detect.detectWsl();
    assert.strictEqual(roots.length, 1, 'the XDG folder is a root, the rest are absent');
    const r = roots[0];
    assert.strictEqual(r.id, 'wsl-ubuntu-agent-skills');
    assert.strictEqual(r.scope, 'global');
    assert.strictEqual(r.path, '\\\\wsl.localhost\\Ubuntu\\home\\u\\.local\\share\\agent-skills');
  });
});

test('a skill directly inside the XDG folder reads as global', () => {
  const base = '\\\\wsl.localhost\\Ubuntu\\home\\u\\.local\\share\\agent-skills';
  const r = classify(base + '\\agy-review', { id: 'x', path: base, scope: 'global' });
  assert.strictEqual(r.isGlobal, true, 'there is no `skills/` segment to rely on here');
});
