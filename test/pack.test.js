'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { assignPacks, repoSlug, packFromPatterns, readLocks, scan } = require('../lib/engine');

function mkSkill(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: test skill\n---\n\nbody\n`);
}

test('a real scan attaches packs, and leaves skills with no evidence alone', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'st-pack-scan-'));
  const glob = path.join(base, 'agents');
  mkSkill(path.join(glob, 'one'), 'one');
  mkSkill(path.join(glob, 'two'), 'two');
  mkSkill(path.join(glob, 'loose'), 'loose');
  fs.writeFileSync(path.join(glob, '.skill-lock.json'),
    JSON.stringify({ skills: { one: { source: 'mattpocock/skills' }, two: { source: 'mattpocock/skills' } } }));
  mkSkill(path.join(base, 'vendor', 'everything-claude-code', 'sk'), 'sk');

  const cfg = {
    roots: [
      { id: 'g', path: glob, scope: 'global', device: 't', kind: 'mine', enabled: true, label: 'agents' },
      { id: 'v', path: path.join(base, 'vendor'), scope: 'project', device: 't', kind: 'mine', enabled: true, label: 'vendor' }
    ],
    vendorPatterns: ['/everything-claude-code/'],
    skipDirs: ['.git']
  };

  const res = await scan(cfg);
  const byName = Object.fromEntries(res.skills.map((s) => [s.name, s]));

  assert.strictEqual(byName.one.packLabel, 'mattpocock/skills');
  assert.strictEqual(byName.two.packId, byName.one.packId, 'one pack, one id');
  assert.strictEqual(byName.loose.packId, '', 'a skill nobody published has no pack');
  assert.strictEqual(byName.sk.packWhy, 'path');
  assert.ok(res.key, 'the result carries the cache fingerprint');

  fs.rmSync(base, { recursive: true, force: true });
});

/* A pack is the collection a skill was published in. The whole point is acting
 * on the group, so the detection rules are tested for *not* grouping things by
 * accident as much as for grouping them. */

test('a remote becomes host/owner/repo, whatever the url form', () => {
  assert.strictEqual(repoSlug('https://github.com/mattpocock/skills.git'), 'github.com/mattpocock/skills');
  assert.strictEqual(repoSlug('https://github.com/mattpocock/skills'), 'github.com/mattpocock/skills');
  assert.strictEqual(repoSlug('git@github.com:affaan-m/everything-claude-code.git'), 'github.com/affaan-m/everything-claude-code');
  assert.strictEqual(repoSlug('ssh://git@gitlab.example.com/team/repo.git'), 'gitlab.example.com/team/repo');
  assert.strictEqual(repoSlug(''), '');
});

test('a vendor pattern is named by its last segment', () => {
  assert.strictEqual(packFromPatterns('C:/x/everything-claude-code/skills/tdd', ['/everything-claude-code/']), 'everything-claude-code');
  assert.strictEqual(packFromPatterns('C:/x/node_modules/pdf/SKILL.md', ['/node_modules/']), 'node_modules');
  assert.strictEqual(packFromPatterns('C:/x/plain/skills/tdd', ['/node_modules/']), '');
});

function tmpRoot(lock) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skilltidy-pack-'));
  if (lock) fs.writeFileSync(path.join(dir, '.skill-lock.json'), JSON.stringify(lock));
  return dir;
}

test('the install lock names the source, BOM or not', () => {
  const dir = tmpRoot(null);
  fs.writeFileSync(path.join(dir, '.skill-lock.json'),
    '\uFEFF' + JSON.stringify({ skills: { 'ask-matt': { source: 'mattpocock/skills' } } }));
  const map = readLocks([{ id: 'r', path: dir }]);
  assert.strictEqual(map.get('ask-matt').source, 'mattpocock/skills');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a lock hit only applies where nothing better exists', () => {
  const dir = tmpRoot({ skills: { tdd: { source: 'mattpocock/skills' }, mine: { source: 'mattpocock/skills' } } });
  const roots = [{ id: 'r', path: dir }];
  const skills = [
    // global, no git, not vendor: the lock is the only thing that knows
    { name: 'tdd', kind: 'mine', scope: 'global', hasRepo: false, repoRemote: '', repoTop: '', dir: '/h/.agents/skills/tdd' },
    // same name, but in a project checkout: a git remote beats a name match
    { name: 'tdd', kind: 'mine', scope: 'project', hasRepo: true, repoRemote: 'https://github.com/me/app.git', repoTop: '/h/pros/app', dir: '/h/pros/app/skills/tdd' },
    // vendor path: the path already says what it is
    { name: 'mine', kind: 'vendor', scope: 'project', hasRepo: false, repoRemote: '', repoTop: '', dir: '/h/vendor/everything-claude-code/mine' }
  ];
  assignPacks(skills, roots, { vendorPatterns: ['/everything-claude-code/'] });

  assert.strictEqual(skills[0].packId, 'lock:mattpocock/skills');
  assert.strictEqual(skills[0].packWhy, 'lock');
  assert.strictEqual(skills[1].packId, 'repo:github.com/me/app', 'a checkout knows its own source');
  assert.strictEqual(skills[1].packLabel, 'me/app', 'the host is noise in a sidebar');
  assert.strictEqual(skills[2].packId, 'path:everything-claude-code');
  assert.strictEqual(skills[2].packWhy, 'path');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('one repository cloned into two shapes is one pack, not two', () => {
  // The same repo checked out as `claude-code-resource` and as
  // `claude-code-resource/skills` used to produce two labels and two groups.
  const mk = (repoTop) => ({
    name: 'pdf', kind: 'vendor', scope: 'project', hasRepo: true,
    repoRemote: 'https://github.com/anthropics/skills.git',
    repoTop, dir: repoTop + '/pdf'
  });
  const a = mk('/h/pros/claude-code-resource');
  const b = mk('/h/pros/claude-code-resource/skills');
  assignPacks([a, b], [], { vendorPatterns: [] });
  assert.strictEqual(a.packLabel, 'anthropics/skills');
  assert.strictEqual(a.packId, b.packId);
});

test('a vendor copy with no remote falls back to its path', () => {
  const s = {
    name: 'template-skill', kind: 'vendor', scope: 'project', hasRepo: false,
    repoRemote: '', repoTop: '', dir: '/h/pros/claude-code-resource/template-skill'
  };
  assignPacks([s], [], { vendorPatterns: ['/claude-code-resource/'] });
  assert.strictEqual(s.packLabel, 'claude-code-resource');
  assert.strictEqual(s.packWhy, 'path');
});

test('no evidence means no pack, not a guessed one', () => {
  const s = { name: 'deploy-runbook', kind: 'mine', scope: 'global', hasRepo: false, repoRemote: '', repoTop: '', dir: '/h/.claude/skills/deploy-runbook' };
  assignPacks([s], [], { vendorPatterns: [] });
  assert.strictEqual(s.packId, '');
  assert.strictEqual(s.packLabel, '');
  assert.strictEqual(s.packWhy, '');
});

test('two copies of one pack share one id, so they can be handled together', () => {
  const mk = (dir) => ({ name: 'tdd', kind: 'vendor', scope: 'project', hasRepo: false, repoRemote: '', repoTop: '', dir });
  const a = mk('/h/.codex/everything-claude-code/skills/tdd');
  const b = mk('/h/.claude/everything-claude-code/skills/tdd');
  assignPacks([a, b], [], { vendorPatterns: ['/everything-claude-code/'] });
  assert.strictEqual(a.packId, b.packId);
});

/* The degradation paths matter more than the happy one: a lock file written by
 * another tool's older version, or half-written, must not take the scan down. */

test('an unreadable or malformed lock file is ignored, not fatal', () => {
  const dir = tmpRoot(null);
  fs.writeFileSync(path.join(dir, '.skill-lock.json'), '{ this is not json');
  assert.strictEqual(readLocks([{ id: 'r', path: dir }]).size, 0);

  fs.writeFileSync(path.join(dir, '.skill-lock.json'), JSON.stringify({ skills: { a: {}, b: { source: '' } } }));
  assert.strictEqual(readLocks([{ id: 'r', path: dir }]).size, 0, 'an entry without a source names nothing');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a missing lock file is not an error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skilltidy-nolock-'));
  assert.strictEqual(readLocks([{ id: 'r', path: dir }]).size, 0);
  assert.strictEqual(readLocks([]).size, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a lock hit is ignored for a vendor copy', () => {
  const dir = tmpRoot({ skills: { pdf: { source: 'someone/else' } } });
  const s = {
    name: 'pdf', kind: 'vendor', scope: 'global', hasRepo: false, repoRemote: '', repoTop: '',
    dir: '/h/.workbuddy/plugins/cache/pdf'
  };
  assignPacks([s], [{ id: 'r', path: dir }], { vendorPatterns: [] });
  assert.strictEqual(s.packWhy, 'path', 'the folder is the only thing that knows this one');
  assert.strictEqual(s.packLabel, 'cache');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a vendor folder with no pattern match falls back to its own name', () => {
  const s = { name: 'x', kind: 'vendor', scope: 'project', hasRepo: false, repoRemote: '', repoTop: '', dir: '/h/packs/weird-box/x' };
  assignPacks([s], [], {});
  assert.strictEqual(s.packLabel, 'weird-box');
  assert.strictEqual(s.packWhy, 'path');
});

test('a string that is not a remote has no slug', () => {
  assert.strictEqual(repoSlug('not-a-remote'), '');
  assert.strictEqual(repoSlug('github.com/owner'), '');
});

test('a lock file with no skills map, or a name in another case, still reads', () => {
  const empty = tmpRoot({});
  assert.strictEqual(readLocks([{ id: 'r', path: empty }]).size, 0);

  const dir = tmpRoot({ skills: { 'ask-matt': { source: 'mattpocock/skills' } } });
  const map = readLocks([{ id: 'r', path: dir }]);
  assert.strictEqual(map.get('ask-matt').source, 'mattpocock/skills');

  const s = {
    name: 'Ask-Matt', kind: 'mine', scope: 'global', hasRepo: false, repoRemote: '', repoTop: '',
    dir: '/h/.local/share/agent-skills/Ask-Matt'
  };
  assignPacks([s], [{ id: 'r', path: dir }], { vendorPatterns: [] });
  assert.strictEqual(s.packLabel, 'mattpocock/skills');

  fs.rmSync(empty, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a vendor checkout with a toplevel but no remote is named after the checkout', () => {
  const s = {
    name: 'x', kind: 'vendor', scope: 'project', hasRepo: true,
    repoRemote: '', repoTop: '/h/pros/vendor-pack', dir: '/h/pros/vendor-pack/skills/x'
  };
  assignPacks([s], undefined, undefined);
  assert.strictEqual(s.packLabel, 'vendor-pack');
  assert.strictEqual(s.packWhy, 'path');
});
