'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const Sort = require('../ui/sort');

const { SORTS, sortFn, sortSkills, nextSort, dirOf, compareValues, attentionScore } = Sort;

let seq = 0;
/** Minimal row shaped like what the server sends, so the comparators see real fields. */
function skill(over = {}) {
  seq += 1;
  return {
    id: 's' + seq,
    name: 'skill-' + seq,
    device: 'windows',
    scope: 'project',
    project: 'proj',
    mtime: 1000,
    ageDays: 10,
    flags: {},
    meta: {},
    ...over
  };
}

const names = (list) => list.map((s) => s.name);

/* ---------------- single-key ordering ---------------- */

test('name sorts A→Z by default and reverses on demand', () => {
  const a = skill({ name: 'alpha' });
  const b = skill({ name: 'beta' });
  const c = skill({ name: 'gamma' });
  assert.deepStrictEqual(names(sortSkills([c, a, b], 'name')), ['alpha', 'beta', 'gamma']);
  assert.deepStrictEqual(names(sortSkills([c, a, b], 'name', 'desc')), ['gamma', 'beta', 'alpha']);
});

test('mtime defaults to newest first', () => {
  const older = skill({ name: 'older', mtime: 100 });
  const newer = skill({ name: 'newer', mtime: 900 });
  assert.deepStrictEqual(names(sortSkills([older, newer], 'mtime')), ['newer', 'older']);
  assert.deepStrictEqual(names(sortSkills([older, newer], 'mtime', 'asc')), ['older', 'newer']);
});

test('review puts never-confirmed rows on top, then oldest confirmation', () => {
  const never = skill({ name: 'never' });
  const old = skill({ name: 'old', meta: { reviewedAt: '2025-01-01T00:00:00Z' } });
  const recent = skill({ name: 'recent', meta: { reviewedAt: '2026-06-01T00:00:00Z' } });
  assert.deepStrictEqual(names(sortSkills([recent, never, old], 'review')), ['never', 'old', 'recent']);
  assert.deepStrictEqual(names(sortSkills([recent, never, old], 'review', 'desc')), ['recent', 'old', 'never']);
});

test('review treats an unparseable date as never confirmed', () => {
  const junk = skill({ name: 'junk', meta: { reviewedAt: 'not a date' } });
  const never = skill({ name: 'never' });
  const done = skill({ name: 'done', meta: { reviewedAt: '2026-06-01T00:00:00Z' } });
  const order = names(sortSkills([done, junk, never], 'review'));
  assert.strictEqual(order[order.length - 1], 'done', 'a real date always sorts after an unknown one');
  assert.deepStrictEqual(order.slice(0, 2).sort(), ['junk', 'never']);
});

test('attention ranks drift over dup over stale confirmation', () => {
  const drift = skill({ name: 'drift', flags: { drift: true } });
  const dup = skill({ name: 'dup', flags: { dup: true } });
  const due = skill({ name: 'due', flags: { dueReview: true } });
  const stale = skill({ name: 'stale', flags: { stale: true } });
  const never = skill({ name: 'never', flags: { neverReviewed: true } });
  const aging = skill({ name: 'aging', flags: { aging: true } });
  const calm = skill({ name: 'calm' });

  const order = names(sortSkills([calm, aging, never, stale, due, dup, drift], 'attention'));
  assert.deepStrictEqual(order, ['drift', 'dup', 'due', 'stale', 'never', 'aging', 'calm']);
  assert.deepStrictEqual(
    [drift, dup, due, stale, never, aging, calm].map(attentionScore),
    [100, 80, 40, 20, 10, 4, 0]
  );
});

test('a row with several flags scores the sum, not the max', () => {
  assert.strictEqual(attentionScore(skill({ flags: { drift: true, dup: true } })), 180);
});

/* ---------------- location: the tuple key ---------------- */

test('location sorts by device, then project, then name', () => {
  const winBeta = skill({ name: 'b', device: 'windows', project: 'beta' });
  const winAlpha = skill({ name: 'a', device: 'windows', project: 'alpha' });
  const wslAlpha = skill({ name: 'c', device: 'wsl', project: 'alpha' });
  assert.deepStrictEqual(
    names(sortSkills([wslAlpha, winBeta, winAlpha], 'location')),
    ['a', 'b', 'c'],
    'windows < wsl, and inside a device the project breaks the tie'
  );
});

test('location falls through to the skill name inside one project', () => {
  const z = skill({ name: 'zeta', device: 'windows', project: 'alpha' });
  const a = skill({ name: 'alpha', device: 'windows', project: 'alpha' });
  assert.deepStrictEqual(names(sortSkills([z, a], 'location')), ['alpha', 'zeta']);
});

test('location groups by folder before name inside one project', () => {
  // Same project, two copies in different skill folders: the folder decides,
  // so `.claude/skills` sits together instead of interleaving by name.
  const deep = skill({ name: 'aaa', device: 'windows', project: 'alpha', folder: 'docs/zh-TW/skills' });
  const near = skill({ name: 'zzz', device: 'windows', project: 'alpha', folder: '.claude/skills' });
  assert.deepStrictEqual(names(sortSkills([deep, near], 'location')), ['zzz', 'aaa']);
});

test('location compares fields separately, not as one NUL-joined string', () => {
  // The old implementation built `${device}\0${project}\0${name}` and compared
  // that as a single string. NUL is ignorable in CLDR collation, so the two
  // distinct positions below produced the *same* key and the order was luck.
  assert.strictEqual('a\u0000bc'.localeCompare('ab\u0000c', 'zh'), 0);

  // Same name on purpose: if the name differs it would break the tie on its own
  // and this test would pass even with the joined key. Only the position splits.
  const a = skill({ name: 'same', device: 'a', project: 'bc' });
  const b = skill({ name: 'same', device: 'ab', project: 'c' });
  assert.deepStrictEqual(
    sortSkills([b, a], 'location').map((s) => s.id),
    [a.id, b.id],
    'a/bc must sort before ab/c'
  );
});

test('global skills group under 全局 instead of an empty project', () => {
  const global = skill({ name: 'g', device: 'windows', scope: 'global', project: undefined });
  const projected = skill({ name: 'p', device: 'windows', project: 'aaa' });
  assert.strictEqual(Sort.projLabel(global), '全局');
  assert.deepStrictEqual(names(sortSkills([projected, global], 'location')), ['g', 'p']);
});

/* ---------------- comparator plumbing ---------------- */

test('ties break towards the older skill, whichever way the column runs', () => {
  const young = skill({ name: 'young', mtime: 500, ageDays: 3 });
  const old = skill({ name: 'old', mtime: 500, ageDays: 300 });
  assert.deepStrictEqual(names(sortSkills([young, old], 'mtime', 'desc')), ['old', 'young']);
  assert.deepStrictEqual(names(sortSkills([young, old], 'mtime', 'asc')), ['old', 'young']);
});

test('sortSkills never mutates the caller’s array', () => {
  const list = [skill({ name: 'b' }), skill({ name: 'a' })];
  const snapshot = list.slice();
  sortSkills(list, 'name');
  assert.deepStrictEqual(list, snapshot);
});

test('sortSkills tolerates a missing list', () => {
  assert.deepStrictEqual(sortSkills(undefined, 'name'), []);
  assert.deepStrictEqual(sortSkills(null, 'name'), []);
});

test('an unknown key falls back to the attention ordering', () => {
  const drift = skill({ name: 'drift', flags: { drift: true } });
  const calm = skill({ name: 'calm' });
  assert.deepStrictEqual(names(sortSkills([calm, drift], 'nonsense')), ['drift', 'calm']);
});

test('dirOf accepts only asc/desc and otherwise returns the key default', () => {
  assert.strictEqual(dirOf('review'), 'asc');
  assert.strictEqual(dirOf('mtime'), 'desc');
  assert.strictEqual(dirOf('review', 'desc'), 'desc');
  assert.strictEqual(dirOf('review', 'sideways'), 'asc');
  assert.strictEqual(dirOf('does-not-exist'), 'desc', 'unknown keys behave like attention');
});

test('numbers compare arithmetically, text compares with the zh collator', () => {
  assert.ok(compareValues(2, 10) < 0, '2 < 10 numerically');
  assert.strictEqual(compareValues('same', 'same'), 0);
  for (const [a, b] of [['alpha', 'beta'], ['z', '中'], ['Windows', 'WSL']]) {
    assert.strictEqual(
      Math.sign(compareValues(a, b)),
      Math.sign(a.localeCompare(b, 'zh')),
      `${a} vs ${b} should follow zh collation`
    );
  }
});

test('sortFn can be reused against a plain array sort', () => {
  const list = [skill({ name: 'c' }), skill({ name: 'a' }), skill({ name: 'b' })];
  assert.deepStrictEqual(names(list.slice().sort(sortFn('name', 'asc'))), ['a', 'b', 'c']);
});

/* ---------------- header-click semantics ---------------- */

test('clicking the active column flips its direction', () => {
  assert.deepStrictEqual(nextSort({ sort: 'name', dir: null }, 'name'), { sort: 'name', dir: 'desc' },
    'a null dir means "the default", so the first click on name goes desc');
  assert.deepStrictEqual(nextSort({ sort: 'name', dir: 'desc' }, 'name'), { sort: 'name', dir: 'asc' });
  assert.deepStrictEqual(nextSort({ sort: 'name', dir: 'asc' }, 'name'), { sort: 'name', dir: 'desc' });
  assert.deepStrictEqual(nextSort({ sort: 'review', dir: null }, 'review'), { sort: 'review', dir: 'desc' });
});

test('clicking a different column adopts its default direction', () => {
  assert.deepStrictEqual(nextSort({ sort: 'attention', dir: null }, 'review'), { sort: 'review', dir: 'asc' });
  assert.deepStrictEqual(nextSort({ sort: 'review', dir: 'desc' }, 'mtime'), { sort: 'mtime', dir: 'desc' });
});

test('clicking an unknown column changes nothing', () => {
  assert.deepStrictEqual(nextSort({ sort: 'review', dir: 'desc' }, 'nonsense'), { sort: 'review', dir: 'desc' });
});

test('nextSort works from an empty state and repairs a bogus one', () => {
  assert.deepStrictEqual(nextSort(null, 'mtime'), { sort: 'mtime', dir: 'desc' });
  assert.deepStrictEqual(nextSort({ sort: 'gone', dir: null }, 'age'), { sort: 'age', dir: 'desc' });
});

/* ---------------- the page and the module must agree ---------------- */

const html = fs.readFileSync(path.join(__dirname, '..', 'ui', 'index.html'), 'utf8');
const headerKeys = [...html.matchAll(/data-sort="([a-z-]+)"/g)].map((m) => m[1]);
const selectBlock = (html.match(/<select id="sort">[\s\S]*?<\/select>/) || [''])[0];
const optionKeys = [...selectBlock.matchAll(/value="([a-z-]+)"/g)].map((m) => m[1]);

test('every sortable header maps to a real sort key', () => {
  assert.ok(headerKeys.length >= 5, 'expected the table headers to be sortable');
  for (const k of headerKeys) assert.ok(SORTS[k], `header data-sort="${k}" has no entry in SORTS`);
});

test('every dropdown option maps to a real sort key', () => {
  assert.ok(optionKeys.length >= 5, 'expected the sort dropdown to offer keys');
  for (const k of optionKeys) assert.ok(SORTS[k], `option value="${k}" has no entry in SORTS`);
});

test('every sort key is reachable from the dropdown', () => {
  for (const k of Object.keys(SORTS)) {
    assert.ok(optionKeys.includes(k), `SORTS.${k} cannot be selected without a header for it`);
  }
});

/* ---------------- how the page loads it ---------------- */

test('the browser branch publishes SkillTidySort on the global object', () => {
  // The suite requires the file, so `module.exports` is always taken. This runs
  // the same source in a context with no `module` — the seam the page uses. If
  // the wrapper breaks, app.js reads undefined and the whole UI goes blank.
  const vm = require('node:vm');
  const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'sort.js'), 'utf8');
  const sandbox = vm.createContext({});
  vm.runInContext(src, sandbox);

  assert.ok(sandbox.SkillTidySort, 'expected window.SkillTidySort to be defined');
  assert.deepStrictEqual(Object.keys(sandbox.SkillTidySort.SORTS).sort(), Object.keys(SORTS).sort());
  assert.strictEqual(
    sandbox.SkillTidySort.dirOf('review'),
    'asc',
    'the published api must behave like the required one'
  );
});

test('index.html loads sort.js before app.js', () => {
  // app.js captures window.SkillTidySort at parse time, so the order is load-bearing.
  const sortAt = html.indexOf('/static/sort.js');
  const appAt = html.indexOf('/static/app.js');
  assert.ok(sortAt > -1, 'index.html must include sort.js');
  assert.ok(appAt > -1, 'index.html must include app.js');
  assert.ok(sortAt < appAt, 'sort.js has to come first');
});

test('every Sort.* member app.js reads is actually exported', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'ui', 'app.js'), 'utf8');
  const used = [...new Set([...app.matchAll(/\bSort\.([a-zA-Z]+)/g)].map((m) => m[1]))];
  assert.ok(used.length > 0, 'app.js should consume the shared module');
  for (const k of used) {
    assert.notStrictEqual(Sort[k], undefined, `app.js reads Sort.${k}, which sort.js does not export`);
  }
});
