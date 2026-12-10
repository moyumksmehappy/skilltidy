'use strict';

/**
 * A worktree made with `git worktree add ../wt` leaves no `worktrees/` segment
 * in its path, so the scanner cannot tell it from an ordinary checkout. The
 * project name has to come from git: the repository the worktree was cut from.
 *
 * This runs real git against a throwaway repo. If git is not usable here the
 * test skips rather than failing the suite.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { scan } = require('../lib/engine');

/**
 * `mkdtemp` hands back the path the OS was asked for, `git rev-parse` hands
 * back the real one: on macOS `os.tmpdir()` is under `/var`, which is a symlink
 * to `/private/var`, so two names for one folder. Resolve once, up front, and
 * the comparisons below are about the behaviour and not about the filesystem's
 * spelling.
 */
function tmpdir(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function git(cwd, args) {
  return execFileSync('git', [
    '-c', 'user.email=test@example.com',
    '-c', 'user.name=test',
    '-c', 'commit.gpgsign=false',
    ...args
  ], { cwd, stdio: 'ignore', timeout: 30000 });
}

function gitAvailable() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

test('a worktree outside the repo is named after the repo it came from', { skip: !gitAvailable() && 'git not available' }, () => {
  const base = tmpdir('st-wt-');
  const repo = path.join(base, 'billing-api');
  const wt = path.join(base, 'wt-feature');

  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), '# billing\n');
  git(repo, ['init', '-q']);
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'init']);
  // A branch checkout next to the repo, not under a `worktrees/` folder.
  git(repo, ['worktree', 'add', '-q', '-b', 'feature', wt]);

  const skillDir = path.join(wt, '.agents', 'skills', 'deploy');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: deploy\ndescription: ship it\n---\n');

  const cfg = {
    roots: [{ id: 'p', path: base, scope: 'project', device: 'test', kind: 'mine', enabled: true, label: 'base' }],
    vendorPatterns: [],
    skipDirs: ['.git']
  };

  return scan(cfg, { git: false }).then((res) => {
    const s = res.skills.find((x) => x.name === 'deploy');
    const seen = () => `project=${JSON.stringify(s.project)} folder=${JSON.stringify(s.folder)} `
      + `worktree=${s.worktree} name=${JSON.stringify(s.worktreeName)} `
      + `folder2=${JSON.stringify(s.worktreeFolder)} repoMain=${JSON.stringify(s.repoMain)} `
      + `repoTop=${JSON.stringify(s.repoTop)} dir=${JSON.stringify(s.dir)}`;
    assert.ok(s, 'the skill in the worktree should have been scanned');
    assert.strictEqual(s.project, 'billing-api',
      `the project is the repository, not the branch folder: ${seen()}`);
    assert.strictEqual(s.folder, '.agents/skills',
      `the folder is relative to the checkout the skill actually lives in: ${seen()}`);
    assert.strictEqual(s.worktree, true,
      `a second toplevel means a checkout of a branch, even without a worktrees/ segment: ${seen()}`);
    assert.strictEqual(s.worktreeName, 'feature',
      `the branch is the readable label, not the arbitrary folder name: ${seen()}`);
    assert.strictEqual(s.worktreeFolder, 'wt-feature', seen());
    assert.ok(/billing-api$/.test(s.repoMain), 'repoMain points at the repository: ' + seen());

    fs.rmSync(base, { recursive: true, force: true });
  });
});

test('a worktree under .worktrees/ is still recognised as one', { skip: !gitAvailable() && 'git not available' }, () => {
  // The path heuristic collapses `.worktrees/<branch>` into the repository, so
  // the project-level probe sees the main checkout and cannot tell. Only asking
  // git from the skill's own folder recovers it.
  const base = tmpdir('st-wt2-');
  const repo = path.join(base, 'orders-api');
  const wt = path.join(repo, '.worktrees', 'feat-orders');

  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), '# orders\n');
  git(repo, ['init', '-q']);
  git(repo, ['add', '.']);
  git(repo, ['commit', '-q', '-m', 'init']);
  git(repo, ['worktree', 'add', '-q', '-b', 'feat/orders', wt]);

  const skillDir = path.join(wt, '.claude', 'skills', 'ship');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: ship\n---\n');

  const cfg = {
    roots: [{ id: 'p', path: base, scope: 'project', device: 'test', kind: 'mine', enabled: true, label: 'base' }],
    vendorPatterns: [],
    skipDirs: ['.git']
  };

  return scan(cfg, { git: false }).then((res) => {
    const s = res.skills.find((x) => x.name === 'ship');
    const seen = () => `project=${JSON.stringify(s.project)} folder=${JSON.stringify(s.folder)} `
      + `worktree=${s.worktree} name=${JSON.stringify(s.worktreeName)} `
      + `folder2=${JSON.stringify(s.worktreeFolder)} repoMain=${JSON.stringify(s.repoMain)} `
      + `repoTop=${JSON.stringify(s.repoTop)} dir=${JSON.stringify(s.dir)}`;
    assert.ok(s, 'the skill in the worktree should have been scanned');
    assert.strictEqual(s.worktree, true, seen());
    assert.strictEqual(s.worktreeName, 'feat/orders', seen());
    assert.strictEqual(s.worktreeFolder, 'feat-orders', seen());
    assert.strictEqual(s.folder, '.claude/skills',
      `the folder is relative to the checkout, not the repository: ${seen()}`);
    assert.strictEqual(s.project, 'orders-api', seen());

    fs.rmSync(base, { recursive: true, force: true });
  });
});
