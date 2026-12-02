'use strict';

/**
 * Sort keys and comparators for the skill table.
 *
 * Loaded twice: by the page as a plain <script> (it exposes `SkillTidySort`),
 * and by `node --test` through require(). Nothing in here touches the DOM, so
 * the code the browser runs is literally the code under test — there is no
 * second copy to drift away from the real one.
 */
(function (global, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else global.SkillTidySort = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  /** Global skills have no project; name the bucket they actually live in. */
  const projLabel = (s) => (s.scope === 'global' ? '全局' : s.project);

  /**
   * How much a row wants a decision. Drift outranks a duplicate, which outranks
   * a stale confirmation, because that is the order in which ignoring them
   * costs the most.
   */
  function attentionScore(s) {
    return (s.flags.drift ? 100 : 0)
      + (s.flags.dup ? 80 : 0)
      + (s.flags.dueReview ? 40 : 0)
      + (s.flags.stale ? 20 : 0)
      + (s.flags.neverReviewed ? 10 : 0)
      + (s.flags.aging ? 4 : 0);
  }

  /**
   * A timestamp, or -1 for "no idea". Missing and unparseable dates both land
   * at -1 so they sort with the never-confirmed rows instead of scattering
   * NaN through the comparator.
   */
  function timeOr(s, key) {
    const raw = s.meta && s.meta[key];
    if (!raw) return -1;
    const t = new Date(raw).getTime();
    return Number.isFinite(t) ? t : -1;
  }

  /**
   * One table of sort keys, used by both the dropdown and the column headers.
   * `dir` is the direction a header click lands on first: dates read best
   * newest-first, names best A-Z, and "when did I last confirm" is only useful
   * with the never-confirmed rows on top.
   *
   * `get` returns a number, a string, or a tuple of strings that is compared
   * element by element. The tuple replaced an earlier `join('\0')` trick: NUL
   * is ignorable in CLDR collation, so joined keys could compare equal when the
   * parts had merely shifted between fields.
   */
  const SORTS = {
    attention: { dir: 'desc', get: attentionScore },
    review: { dir: 'asc', get: (s) => timeOr(s, 'reviewedAt') },
    mtime: { dir: 'desc', get: (s) => s.mtime || 0 },
    name: { dir: 'asc', get: (s) => s.name || '' },
    location: { dir: 'asc', get: (s) => [s.device || '', projLabel(s) || '', s.folder || '', s.name || ''] },
    project: { dir: 'asc', get: (s) => [projLabel(s) || '', s.name || ''] },
    age: { dir: 'desc', get: (s) => s.ageDays || 0 }
  };

  /** Numbers subtract, everything else compares as Chinese-aware text. */
  function compareValues(a, b) {
    const aTuple = Array.isArray(a);
    const bTuple = Array.isArray(b);
    if (aTuple || bTuple) {
      const av = aTuple ? a : [a];
      const bv = bTuple ? b : [b];
      const n = Math.max(av.length, bv.length);
      for (let i = 0; i < n; i++) {
        const c = compareValues(av[i] == null ? '' : av[i], bv[i] == null ? '' : bv[i]);
        if (c) return c;
      }
      return 0;
    }
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    return String(a).localeCompare(String(b), 'zh');
  }

  /** Resolve a requested direction, falling back to the key's default. */
  function dirOf(key, dir) {
    if (dir === 'asc' || dir === 'desc') return dir;
    const spec = SORTS[key] || SORTS.attention;
    return spec.dir;
  }

  function sortFn(key, dir) {
    const spec = SORTS[key] || SORTS.attention;
    const sign = dirOf(key, dir) === 'asc' ? 1 : -1;
    return (a, b) => {
      const c = compareValues(spec.get(a), spec.get(b)) * sign;
      // Ties break towards the older skill: a stable, meaningful second key for
      // every column, so equal rows never shuffle between renders.
      return c || ((b.ageDays || 0) - (a.ageDays || 0));
    };
  }

  /** Sorted copy; the caller's array is never mutated. */
  function sortSkills(list, key, dir) {
    return (list || []).slice().sort(sortFn(key, dir));
  }

  /**
   * What a header click does: the same column flips, a different column starts
   * at its own default direction, an unknown key changes nothing.
   * Returns `{ sort, dir }`; `dir: null` means "whatever the key defaults to".
   */
  function nextSort(current, key) {
    const sort = current && SORTS[current.sort] ? current.sort : 'attention';
    const dir = (current && current.dir) || null;
    if (!SORTS[key]) return { sort, dir };
    if (sort === key) return { sort: key, dir: dirOf(key, dir) === 'asc' ? 'desc' : 'asc' };
    return { sort: key, dir: SORTS[key].dir };
  }

  return { projLabel, attentionScore, timeOr, SORTS, compareValues, dirOf, sortFn, sortSkills, nextSort };
});
