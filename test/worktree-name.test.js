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
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'st-wt-'));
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
    assert.ok(s, 'the skill in the worktree should have been scanned');
    assert.strictEqual(s.project, 'billing-api',
      'the project is the repository, not the branch folder');
    assert.strictEqual(s.folder, '.agents/skills',
      'the folder is relative to the checkout the skill actually lives in');

    fs.rmSync(base, { recursive: true, force: true });
  });
});
