'use strict';

/**
 * Drift is "how many commits the repository made after this skill was last
 * touched", and every test until now passed `{ git: false }` to keep the suite
 * fast. That left the whole drift pass unexercised: the filter that skips
 * worktrees, vendor packs and disabled skills, and the arithmetic that turns
 * `rev-list` into a count. A commit count is the product's headline number, so
 * it runs against real git here.
 *
 * The suite skips, rather than fails, when git is not usable on the machine.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const gitLib = require('../lib/git');

// git answers with real paths; os.tmpdir() on macOS is a symlinked /var.
// Resolve the temporary directory once so a comparison here is about naming a
// repository and not about the filesystem's spelling of it.
const tmpdir = (prefix) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

/** Do two spellings name the same directory? git and the OS disagree on form. */
const samePath = (a, b) => {
  const norm = (p) => path.resolve(String(p || '')).replace(/\\/g, '/').replace(/\/+$/, '');
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  return fold(norm(a)) === fold(norm(b));
};
const { scan } = require('../lib/engine');

function git(cwd, args) {
  return execFileSync('git', [
    '-c', 'user.email=test@example.com',
    '-c', 'user.name=test',
    '-c', 'commit.gpgsign=false',
    ...args
  ], { cwd, stdio: 'pipe', encoding: 'utf8', timeout: 30000 });
}

function gitAvailable() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

const NO_GIT = !gitAvailable() && 'git not available';

function mkSkill(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: test skill\n---\n\nbody\n`);
}

test('drift counts the commits that landed after the skill was touched', { skip: NO_GIT }, async () => {
  const base = tmpdir('st-drift-');
  const repo = path.join(base, 'billing-api');
  const skillDir = path.join(repo, '.claude', 'skills', 'deploy');
  try {
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'README.md'), '# billing\n');
    mkSkill(skillDir, 'deploy');
    git(repo, ['init', '-q']);
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'add the deploy skill']);

    for (const n of [1, 2, 3]) {
      fs.writeFileSync(path.join(repo, `change-${n}.txt`), String(n));
      git(repo, ['add', '.']);
      git(repo, ['commit', '-q', '-m', `change ${n}`]);
    }

    const cfg = {
      roots: [{ id: 'p', path: base, scope: 'project', device: 'test', kind: 'mine', enabled: true, label: 'base' }],
      vendorPatterns: [],
      skipDirs: ['.git'],
      git: { enabled: true, wsl: true }
    };

    const res = await scan(cfg);
    const s = res.skills.find((x) => x.name === 'deploy');
    assert.ok(s, 'the skill should be in the scan');
    assert.strictEqual(s.driftCommits, 3, 'three commits after the one that added it');
    assert.match(s.skillCommit, /^[0-9a-f]{7}$/, 'the commit that touched the skill, short form');
    assert.ok(s.skillCommitAt > 0, 'the commit time is carried, not just the sha');
    assert.ok(s.projectHeadAt >= s.skillCommitAt);
    assert.strictEqual(typeof s.driftDays, 'number');
    assert.ok(s.repository === undefined || typeof s.repository === 'string');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a vendor pack and a disabled skill are not given a drift number', { skip: NO_GIT }, async () => {
  const base = tmpdir('st-drift2-');
  const repo = path.join(base, 'everything-claude-code');
  try {
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'README.md'), '# vendor\n');
    // A vendor skill and an off skill: one is somebody else's history, the other
    // is not loaded at all - neither has a "you are behind" number that means
    // anything.
    mkSkill(path.join(repo, 'skills', 'tdd'), 'tdd');
    const offDir = path.join(base, 'mine', '.claude', 'skills', 'parked');
    fs.mkdirSync(offDir, { recursive: true });
    fs.writeFileSync(path.join(offDir, 'SKILL.md.disabled'), '---\nname: parked\n---\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'init']);
    fs.writeFileSync(path.join(repo, 'later.txt'), 'x');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'later']);

    const cfg = {
      roots: [
        { id: 'p', path: base, scope: 'project', device: 'test', kind: 'mine', enabled: true, label: 'base' }
      ],
      vendorPatterns: ['/everything-claude-code/'],
      skipDirs: ['.git'],
      git: { enabled: true, wsl: true }
    };

    const res = await scan(cfg);
    const vendor = res.skills.find((x) => x.name === 'tdd');
    const off = res.skills.find((x) => x.name === 'parked');
    assert.ok(vendor && off);
    assert.strictEqual(vendor.kind, 'vendor');
    assert.strictEqual(vendor.driftCommits, null, 'someone else\'s repo is not your drift');
    assert.strictEqual(off.disabled, true);
    assert.strictEqual(off.driftCommits, null, 'an off skill is not loaded, so it cannot be behind');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('drift is skipped when the config asks for it', { skip: NO_GIT }, async () => {
  const base = tmpdir('st-drift3-');
  const repo = path.join(base, 'quiet');
  try {
    fs.mkdirSync(repo, { recursive: true });
    mkSkill(path.join(repo, '.claude', 'skills', 'a'), 'a');
    git(repo, ['init', '-q']);
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'init']);

    const cfg = {
      roots: [{ id: 'p', path: base, scope: 'project', device: 'test', kind: 'mine', enabled: true, label: 'base' }],
      vendorPatterns: [], skipDirs: ['.git'], git: { enabled: false }
    };
    const res = await scan(cfg);
    assert.strictEqual(res.skills[0].driftCommits, null);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

/* The git helpers the scan leans on, each with its "no repo here" answer. */

test('a machine with no usable git reports no drift instead of failing the scan', async () => {
  // Blocked by policy, missing, or a PATH shim that exits without printing a
  // version: all of them mean "no drift numbers today", never "the scan broke".
  const saved = { path: process.env.PATH, git: process.env.SKILLTIDY_GIT };
  delete process.env.SKILLTIDY_GIT;
  process.env.PATH = '';
  gitLib.resetGitBin();
  try {
    assert.strictEqual(await gitLib.repoTop('/tmp'), null);
    assert.strictEqual((await gitLib.drift([{ dir: '/tmp', projectPath: '/tmp' }])).size, 0);
    assert.deepStrictEqual(await gitLib.remotes(['/tmp']), new Map([['/tmp', null]]));
  } finally {
    if (saved.path === undefined) delete process.env.PATH;
    else process.env.PATH = saved.path;
    if (saved.git !== undefined) process.env.SKILLTIDY_GIT = saved.git;
    gitLib.resetGitBin();
  }
});

test('remotes tells a repo with no remote from a folder that is not a repo', { skip: NO_GIT }, async () => {
  const base = tmpdir('st-remotes-');
  try {
    const withRemote = path.join(base, 'published');
    const localOnly = path.join(base, 'local-only');
    const plain = path.join(base, 'plain');
    fs.mkdirSync(withRemote, { recursive: true });
    fs.mkdirSync(localOnly, { recursive: true });
    fs.mkdirSync(plain, { recursive: true });

    git(withRemote, ['init', '-q']);
    git(withRemote, ['remote', 'add', 'origin', 'https://github.com/me/published.git']);
    git(localOnly, ['init', '-q']);

    const map = await gitLib.remotes([withRemote, localOnly, plain]);
    assert.strictEqual(map.get(withRemote).url, 'https://github.com/me/published.git');
    assert.deepStrictEqual(map.get(localOnly).url, '', 'a repo with no remote is not "not a repo"');
    assert.strictEqual(map.get(plain), null, 'and a plain folder is its own answer');
    assert.ok(map.get(localOnly).top, 'the toplevel still comes back');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('commonDirs on a worktree names the repository it was cut from', { skip: NO_GIT }, async () => {
  const base = tmpdir('st-common-');
  const repo = path.join(base, 'api');
  const wt = path.join(base, 'wt');
  try {
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, 'README.md'), '# api\n');
    git(repo, ['init', '-q']);
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'init']);
    git(repo, ['worktree', 'add', '-q', '-b', 'feature', wt]);

    const map = await gitLib.commonDirs([repo, wt]);
    const main = map.get(repo);
    const branch = map.get(wt);
    assert.ok(main && branch);
    // git answers with forward slashes and, on a case-insensitive filesystem,
    // maybe a different case: compare what the two spellings mean, not the bytes.
    assert.ok(samePath(branch.top, wt), `the checkout is the worktree, got top=${JSON.stringify(branch.top)} want=${JSON.stringify(wt)}`);
    assert.ok(samePath(branch.root, repo), `the repository is the one it came from, got root=${JSON.stringify(branch.root)} want=${JSON.stringify(repo)}`);
    assert.strictEqual(branch.branch, 'feature');
    assert.ok(samePath(main.root, main.top), 'the main checkout is its own repository');

    // The thin wrapper callers kept from before `commonInfo` existed.
    assert.ok(samePath(await gitLib.commonDir(wt), repo));

    const plain = path.join(base, 'not-a-repo');
    fs.mkdirSync(plain, { recursive: true });
    assert.strictEqual(await gitLib.commonDir(plain), null, 'outside a repo there is no root to name');
    assert.strictEqual((await gitLib.commonDirs([plain])).get(plain), null);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
