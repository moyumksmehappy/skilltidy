'use strict';

/**
 * End-to-end over a throwaway directory tree: does `scan` actually put the
 * scope it computed onto the skill?
 *
 * This exists because classify() was right for a while and the assignment was
 * not - every skill kept the root's scope, so worktrees under a global root
 * were listed as global. Unit tests on classify could not see that.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { scan } = require('../lib/engine');

function mkSkill(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: test skill\n---\n\nbody\n`);
}

test('scan assigns scope per directory, not per root', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'st-scope-'));
  const home = path.join(base, 'home');
  const repo = path.join(base, 'repo');

  // global root: one real global skill, one worktree checkout underneath it
  mkSkill(path.join(home, '.claude', 'skills', 'global-one'), 'global-one');
  mkSkill(path.join(home, '.claude', 'worktrees', 'feat', 'skills', 'branch-one'), 'branch-one');
  // a project repo
  mkSkill(path.join(repo, '.claude', 'skills', 'project-one'), 'project-one');

  const cfg = {
    roots: [
      { id: 'g', path: home, scope: 'global', device: 'test', kind: 'mine', enabled: true, label: 'home' },
      { id: 'p', path: repo, scope: 'project', device: 'test', kind: 'mine', enabled: true, label: 'repo' }
    ],
    vendorPatterns: ['/node_modules/'],
    skipDirs: ['.git']
  };

  const res = await scan(cfg, { git: false });

  const byName = Object.fromEntries(res.skills.map((s) => [s.name, s]));

  assert.strictEqual(byName['global-one'].scope, 'global');
  assert.strictEqual(byName['global-one'].folder, '.claude/skills');
  assert.strictEqual(byName['global-one'].folderLabel, '.claude/skills');

  assert.strictEqual(byName['branch-one'].scope, 'project', 'a worktree under a global root is a checkout, not a global skill');
  assert.strictEqual(byName['branch-one'].worktree, true);

  assert.strictEqual(byName['project-one'].scope, 'project');
  assert.strictEqual(byName['project-one'].folder, '.claude/skills');

  fs.rmSync(base, { recursive: true, force: true });
});
