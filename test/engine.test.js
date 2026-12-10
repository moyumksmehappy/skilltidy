'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { recomputeDuplicates, classify, folderOf, rootShort, projectNameOf, worktreeNameOf } = require('../lib/engine');

function s(over) {
  return {
    name: 'x',
    headHash: 'h1',
    disabled: false,
    kind: 'mine',
    worktree: false,
    dupCount: 1,
    sameContentCount: 1,
    ...over
  };
}

test('a worktree is named after its branch folder', () => {
  assert.strictEqual(
    worktreeNameOf('\\\\wsl.localhost\\Ubuntu-20.04\\home\\me\\.codex\\worktrees\\050d\\scripts'),
    '050d'
  );
  assert.strictEqual(worktreeNameOf('/home/me/pros/api/.worktrees/task1-clean'), 'task1-clean');
  assert.strictEqual(worktreeNameOf('/home/me/pros/api/.worktrees/task1-clean/'), 'task1-clean');
  // `git worktree add ../wt` leaves no marker; the caller falls back to the name.
  assert.strictEqual(worktreeNameOf('/home/me/pros/wt-feature'), '');
});

test('worktree copies are one skill with N checkouts, not duplicates', () => {
  const main = s({ name: 'diagnose', headHash: 'a' });
  const wt = s({ name: 'diagnose', headHash: 'a', worktree: true });
  recomputeDuplicates([main, wt]);
  assert.strictEqual(main.dupCount, 1);
  assert.strictEqual(wt.dupCount, 1);
});

test('vendor packs do not compete with your skills', () => {
  const mine = s({ name: 'pdf', headHash: 'a' });
  const p1 = s({ name: 'pdf', headHash: 'p', kind: 'vendor' });
  const p2 = s({ name: 'pdf', headHash: 'p', kind: 'vendor' });
  recomputeDuplicates([mine, p1, p2]);
  assert.strictEqual(mine.dupCount, 1, 'a plugin shipping pdf is not your duplicate');
  assert.strictEqual(p1.dupCount, 1);
  assert.strictEqual(p2.dupCount, 1);
});

test('two copies you actually own still count', () => {
  const a = s({ name: 'deploy', headHash: 'a' });
  const b = s({ name: 'deploy', headHash: 'b' });
  recomputeDuplicates([a, b]);
  assert.strictEqual(a.dupCount, 2);
  assert.strictEqual(a.sameContentCount, 1, 'different bytes');
  assert.strictEqual(b.dupCount, 2);
});

test('identical bytes are reported separately from identical names', () => {
  const a = s({ name: 'deploy', headHash: 'same' });
  const b = s({ name: 'deploy', headHash: 'same' });
  recomputeDuplicates([a, b]);
  assert.strictEqual(a.dupCount, 2);
  assert.strictEqual(a.sameContentCount, 2);
});

test('disabled copies drop out of the count', () => {
  const a = s({ name: 'deploy' });
  const b = s({ name: 'deploy', disabled: true });
  recomputeDuplicates([a, b]);
  assert.strictEqual(a.dupCount, 1);
  assert.strictEqual(b.dupCount, 1);
});

/* Scope: where the skill sits decides, not which root walked it. */

const globalRoot = { id: 'g', path: 'C:/Users/me/.claude', scope: 'global' };
const projectRoot = { id: 'p', path: 'C:/work', scope: 'project' };

test('a skill in the tool dir of a global root is global', () => {
  const r = classify('C:/Users/me/.claude/skills/deploy', globalRoot);
  assert.strictEqual(r.isGlobal, true);
  assert.strictEqual(r.projectName, 'global');
});

test('a worktree inside a global root is a project checkout, not a global skill', () => {
  const r = classify('C:/Users/me/.codex/worktrees/feat/scripts/.agents/skills/deploy', {
    id: 'g2', path: 'C:/Users/me/.codex', scope: 'global'
  });
  assert.strictEqual(r.isGlobal, false, 'it lives in a worktree, so it belongs to that checkout');
  assert.strictEqual(r.worktree, true);
});

test('a skill in a project repo is project-level even when nested in a tool dir', () => {
  const r = classify('C:/work/api/.claude/skills/deploy', projectRoot);
  assert.strictEqual(r.isGlobal, false);
  assert.strictEqual(r.projectName, 'api');
});

test('a global root pointed straight at a skills folder still reads as global', () => {
  const r = classify('C:/Users/me/.claude/skills/deploy', {
    id: 'g3', path: 'C:/Users/me/.claude/skills', scope: 'global'
  });
  assert.strictEqual(r.isGlobal, true);
});

test('a global root at the home dir does not swallow repositories below it', () => {
  const home = { id: 'h', path: 'C:/Users/me', scope: 'global' };
  assert.strictEqual(classify('C:/Users/me/.claude/skills/deploy', home).isGlobal, true);
  assert.strictEqual(classify('C:/Users/me/projects/foo/skills/deploy', home).isGlobal, false,
    'a repo checkout under the home dir is a project skill');
});

test('a tool dir root does not swallow checkouts below it', () => {
  const codex = { id: 'c', path: 'C:/Users/me/.codex', scope: 'global' };
  assert.strictEqual(classify('C:/Users/me/.codex/skills/deploy', codex).isGlobal, true);
  assert.strictEqual(classify('C:/Users/me/.codex/skills/.system/deploy', codex).isGlobal, true);
  assert.strictEqual(classify('C:/Users/me/.codex/plugins/bar/skills/deploy', codex).isGlobal, false,
    'a plugin pack is not a global skill');
});

test('one level of grouping inside a tool dir is still global', () => {
  const claude = { id: 'c2', path: 'C:/Users/me/.claude', scope: 'global' };
  assert.strictEqual(classify('C:/Users/me/.claude/skills/ops/deploy', claude).isGlobal, true);
});

/* Folder: which directory inside the root holds the skill. */

test('folder is relative to the global root and drops the skill name', () => {
  assert.strictEqual(folderOf('C:/Users/me/.claude/skills/deploy', 'C:/Users/me/.claude'), 'skills');
});

test('folder keeps the tool dir when the base is a repository', () => {
  assert.strictEqual(folderOf('C:/repo/.claude/skills/deploy', 'C:/repo'), '.claude/skills');
  assert.strictEqual(folderOf('C:/repo/docs/zh-TW/skills/deploy', 'C:/repo'), 'docs/zh-TW/skills');
});

test('a skill directly in the base has an empty folder', () => {
  assert.strictEqual(folderOf('C:/repo/deploy', 'C:/repo'), '');
});

test('folders survive UNC paths', () => {
  const dir = '\\\\wsl.localhost\\Ubuntu-20.04\\home\\me\\.agents\\skills\\deploy';
  const base = '\\\\wsl.localhost\\Ubuntu-20.04\\home\\me\\.agents';
  assert.strictEqual(folderOf(dir, base), 'skills');
});

test('folder matching ignores case but keeps the original spelling', () => {
  // git answers with canonical case, the config may not.
  assert.strictEqual(folderOf('c:/users/me/repo/docs/zh-TW/skills/x', 'C:/Users/Me/Repo'), 'docs/zh-TW/skills');
});

test('two spellings of one directory still give a folder', () => {
  // A Windows runner reports its temp dir as `RUNNER~1` while git answers with
  // `runneradmin`; on macOS the split is `/var` and `/private/var`. A prefix
  // test sees no relation between those and the folder column came out empty.
  assert.strictEqual(
    folderOf('C:/Users/RUNNER~1/AppData/Local/Temp/x/wt/.agents/skills/deploy',
      'C:/Users/runneradmin/AppData/Local/Temp/x/wt'),
    '.agents/skills'
  );
  assert.strictEqual(
    folderOf('/private/var/folders/x/repo/.claude/skills/x', '/var/folders/x/repo'),
    '.claude/skills'
  );
  // Still empty when the base really is somewhere else: no invented folder.
  assert.strictEqual(folderOf('/home/me/repo/.claude/skills/x', '/srv/other/project'), '');
});

test('a global root is named by its tool dir, not by the user folder', () => {
  assert.strictEqual(rootShort('C:/Users/me/.claude'), '.claude');
  assert.strictEqual(rootShort('C:/Users/me/.workbuddy/skills'), '.workbuddy/skills');
});

/* Project names: a repo called `scripts` needs its parent to mean anything. */

test('a repository named after its role keeps the folder above it', () => {
  assert.strictEqual(projectNameOf('/home/me/pros/battery_scheduling/scripts'), 'battery_scheduling/scripts');
  assert.strictEqual(projectNameOf('/home/me/cor/claude-code-resource/skills'), 'claude-code-resource/skills');
});

test('a distinctive repository name is used as is', () => {
  assert.strictEqual(projectNameOf('/home/me/pros/ai-customer-service-backend'), 'ai-customer-service-backend');
  assert.strictEqual(projectNameOf('C:/Users/me/WorkBuddy'), 'WorkBuddy');
});

test('a drive root never becomes the qualifier', () => {
  assert.strictEqual(projectNameOf('D:/repo'), 'repo');
});

/* Cache key: a cached list is only reused for the config that produced it. */

const { cacheKey } = require('../lib/engine');

const baseCfg = () => ({
  roots: [
    { id: 'a', path: 'C:/Users/me/.claude', scope: 'global', kind: 'mine', enabled: true },
    { id: 'b', path: '//wsl.localhost/Ubuntu-20.04/home/me/pros', scope: 'project', kind: 'mine', enabled: true, maxDepth: 8 }
  ],
  skipDirs: ['node_modules', '.git'],
  vendorPatterns: ['/node_modules/'],
  git: { enabled: true, wsl: false }
});

test('adding a scan root changes the cache key', () => {
  const before = cacheKey(baseCfg());
  const cfg = baseCfg();
  cfg.roots.push({ id: 'c', path: '//wsl.localhost/Ubuntu-20.04/home/me/.local/share/agent-skills', scope: 'global', enabled: true });
  assert.notStrictEqual(cacheKey(cfg), before,
    'without this the dashboard keeps serving the old skill list for a config it no longer matches');
});

test('a disabled root does not count, an edited one does', () => {
  const before = cacheKey(baseCfg());
  const off = baseCfg();
  off.roots[1].enabled = false;
  assert.notStrictEqual(cacheKey(off), before);

  const moved = baseCfg();
  moved.roots[1].path = '//wsl.localhost/Ubuntu-20.04/home/me/projects';
  assert.notStrictEqual(cacheKey(moved), before, 'the same root id at another path is another scan');
});

test('the cache key does not depend on root order', () => {
  const flipped = baseCfg();
  flipped.roots.reverse();
  assert.strictEqual(cacheKey(flipped), cacheKey(baseCfg()));
});

test('thresholds are not discovery inputs, so they leave the key alone', () => {
  const cfg = baseCfg();
  cfg.staleDays = 1;
  cfg.reviewDays = 2;
  cfg.driftCommits = 3;
  cfg.recentDays = 4;
  cfg.port = 9999;
  assert.strictEqual(cacheKey(cfg), cacheKey(baseCfg()),
    'these are applied when a skill is decorated, and a full re-walk for them is waste');
});

test('turning git off is a different scan, not a decorate-time tweak', () => {
  const cfg = baseCfg();
  cfg.git = { enabled: true, wsl: true };
  assert.notStrictEqual(cacheKey(cfg), cacheKey(baseCfg()));
});
