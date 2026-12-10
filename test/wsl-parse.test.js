'use strict';

/**
 * The WSL adapter talks to `wsl.exe` and hands back tab-separated lines with
 * base64 fields and a `\x01` placeholder for newlines. None of that can be
 * exercised off Windows - the bodies return early - but all of it is parsing,
 * and parsing is where the mistakes hide. So the parsers are pure functions now
 * and are tested here, on every platform.
 *
 * Real samples, not tidy ones: a path with a tab is impossible, a path with a
 * space is not, and a truncated line must be skipped rather than crash a scan.
 */

const test = require('node:test');
const assert = require('node:assert');

const wsl = require('../lib/adapters/wsl');

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

test('wsl.exe -l -q is UTF-16LE, and a UTF-8 answer still reads', () => {
  const utf16 = Buffer.from('\uFEFFUbuntu\nDebian\n', 'utf16le');
  assert.deepStrictEqual(wsl.parseDistros(wsl.decodeWsl(utf16)), ['Ubuntu', 'Debian']);

  const utf8 = Buffer.from('Ubuntu\n', 'utf8');
  assert.strictEqual(wsl.decodeWsl(utf8), 'Ubuntu\n', 'a short buffer is not mistaken for UTF-16');
});

test('distro names are trimmed and blank lines dropped', () => {
  assert.deepStrictEqual(wsl.parseDistros('\r\nUbuntu \r\n\r\nDebian\r\n'), ['Ubuntu', 'Debian']);
  assert.deepStrictEqual(wsl.parseDistros(''), []);
  assert.deepStrictEqual(wsl.parseDistros(null), []);
});

test('a find line becomes one entry, enabled or disabled, with its head', () => {
  const meta = [
    '1770257592.5\t3211\t/home/u/.local/share/agent-skills/agy-review/SKILL.md',
    '1770257600\t10\t/home/u/.claude/skills/parked/SKILL.md.disabled'
  ].join('\n');
  const heads = [
    '/home/u/.local/share/agent-skills/agy-review/SKILL.md\t---\x01name: agy-review\x01---'
  ].join('\n');

  const got = wsl.parseListOutput(meta, heads, 'Ubuntu');
  assert.strictEqual(got.length, 2);
  assert.strictEqual(got[0].dir, '\\\\wsl.localhost\\Ubuntu\\home\\u\\.local\\share\\agent-skills\\agy-review');
  assert.strictEqual(got[0].file, 'SKILL.md');
  assert.strictEqual(got[0].disabled, false);
  assert.strictEqual(got[0].mtime, 1770257592500);
  assert.strictEqual(got[0].size, 3211);
  assert.strictEqual(got[0].head, '---\nname: agy-review\n---', 'the newline placeholder is restored');
  assert.strictEqual(got[1].file, 'SKILL.md.disabled');
  assert.strictEqual(got[1].disabled, true);
  assert.strictEqual(got[1].head, '', 'a file with no head line still becomes an entry');
});

test('a truncated find line is skipped instead of becoming a skill with no name', () => {
  const meta = ['1770257592.5\t3211'].join('\n');
  assert.deepStrictEqual(wsl.parseListOutput(meta, '', 'Ubuntu'), []);
});

test('the drift answer keeps a missing commit count missing', () => {
  const out = [
    `SD\t${b64('/home/u/pros/api/.claude/skills/deploy')}\tdeadbeefcafe\t1770257592\t3\t1770257999`,
    `SD\t${b64('/home/u/pros/quiet')}\teee0000\t1770257000\t\t1770257000`,
    'SD\tonly-two-fields',
    'not a drift line at all'
  ].join('\n');

  const map = wsl.parseDriftOutput(out);
  assert.strictEqual(map.size, 2, 'the malformed and unrelated lines are ignored');
  const deploy = map.get('/home/u/pros/api/.claude/skills/deploy');
  assert.strictEqual(deploy.lastSha, 'deadbee', 'the short sha is what the dashboard shows');
  assert.strictEqual(deploy.lastAt, 1770257592000);
  assert.strictEqual(deploy.commitsAfter, 3);
  assert.strictEqual(deploy.headAt, 1770257999000);

  const quiet = map.get('/home/u/pros/quiet');
  assert.strictEqual(quiet.commitsAfter, null, 'an unreadable count is unknown, not zero');
});

test('a remote with no origin keeps the repo and says the url is empty', () => {
  const out = [
    `RM\t${b64('/home/u/pros/api')}\t/home/u/pros/api\thttps://github.com/mattpocock/skills.git`,
    `RM\t${b64('/home/u/pros/local')}\t/home/u/pros/local\t`
  ].join('\n');

  const map = wsl.parseRemotesOutput(out);
  assert.strictEqual(map.size, 2);
  assert.strictEqual(map.get('/home/u/pros/api').url, 'https://github.com/mattpocock/skills.git');
  assert.strictEqual(map.get('/home/u/pros/local').top, '/home/u/pros/local');
  assert.strictEqual(map.get('/home/u/pros/local').url, '', 'local-only work is not "not a repo"');
});

test('the common-dir answer strips .git from the root and keeps a slashy branch whole', () => {
  const out = [
    `CM\t${b64('/home/u/pros/api/.worktrees/wt')}\t/home/u/pros/api/.git\t/home/u/pros/api/.worktrees/wt\t${b64('feat/orders')}`,
    `CM\t${b64('/home/u/pros/api')}\t/home/u/pros/api/.git\t/home/u/pros/api\t${b64('HEAD')}`,
    `CM\t${b64('/home/u/x')}\t\t/home/u/x\t${b64('main')}`,
    'CM\tbroken'
  ].join('\n');

  const map = wsl.parseCommonDirsOutput(out);
  assert.strictEqual(map.size, 2, 'a line with no root names nothing, and a truncated line is dropped');
  assert.deepStrictEqual(map.get('/home/u/pros/api/.worktrees/wt'), {
    top: '/home/u/pros/api/.worktrees/wt',
    root: '/home/u/pros/api',
    branch: 'feat/orders'
  });
  assert.strictEqual(map.get('/home/u/pros/api').branch, '', 'a detached HEAD is not a branch name');
});

test('the adapter reports itself unusable off Windows instead of pretending it worked', async () => {
  if (process.platform === 'win32') return; // the real thing is exercised on Windows
  const a = await wsl.available();
  assert.strictEqual(a.ok, false);
  assert.match(a.reason, /not running on Windows/);
  assert.deepStrictEqual(await wsl.list('\\\\wsl.localhost\\Ubuntu\\home\\u\\.claude\\skills'), []);
  assert.strictEqual(await wsl.homeDir('Ubuntu'), null);
  assert.strictEqual(await wsl.existsFromHome('Ubuntu', '.claude'), false);
  assert.strictEqual((await wsl.drift('Ubuntu', ['/x'])).size, 0);
  assert.strictEqual((await wsl.remotes('Ubuntu', ['/x'])).size, 0);
  assert.strictEqual((await wsl.commonDirs('Ubuntu', ['/x'])).size, 0);
  await assert.rejects(() => wsl.rename('Ubuntu', '/a', '/b'), /Windows only/);
});
