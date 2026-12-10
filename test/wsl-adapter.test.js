'use strict';

/**
 * The WSL adapter's contract is narrow: build a shell script, read a line
 * format back. Both halves used to be Windows-only, which meant nothing on the
 * Linux CI runner ever looked at them - including the quoting that keeps a path
 * with a space or a quote from breaking the script.
 *
 * These tests feed the adapter an answer instead of a distro: `run` is the seam.
 */

const test = require('node:test');
const assert = require('node:assert');

const wsl = require('../lib/adapters/wsl');

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const UNC = '\\\\wsl.localhost\\Ubuntu\\home\\u\\.claude\\skills';
const fake = (answer) => async () => ({ ok: true, out: answer, err: null });

test('list asks for both manifests, honours skipDirs and depth, and parses the answer', async () => {
  let metaScript = '';
  let headScript = '';
  const run = async (distro, script) => {
    if (script.includes('-printf')) { metaScript = script; return { ok: true, out: '1770257592.5\t12\t/home/u/.claude/skills/one/SKILL.md\n', err: null }; }
    headScript = script;
    return { ok: true, out: '/home/u/.claude/skills/one/SKILL.md\t---\x01name: one\x01---\n', err: null };
  };

  const got = await wsl.list(UNC, { run, isWin: true, maxDepth: 4, skipDirs: ['node_modules'] });
  assert.strictEqual(got.length, 1);
  assert.strictEqual(got[0].dir, '\\\\wsl.localhost\\Ubuntu\\home\\u\\.claude\\skills\\one');
  assert.strictEqual(got[0].head, '---\nname: one\n---');

  assert.match(metaScript, /-maxdepth 4/, 'the depth limit reaches the script');
  assert.match(metaScript, /SKILL\.md\.disabled/, 'a disabled skill is listed too');
  assert.match(metaScript, /-not -path '\*\/node_modules\/\*'/, 'and skipDirs is quoted into it');
  assert.match(headScript, /awk/, 'the head is fetched in a second pass, not a second walk');
});

test('list says no to a path that is not a WSL UNC path, and to a machine without WSL', async () => {
  const run = async () => { throw new Error('must not run'); };
  assert.deepStrictEqual(await wsl.list('C:/Users/me/.claude/skills', { run, isWin: true }), []);
  assert.deepStrictEqual(await wsl.list(UNC, { run, isWin: false }), []);
});

test('rename reports the new stat, and a failed mv is an error, not a result', async () => {
  const ok = await wsl.rename('Ubuntu', '/a/SKILL.md', '/a/SKILL.md.disabled', {
    isWin: true, run: fake('1770257592 3211\n')
  });
  assert.deepStrictEqual(ok, { mtime: 1770257592000, size: 3211 });

  await assert.rejects(
    () => wsl.rename('Ubuntu', '/a', '/b', { isWin: true, run: async () => ({ ok: false, out: '', err: 'permission denied' }) }),
    /permission denied/
  );
  await assert.rejects(
    () => wsl.rename('Ubuntu', '/a', '/b', { isWin: true, run: fake('   ') }),
    /rename failed/,
    'an empty answer is a failure even when the exit code was fine'
  );
});

test('homeDir is asked once per distro, and a non-absolute answer is remembered as unknown', async () => {
  let calls = 0;
  const run = async () => { calls++; return { ok: true, out: '/home/jeffery\n', err: null }; };
  const first = await wsl.homeDir('Cache-Test', { run, isWin: true });
  const second = await wsl.homeDir('Cache-Test', { run, isWin: true });
  assert.strictEqual(first, '/home/jeffery');
  assert.strictEqual(second, '/home/jeffery');
  assert.strictEqual(calls, 1, 'one wsl.exe call per distro, then the cache answers');

  const bad = await wsl.homeDir('Cache-Bad', { isWin: true, run: async () => ({ ok: true, out: 'not a path', err: null }) });
  assert.strictEqual(bad, null, 'a shell that echoed something else is not a home directory');
});

test('existsFromHome and probeFromHome read the shell answer, not the exit code', async () => {
  const yes = { isWin: true, run: fake('yes\n') };
  const no = { isWin: true, run: fake('') };
  assert.strictEqual(await wsl.existsFromHome('Ubuntu', '.claude', yes), true);
  assert.strictEqual(await wsl.existsFromHome('Ubuntu', '.claude', no), false);
  assert.strictEqual(await wsl.probeFromHome('Ubuntu', 'pros', { isWin: true, run: fake('/home/u/pros/app/skills\n') }), true);
  assert.strictEqual(await wsl.probeFromHome('Ubuntu', 'pros', no), false);
});

test('drift splits a long list into batches instead of one enormous command line', async () => {
  const scripts = [];
  const run = async (distro, script) => {
    scripts.push(script);
    // Answer for whichever directories this batch asked about.
    const asked = [...script.matchAll(/for b in (.*?); do/gs)][0][1].split(' ');
    const lines = asked.map((k) => {
      const dir = Buffer.from(k, 'base64').toString('utf8');
      return `SD\t${k}\tdeadbeef\t1770257592\t2\t1770257999\t${dir ? '' : ''}`.trim();
    });
    return { ok: true, out: lines.join('\n') + '\n', err: null };
  };

  const dirs = ['/a/one', '/a/two', '/a/three'];
  const map = await wsl.drift('Ubuntu', dirs, { run, isWin: true, chunk: 2 });
  assert.strictEqual(scripts.length, 2, 'three directories at two per call');
  assert.strictEqual(map.size, 3, 'the batches are merged into one answer');
  assert.strictEqual(map.get('/a/three').commitsAfter, 2);
});

test('drift and the remote lookups do nothing at all when the list is empty', async () => {
  const run = async () => { throw new Error('must not run'); };
  assert.strictEqual((await wsl.drift('Ubuntu', [], { run, isWin: true })).size, 0);
  assert.strictEqual((await wsl.remotes('Ubuntu', [], { run, isWin: true })).size, 0);
  assert.strictEqual((await wsl.commonDirs('Ubuntu', [], { run, isWin: true })).size, 0);
});

test('remotes and commonDirs hand back the maps the parsers built', async () => {
  const remotes = await wsl.remotes('Ubuntu', ['/home/u/pros/api'], {
    isWin: true,
    run: fake(`RM\t${b64('/home/u/pros/api')}\t/home/u/pros/api\thttps://github.com/me/app.git\n`)
  });
  assert.strictEqual(remotes.get('/home/u/pros/api').url, 'https://github.com/me/app.git');

  const common = await wsl.commonDirs('Ubuntu', ['/home/u/pros/api/.worktrees/wt'], {
    isWin: true,
    run: fake(`CM\t${b64('/home/u/pros/api/.worktrees/wt')}\t/home/u/pros/api/.git\t/home/u/pros/api/.worktrees/wt\t${b64('feat/orders')}\n`)
  });
  assert.strictEqual(common.get('/home/u/pros/api/.worktrees/wt').root, '/home/u/pros/api');
  assert.strictEqual(common.get('/home/u/pros/api/.worktrees/wt').branch, 'feat/orders');
});

test('available turns a UTF-16 distro list into names, and a silent wsl.exe into a reason', async () => {
  const ok = await wsl.available({
    isWin: true,
    runWsl: async () => ({ ok: true, out: wsl.decodeWsl(Buffer.from('\uFEFFUbuntu\nDebian\n', 'utf16le')), err: null })
  });
  assert.deepStrictEqual(ok, { ok: true, distros: ['Ubuntu', 'Debian'], reason: null });

  const blocked = await wsl.available({
    isWin: true,
    runWsl: async () => ({ ok: false, out: '', err: 'PROGRAM BLOCKED BY SECURITY POLICY' })
  });
  assert.strictEqual(blocked.ok, false);
  assert.match(blocked.reason, /BLOCKED/);

  const silent = await wsl.available({ isWin: true, runWsl: async () => ({ ok: false, out: '', err: '' }) });
  assert.match(silent.reason, /no output/, 'an empty failure still has to explain itself');
});

test('listDistros passes the seam through, so detection can be stubbed', async () => {
  const distros = await wsl.listDistros({ isWin: true, runWsl: async () => ({ ok: true, out: 'Ubuntu\n', err: null }) });
  assert.deepStrictEqual(distros, ['Ubuntu']);
});
