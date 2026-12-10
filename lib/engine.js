'use strict';

const path = require('path');
const fs = require('fs');
const { parseFrontmatter } = require('./frontmatter');
const { sha1, toPosix, isWslUnc, parseWslUnc, toUnc } = require('./util');
const { TOOL_DIRS } = require('./config');
const { resolve: resolveAdapter } = require('./adapters');
const wsl = require('./adapters/wsl');
const git = require('./git');
const origin = require('./origin');

/**
 * Bump whenever a cached skill gains or changes a field the UI reads. An old
 * cache is otherwise served happily: it has no `folder`, no `repoTop`, and
 * scope from before the per-directory rule, which the page then renders as if
 * it were current truth.
 */
const CACHE_VERSION = 7;

/**
 * What a scan result depends on, as one opaque string.
 *
 * The version number alone is not enough to tell whether a cache still
 * describes the config on disk: add a scan root and the cached result keeps
 * answering "271 skills" for a folder the config now includes, which reads
 * exactly like the skill is missing. So the inputs that decide *which* skills
 * exist are folded into the cache and compared before it is trusted.
 *
 * Only discovery inputs belong here. Thresholds (staleDays, reviewDays,
 * driftCommits, recentDays) are applied when a skill is decorated, so changing
 * them does not make the cached skill list wrong - and rebuilding it costs a
 * full walk.
 */
function cacheKey(cfg) {
  const c = cfg || {};
  const roots = (c.roots || [])
    .filter((r) => r.enabled !== false)
    .map((r) => [
      r.id || '',
      toPosix(r.path || ''),
      r.scope || 'project',
      r.kind || 'mine',
      Number(r.maxDepth) || 0
    ].join('\u0001'))
    .sort();
  const list = (a) => (a || []).map((s) => String(s).toLowerCase()).sort().join(',');
  const g = c.git || {};
  return [
    roots.join('\u0002'),
    list(c.skipDirs),
    list(c.vendorPatterns),
    g.enabled === false ? 'git-off' : 'git-on',
    g.wsl === false ? 'wsl-off' : 'wsl-on'
  ].join('\u0003');
}

/**
 * Stable, sync-friendly id. Derived from the root id + path relative to it, so
 * that the same skill keeps the same id when the folder sits at a different
 * absolute location on another machine (as long as the root is named the same).
 */
function skillId(rootId, rel) {
  return sha1(rootId + '|' + rel).slice(0, 12);
}

function platformTag(p) {
  if (isWslUnc(p)) return 'wsl';
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'darwin') return 'macos';
  return 'linux';
}

/**
 * Work out which project a skill belongs to, from its path alone.
 *
 * Recognises both layouts people actually use:
 *   <project>/.claude/skills/<name>/SKILL.md
 *   <project>/skills/<name>/SKILL.md
 */
function classify(dir, root) {
  const posixDir = toPosix(dir);
  const rootPosix = toPosix(root.path).replace(/\/+$/, '');
  const rel = posixDir.startsWith(rootPosix)
    ? posixDir.slice(rootPosix.length).replace(/^\/+/, '')
    : posixDir;
  const segs = rel.split('/').filter(Boolean);

  let toolIdx = -1;
  for (let i = segs.length - 1; i >= 0; i--) {
    if (TOOL_DIRS.includes(segs[i].toLowerCase())) { toolIdx = i; break; }
  }

  let projectSegs;
  if (toolIdx >= 0) {
    projectSegs = segs.slice(0, toolIdx);
  } else {
    projectSegs = segs.slice(0, Math.max(0, segs.length - 2));
  }

  // Both spellings show up in the wild: `.../.worktrees/...` and
  // `.../.claude/worktrees/...`.
  const worktree = /(^|\/)(\.)?worktrees?\//.test('/' + rel + '/');

  // A worktree is a checkout of a branch of some repository: `<repo>/.worktrees
  // /<branch>/...`. The branch folder is not the project, so walk back to the
  // repository the worktree was cut from.
  if (worktree) {
    const wtIdx = projectSegs.findIndex((s) => /^(\.)?worktrees?$/i.test(s));
    if (wtIdx > 0) projectSegs = projectSegs.slice(0, wtIdx);
  }

  /**
   * Scope belongs to the skill's own position, not to which root happened to
   * walk it. A global root is not only a skills folder: `~/.codex` also holds
   * worktrees and plugin caches, and anything inside those is a project
   * checkout. A directory counts as global only when it sits in the tool dir
   * itself (`<root>/skills/<name>`) or directly in a global root.
   */
  const rootIsGlobal = (root.scope || 'project') === 'global';
  /**
   * Global shapes, and nothing else:
   *
   *   <root>/skills/<name>            root is the tool dir (~/.claude)
   *   <root>/skills/<bucket>/<name>   same, one level of grouping
   *   <name>                          root points straight at a skills folder
   *   <tool>/skills/<name>            root is the home dir (~)
   *
   * The old test was `toolIdx <= 0`, which treated "no tool dir in the path" as
   * "directly under the root" - so `~/projects/foo/skills/x` read as global
   * when the home dir was a sweep root. A whitelist of shapes is the only
   * version that survives roots pointed at ancestors.
   */
  const rootLast = path.basename(toPosix(root.path).replace(/\/+$/, '')).toLowerCase();
  const rootIsToolDir = TOOL_DIRS.includes(rootLast) || rootLast === 'skills';
  const first = (segs[0] || '').toLowerCase();
  const second = (segs[1] || '').toLowerCase();

  let atToolRoot;
  if (rootIsToolDir) {
    atToolRoot = rootLast === 'skills'
      ? segs.length <= 2
      : (first === 'skills' && segs.length <= 3);
  } else {
    atToolRoot = (TOOL_DIRS.includes(first) && second === 'skills' && segs.length <= 4)
      || segs.length <= 2;
  }
  const isGlobal = rootIsGlobal && !worktree && atToolRoot;

  const projectName = isGlobal
    ? 'global'
    : (projectSegs.length ? projectSegs[projectSegs.length - 1] : path.basename(root.path));
  const projectPath = isGlobal
    ? root.path
    : path.join(root.path, ...(projectSegs.length ? projectSegs : []));

  return {
    rel,
    skillName: segs.length ? segs[segs.length - 1] : path.basename(dir),
    projectName,
    projectPath,
    projectSegs: projectSegs.join('/'),
    toolDir: toolIdx >= 0 ? segs[toolIdx] : '',
    worktree,
    isGlobal
  };
}

/**
 * Where inside its base the skill folder sits: `.claude/skills` inside a repo,
 * `skills` inside `~/.agents`. `base` is the global root for a global skill and
 * the repository root for a project one. The skill's own folder name is
 * dropped, because that is already the name in the first column.
 */
/**
 * Windows paths are case-insensitive, and `git rev-parse` answers with canonical
 * case: a config spelling the drive letter or a folder in lower case would
 * otherwise match nothing. POSIX paths stay case-sensitive, because `Skills` and
 * `skills` really are two folders there.
 */
function foldPath(s) {
  const v = toPosix(s || '');
  return /^[a-z]:\//i.test(v) || v.startsWith('//') ? v.toLowerCase() : v;
}

function folderOf(dir, base) {
  const d = toPosix(dir).replace(/\/+$/, '');
  const b = toPosix(base || '').replace(/\/+$/, '');
  if (!b) return '';
  const dd = foldPath(d);
  const bb = foldPath(b);
  if (dd === bb || dd.startsWith(bb + '/')) {
    // Slice the original string, not the folded one: folder names like `zh-TW`
    // must keep their case.
    const segs = d.slice(b.length).replace(/^\/+/, '').split('/').filter(Boolean);
    return segs.slice(0, -1).join('/');
  }
  // Two spellings of one directory. The scan walked the root exactly as the
  // config wrote it, while git answered with the canonical path: `RUNNER~1` vs
  // `runneradmin` on a Windows runner, `/var` vs `/private/var` on macOS. A
  // plain prefix test cannot see through that, and the folder column came out
  // empty. Find where the tail of `base` sits inside `dir` instead, and take
  // what follows it - at least two segments of it have to match, so a shared
  // folder name alone cannot invent a relationship.
  const dSegs = d.split('/').filter(Boolean);
  const bSegs = b.split('/').filter(Boolean);
  const need = Math.min(2, bSegs.length);
  let best = 0;
  let bestEnd = -1;
  for (let i = 0; i < dSegs.length; i++) {
    let k = 0;
    while (k < bSegs.length && i - k >= 0
      && dSegs[i - k].toLowerCase() === bSegs[bSegs.length - 1 - k].toLowerCase()) k++;
    if (k > best) {
      best = k;
      bestEnd = i;
    }
  }
  if (best < need) return '';
  return dSegs.slice(bestEnd + 1, -1).join('/');
}

/**
 * A short name for a root: `.claude` rather than the whole home directory, and
 * `.workbuddy/skills` when the root points straight at a skills folder.
 */
function rootShort(p) {
  const segs = toPosix(p).split('/').filter(Boolean);
  const last = segs[segs.length - 1] || '';
  if (!last) return '';
  if (last.startsWith('.') || segs.length < 2) return last;
  return segs.slice(-2).join('/');
}

/**
 * Some repositories are named after their role rather than their subject:
 * `battery_scheduling/scripts`, `claude-code-resource/skills`. Used alone those
 * names say nothing and collapse unrelated projects into one bucket, so the
 * folder above them is kept.
 */
const GENERIC_REPO_NAMES = new Set([
  'scripts', 'src', 'app', 'code', 'tools', 'skills',
  'backend', 'frontend', 'web', 'api', 'project', 'repo'
]);

function projectNameOf(repoRoot) {
  const segs = toPosix(repoRoot).replace(/\/+$/, '').split('/').filter(Boolean);
  const last = segs[segs.length - 1] || '';
  const parent = segs[segs.length - 2] || '';
  if (GENERIC_REPO_NAMES.has(last.toLowerCase()) && parent && !/^[a-z]:$/i.test(parent)) {
    return parent + '/' + last;
  }
  return last;
}

/**
 * The name of the worktree a path lives in, taken from the path itself:
 * `.../worktrees/050d/scripts` -> `050d`, `.../.worktrees/task1-clean` ->
 * `task1-clean`. Empty when the path carries no such segment, which happens
 * with `git worktree add ../wt`; the caller then falls back to the folder name.
 *
 * The branch (`git rev-parse --abbrev-ref HEAD`) is the better label when it is
 * available, because a worktree folder is often just a hash.
 */
function worktreeNameOf(p) {
  const segs = toPosix(p || '').replace(/\/+$/, '').split('/').filter(Boolean);
  const i = segs.findIndex((s) => /^(\.)?worktrees?$/i.test(s));
  if (i >= 0 && segs[i + 1]) return segs[i + 1];
  return '';
}


/**
 * Duplicates are counted among *enabled* skills only. Turning off eight of nine
 * copies is supposed to make the ninth stop being a duplicate; counting the
 * disabled ones would leave the warning stuck on forever.
 *
 * Two kinds of "duplicate" are not duplicates at all and are excluded:
 *   - vendor packs: two plugins both shipping `pdf` is the marketplace's
 *     problem, not yours, and you cannot fix it by editing either copy
 *   - worktrees: the same tracked file checked out N times. It is one skill
 *     with N working copies, not N skills.
 *
 * Exported because toggling a skill changes the answer, and re-scanning the disk
 * for that would cost seconds.
 */
function countsForDuplicates(s) {
  return !s.disabled && s.kind !== 'vendor' && !s.worktree && s.origin !== 'upstream';
}

function recomputeDuplicates(skills) {
  const byName = new Map();
  const byHash = new Map();
  for (const s of skills) {
    if (!countsForDuplicates(s)) continue;
    const key = (s.name || '').toLowerCase();
    byName.set(key, (byName.get(key) || 0) + 1);
    byHash.set(s.headHash, (byHash.get(s.headHash) || 0) + 1);
  }
  for (const s of skills) {
    const counted = countsForDuplicates(s);
    s.dupCount = counted ? (byName.get((s.name || '').toLowerCase()) || 1) : 1;
    s.sameContentCount = counted ? (byHash.get(s.headHash) || 1) : 1;
  }
  return skills;
}

/**
 * A pack is the collection a skill was published in: `mattpocock/skills`,
 * `everything-claude-code`, `apifox.com`. One label, many skills - which is the
 * difference between "27 skills" and "27 skills from one place you can act on
 * once".
 *
 * Evidence, strongest first:
 *   lock    an installer's `.skill-lock.json` in a scan root names the source
 *   path    a vendor path pattern, or the repository a checkout came from
 *   remote  the git remote of the repository the skill sits in
 *
 * A skill with none of those gets no pack. Guessing from the folder name would
 * file unrelated skills under one label, and a wrong group is worse than none:
 * the whole point is acting on the group.
 */

/** `git@github.com:owner/repo.git` and `https://host/owner/repo` -> `host/owner/repo`. */
function repoSlug(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)[/:]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(s);
  if (!m) return '';
  return (m[1] + '/' + m[2] + '/' + m[3]).toLowerCase();
}

/** The last meaningful segment of a vendor pattern: `/node_modules/` -> `node_modules`. */
function patternLabel(p) {
  const segs = String(p || '').split('/').filter(Boolean);
  return segs.length ? segs[segs.length - 1] : '';
}

function packFromPatterns(dir, patterns) {
  const d = toPosix(dir).toLowerCase();
  for (const p of patterns || []) {
    const needle = String(p).toLowerCase();
    if (needle && d.includes(needle)) return patternLabel(p);
  }
  return '';
}

/**
 * Lock files live at the root of a scan root (`~/.agents/.skill-lock.json`),
 * keyed by skill name. The skills themselves can be installed elsewhere and
 * symlinked in, so the map is global on purpose - a name lookup, not a path
 * lookup. Callers guard against false positives by only trusting it where the
 * path and git evidence are silent.
 */
function readLocks(roots) {
  const map = new Map();
  for (const root of roots || []) {
    let raw;
    try {
      raw = fs.readFileSync(path.join(root.path, '.skill-lock.json'), 'utf8');
    } catch {
      continue;
    }
    let doc;
    try {
      doc = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch {
      continue;
    }
    const skills = (doc && doc.skills) || {};
    for (const [name, v] of Object.entries(skills)) {
      const source = v && v.source ? String(v.source).trim() : '';
      if (!source) continue;
      for (const key of [name, name.toLowerCase()]) {
        if (!map.has(key)) map.set(key, { source, sourceType: String(v.sourceType || '') });
      }
    }
  }
  return map;
}

function assignPacks(skills, roots, cfg) {
  const locks = readLocks(roots);
  const patterns = (cfg && cfg.vendorPatterns) || [];

  for (const s of skills) {
    s.packId = '';
    s.packLabel = '';
    s.packWhy = '';

    const hit = locks.get(s.name) || locks.get(String(s.name || '').toLowerCase());
    // Only where nothing better exists: a git checkout knows its own remote,
    // and a vendor path already says what it is. The global-scope guard keeps a
    // project skill that happens to share a name (`tdd`) out of someone's pack.
    if (hit && s.kind !== 'vendor' && !s.hasRepo && s.scope === 'global') {
      s.packId = 'lock:' + hit.source;
      s.packLabel = hit.source;
      s.packWhy = 'lock';
      continue;
    }

    const slug = repoSlug(s.repoRemote);
    if (slug) {
      // A remote is the one piece of evidence that does not change with the
      // shape of the checkout: the same repo cloned to `x/skills` and to `x`
      // has to land in the same pack, or the sidebar shows two halves of one
      // collection and neither can be acted on as a whole.
      s.packId = 'repo:' + slug;
      // The host is noise in a sidebar; `owner/repo` is what a human recognises.
      s.packLabel = slug.split('/').slice(1).join('/');
      s.packWhy = 'remote';
      continue;
    }

    if (s.kind === 'vendor') {
      // The folder *above* the skill, never the skill's own name: a pack called
      // `weird-box` must not become nineteen packs, one per skill.
      const label = (s.repoTop && projectNameOf(s.repoTop))
        || packFromPatterns(s.dir, patterns)
        || path.basename(path.dirname(toPosix(s.dir)));
      s.packId = 'path:' + String(label).toLowerCase();
      s.packLabel = label;
      s.packWhy = 'path';
    }
  }
  return skills;
}

/**
 * Walk every enabled root and return the normalised skill list.
 * Read-only: never writes to a skill file, never moves anything.
 */
async function scan(cfg, opts = {}) {
  const t0 = Date.now();
  const errors = [];
  const all = [];
  const roots = (cfg.roots || []).filter((r) => r.enabled !== false);
  const onRoot = opts.onRoot || (() => {});

  for (const root of roots) {
    const adapter = resolveAdapter(root.path);
    let items = [];
    try {
      items = await adapter.list(root.path, {
        maxDepth: root.maxDepth || 8,
        skipDirs: cfg.skipDirs || []
      });
    } catch (e) {
      errors.push({ root: root.id, message: String((e && e.message) || e) });
    }

    // A directory can briefly hold both names if a rename was interrupted;
    // prefer the live manifest so the skill reads as enabled.
    const byDir = new Map();
    for (const it of items) {
      const prev = byDir.get(it.dir);
      if (!prev || (prev.disabled && !it.disabled)) byDir.set(it.dir, it);
    }

    for (const it of byDir.values()) {
      const info = classify(it.dir, root);
      const fm = parseFrontmatter(it.head);
      const headHash = sha1(String(it.head || '').replace(/\r\n/g, '\n'));
      const lowerDir = toPosix(it.dir).toLowerCase();
      const vendor = (cfg.vendorPatterns || []).some((p) => lowerDir.includes(String(p).toLowerCase()));

      all.push({
        id: skillId(root.id, info.rel),
        name: (fm.name || info.skillName || path.basename(it.dir)).trim(),
        description: (fm.description || '').trim(),
        tags: fm.tags || [],
        dir: it.dir,
        file: path.join(it.dir, it.file || 'SKILL.md'),
        disabled: !!it.disabled,
        rootId: root.id,
        rootLabel: root.label,
        rootPath: root.path,
        device: root.device || '',
        os: platformTag(it.dir),
        // classify() decides this per directory: a worktree under a global root
        // is a project checkout, not a global skill.
        scope: info.isGlobal ? 'global' : 'project',
        kind: vendor ? 'vendor' : (root.kind || 'mine'),
        toolDir: info.toolDir,
        project: info.projectName,
        projectPath: info.projectPath,
        rel: info.rel,
        worktree: info.worktree,
        worktreeName: '',
        worktreeFolder: '',
        mtime: it.mtime,
        size: it.size,
        headHash,
        dupCount: 1,
        sameContentCount: 1,
        skillCommit: null,
        skillCommitAt: null,
        driftCommits: null,
        projectHeadAt: null,
        driftDays: null
      });
    }
    onRoot(root, items.length);
  }

  // The same physical folder can be reached through two configured roots
  // (a global skills dir plus its parent project). That used to show up as a
  // skill duplicating itself, with two ids competing for one folder.
  const byDir = new Map();
  for (const s of all) {
    const key = toPosix(s.dir).replace(/\/+$/, '');
    if (!byDir.has(key)) byDir.set(key, s);
  }
  const skills = [...byDir.values()];

  // One git probe serves two questions: where did this come from, and which
  // repository is it part of. Vendor packs are excluded from the *origin*
  // decision (their path already answers it), but they still need naming - a
  // clone of everything-claude-code should read as that repo, not as `skills`
  // or `zh-TW`. So the probe covers every skill that has a directory to probe.
  const probeTargets = skills.filter((s) => s.projectPath);
  const localProjects = [...new Set(probeTargets.filter((s) => !isWslUnc(s.projectPath)).map((s) => s.projectPath))];
  const originByDistro = new Map();
  for (const s of probeTargets.filter((x) => isWslUnc(x.projectPath))) {
    const w = parseWslUnc(s.projectPath);
    if (!w) continue;
    if (!originByDistro.has(w.distro)) originByDistro.set(w.distro, new Set());
    originByDistro.get(w.distro).add(w.posix);
  }

  const remoteMap = new Map();
  if (localProjects.length) {
    const found = await git.remotes(localProjects, { concurrency: 6 });
    for (const [k, v] of found) remoteMap.set(k, v);
  }
  for (const [distro, set] of originByDistro) {
    const found = await wsl.remotes(distro, [...set]);
    // `git rev-parse` inside the distro answers in POSIX paths; the rest of the
    // scanner (and the drift pass) compares directories as UNC.
    for (const [posix, v] of found) {
      remoteMap.set(toUnc(distro, posix), v && v.top ? { ...v, top: toUnc(distro, v.top) } : v);
    }
  }

  for (const s of skills) {
    const r = s.projectPath ? remoteMap.get(s.projectPath) : null;
    s.repoRemote = r && r.url ? r.url : '';
    s.repoTop = r && r.top ? r.top : '';
    s.hasRepo = !!s.repoTop;
    // The path heuristic can only name the folder just above the tool dir, so
    // `docs/zh-TW/skills` and `skills/skills` become bogus project names. When
    // the folder is a git checkout we know better: the repository *is* the
    // project. Worktrees keep the name we already resolved for them, because
    // their own toplevel is the branch folder, not the project.
    if (s.repoTop && s.scope !== 'global' && !s.worktree) {
      const name = projectNameOf(s.repoTop);
      if (name) {
        s.project = name;
        s.projectPath = s.repoTop;
      }
    }
    Object.assign(s, origin.classify(s, cfg));
  }

  assignPacks(skills, roots, cfg);

  // A checkout's own toplevel can be a branch folder: `git worktree add ../wt`
  // leaves no `worktrees/` segment behind, so the path alone cannot tell. Ask
  // git where the repository actually lives; outside a worktree the answer is
  // the toplevel we already have and nothing changes.
  const nameTargets = skills.filter((s) => s.scope === 'project' && s.projectPath);
  if (nameTargets.length) {
    // Map<checkout path, { root, branch }>: the repository behind it, and the
    // branch it has checked out.
    const infos = new Map();
    const localNames = [...new Set(nameTargets.filter((s) => !isWslUnc(s.projectPath)).map((s) => s.projectPath))];
    if (localNames.length) {
      for (const [k, v] of await git.commonDirs(localNames)) if (v && v.root) infos.set(k, v);
    }
    const nameByDistro = new Map();
    for (const s of nameTargets.filter((x) => isWslUnc(x.projectPath))) {
      const w = parseWslUnc(s.projectPath);
      if (!w) continue;
      if (!nameByDistro.has(w.distro)) nameByDistro.set(w.distro, new Set());
      nameByDistro.get(w.distro).add(w.posix);
    }
    for (const [distro, set] of nameByDistro) {
      const found = await wsl.commonDirs(distro, [...set]);
      for (const [posix, info] of found) {
        if (!info || !info.root) continue;
        infos.set(toUnc(distro, posix), { root: toUnc(distro, info.root), branch: info.branch || '' });
      }
    }
    for (const s of nameTargets) {
      const info = infos.get(s.projectPath);
      if (!info) continue;
      s.repoMain = info.root;
      s.repoBranch = info.branch || '';
      const name = projectNameOf(info.root);
      if (name) {
        s.project = name;
        s.projectPath = info.root;
      }
    }
  }

  // `classify()` collapses `.worktrees/<branch>` into the repository, so the
  // probe above looked at the main checkout and saw no worktree at all. For
  // paths that name one, ask git from the skill's own folder instead. This is
  // also the only place that knows the branch, and a folder like `050d` says
  // nothing to a human.
  const namedWts = [...new Set(skills
    .filter((s) => s.scope === 'project' && /(^|\/)(\.)?worktrees?\//i.test(toPosix(s.dir)))
    .map((s) => s.dir))];
  if (namedWts.length) {
    const found = new Map();
    const localWts = namedWts.filter((d) => !isWslUnc(d));
    if (localWts.length) {
      for (const [k, v] of await git.commonDirs(localWts)) if (v && v.top) found.set(k, v);
    }
    const wtByDistro = new Map();
    for (const d of namedWts.filter(isWslUnc)) {
      const w = parseWslUnc(d);
      if (!w) continue;
      if (!wtByDistro.has(w.distro)) wtByDistro.set(w.distro, new Set());
      wtByDistro.get(w.distro).add(w.posix);
    }
    for (const [distro, set] of wtByDistro) {
      const got = await wsl.commonDirs(distro, [...set]);
      for (const [posix, v] of got) {
        if (!v || !v.top) continue;
        found.set(toUnc(distro, posix), {
          top: toUnc(distro, v.top),
          root: toUnc(distro, v.root),
          branch: v.branch || ''
        });
      }
    }
    for (const s of skills) {
      const c = found.get(s.dir);
      if (!c) continue;
      s.repoTop = c.top;
      s.repoMain = c.root;
      s.repoBranch = c.branch || '';
    }
  }

  // Label the worktree. Two toplevels that disagree mean this directory is a
  // checkout of a branch rather than the repository itself - which also catches
  // `git worktree add ../wt`, where no `worktrees/` segment exists to test.
  for (const s of skills) {
    if (s.scope !== 'project') continue;
    const own = foldPath(s.repoTop || '');
    const main = foldPath(s.repoMain || '');
    s.worktree = !!(own && main ? own !== main : s.worktree);
    if (!s.worktree) {
      s.worktreeName = '';
      s.worktreeFolder = '';
      continue;
    }
    const folder = worktreeNameOf(s.repoTop) || worktreeNameOf(s.dir)
      || path.basename(toPosix(s.repoTop || s.dir).replace(/\/+$/, ''));
    // The branch is the readable name; a folder like `050d` is just a hash.
    s.worktreeFolder = folder;
    s.worktreeName = s.repoBranch && s.repoBranch !== 'HEAD' ? s.repoBranch : folder;
  }

  // Where the skill actually sits, so the list can show a folder and not only
  // a name. For a global skill the base is the user-level root (`.agents`), for
  // a project skill it is the checkout it lives in - the worktree, when there is
  // one, because that is the tree the path is actually inside.
  for (const s of skills) {
    const base = s.scope === 'global' ? s.rootPath : (s.repoTop || s.projectPath || s.rootPath);
    s.folder = folderOf(s.dir, base);
    if (s.scope !== 'global') {
      s.folderLabel = s.folder;
    } else {
      // Global skills are named by their tool dir, so `.claude/skills` reads
      // the same whether the root is `~/.claude`, `~/.claude/skills` or the
      // home directory itself.
      const short = rootShort(s.rootPath);
      const first = (s.folder || '').split('/')[0];
      s.folderLabel = !s.folder ? short
        : (first.startsWith('.') ? s.folder : short + '/' + s.folder);
    }
  }

  recomputeDuplicates(skills);

  // Real drift: how many commits the repo made after the skill was last
  // touched. Skipped for worktrees (duplicated history) and vendor packs
  // (someone else's repo). WSL is handled inside the distro, one call per
  // batch, because spawning wsl.exe per skill is unusably slow.
  if (cfg.git && cfg.git.enabled && opts.git !== false) {
    const targets = skills.filter((s) => !s.worktree && s.kind !== 'vendor' && s.origin !== 'upstream' && s.projectPath && !s.disabled);
    const local = targets.filter((s) => !isWslUnc(s.dir));
    const byDistro = new Map();
    for (const s of targets.filter((x) => isWslUnc(x.dir))) {
      const w = parseWslUnc(s.dir);
      if (!w) continue;
      if (!byDistro.has(w.distro)) byDistro.set(w.distro, []);
      byDistro.get(w.distro).push({ skill: s, posix: w.posix });
    }

    const assign = (s, d) => {
      if (!d) return;
      s.skillCommit = d.lastSha;
      s.skillCommitAt = d.lastAt;
      s.driftCommits = d.commitsAfter;
      s.projectHeadAt = d.headAt;
      s.driftDays = d.headAt && d.lastAt ? Math.round((d.headAt - d.lastAt) / 86400000) : null;
    };

    if (local.length) {
      const map = await git.drift(
        local.slice(0, 500).map((s) => ({ dir: s.dir, projectPath: s.projectPath })),
        { concurrency: 8, timeout: 4000 }
      );
      for (const s of local) assign(s, map.get(s.dir));
    }

    if (byDistro.size) {
      for (const [distro, items] of byDistro) {
        const map = await wsl.drift(distro, items.map((x) => x.posix));
        for (const x of items) assign(x.skill, map.get(x.posix));
      }
    }
  }

  skills.sort((a, b) => b.mtime - a.mtime);

  return {
    version: CACHE_VERSION,
    key: cacheKey(cfg),
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - t0,
    errors,
    skills
  };
}

module.exports = {
  scan, classify, skillId, recomputeDuplicates, cacheKey,
  assignPacks, repoSlug, packFromPatterns, readLocks,
  folderOf, rootShort, projectNameOf, worktreeNameOf, foldPath, CACHE_VERSION
};
