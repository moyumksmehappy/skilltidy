'use strict';

const $ = (s) => document.querySelector(s);
const el = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };

/**
 * The dashboard is normally viewed inside an IDE preview pane, which is a
 * sandboxed iframe: `confirm()` and `alert()` are dropped there and report
 * nothing back, so a click looked like it did nothing at all. Everything that
 * used to call them goes through these two.
 */
function toast(msg, kind) {
  const t = $('#toast');
  if (!t) return;
  t.textContent = msg;
  t.className = 'toast' + (kind === 'err' ? ' err' : '');
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, kind === 'err' ? 5200 : 3000);
}

function askConfirm(title, message, okLabel) {
  return new Promise((resolve) => {
    const box = $('#confirmModal');
    const done = (v) => {
      box.hidden = true;
      $('#confirmYes').onclick = null;
      $('#confirmNo').onclick = null;
      resolve(v);
    };
    $('#confirmTitle').textContent = title;
    $('#confirmMsg').textContent = message;
    $('#confirmYes').textContent = okLabel || '确认';
    $('#confirmYes').onclick = () => done(true);
    $('#confirmNo').onclick = () => done(false);
    box.hidden = false;
    $('#confirmYes').focus();
  });
}

/** Sorting lives in sort.js so it can be unit-tested without a browser. */
const Sort = window.SkillTidySort;
const SORTS = Sort.SORTS;
const sortFn = Sort.sortFn;

const VIEWS = [
  { id: 'decisions', label: '待决策', fn: (s) => !!s.decision },
  // What you wrote or edited this week. It is not a decision - nothing proves
  // it wrong - but without its own view a brand-new skill sinks to the bottom
  // of a 200-row list and looks like it was never scanned.
  { id: 'recent', label: '刚改过', fn: (s) => s.flags.recent },
  { id: 'attention', label: '待处理', fn: (s) => !!s.decision || s.flags.dueReview },
  { id: 'all', label: '全部技能', fn: () => true, includeOff: true },
  { id: 'confirmed', label: '待确认', fn: (s) => s.flags.neverReviewed },
  { id: 'due', label: '该复查了', fn: (s) => s.flags.dueReview },
  { id: 'drift', label: '项目已领先', fn: (s) => s.flags.drift },
  { id: 'dup', label: '重复副本', fn: (s) => s.flags.dup },
  // Not duplicates (that is the point), but they do inflate the list: one skill
  // checked out once per branch. This is where you see which checkouts exist.
  { id: 'worktree', label: 'worktree 副本', fn: (s) => s.worktree },
  { id: 'stale', label: '很久没动', fn: (s) => s.flags.stale },
  { id: 'starred', label: '收藏', fn: (s) => s.meta.star },
  { id: 'vendor', label: '上游 / 开源', fn: (s) => s.origin === 'upstream' },
  { id: 'disabled', label: '已停用', fn: (s) => s.flags.disabled, off: true },
  { id: 'archived', label: '已归档', fn: (s) => s.meta.archived, archived: true }
];

/**
 * One definition of what each view contains, shared by the list and by the
 * counter next to the view name. Archived and disabled skills are pulled out of
 * every normal view: they are not asking for attention any more.
 */
function inView(s, v) {
  if (v.archived) return s.meta.archived;
  if (v.off) return !s.meta.archived && s.flags.disabled;
  // "全部技能" really means all of them, including the ones you switched off:
  // it is the escape hatch when you cannot find something in any other view.
  if (v.includeOff) return !s.meta.archived;
  return !s.meta.archived && !s.flags.disabled && v.fn(s);
}

const state = {
  data: null,
  view: 'decisions',
  q: '',
  device: null,
  project: null,
  tag: null,
  origin: null,
  scope: null,
  // Which published pack the list is narrowed to - "everything from
  // mattpocock/skills". Kept apart from `origin` (mine vs upstream), because a
  // pack can be yours and a repo can be neither.
  pack: null,
  sort: 'attention',
  // null = use the sort's own default direction. Clicking the same header again
  // flips it, so this only ever holds an explicit 'asc' / 'desc'.
  dir: null,
  current: null,
  editing: false,
  files: [],
  fileSel: 'SKILL.md',
  editRoots: [],
  showArchived: false
};

/* ---------------- utils ---------------- */

const OS_LABEL = { wsl: 'WSL', windows: 'WIN', macos: 'MAC', linux: 'LNX' };
const osLabel = (os) => OS_LABEL[os] || String(os || '?').toUpperCase().slice(0, 4);
const projLabel = Sort.projLabel;
const projName = (p) => (p === 'global' ? '全局' : p);

const DECISION_LABEL = { drift: '项目已领先', dup: '重复副本' };

/** How a pack was recognised, shown as the row's tooltip. */
const PACK_WHY = {
  lock: '来自安装清单记录的来源',
  path: '按目录路径 / 检出的仓库归类',
  remote: '按 git remote 归类'
};

/**
 * The bulk bar appears only when a pack is selected. It acts on the whole pack,
 * including copies that are already off or archived, and says so - acting on
 * the visible rows instead would silently skip exactly the ones you just turned
 * off and are trying to turn back on.
 */
function renderBulkBar() {
  const bar = $('#bulkBar');
  if (!bar) return;
  const group = state.pack ? state.data.skills.filter((s) => s.packId === state.pack) : [];
  if (!group.length) { bar.hidden = true; return; }
  const off = group.filter((s) => s.flags.disabled).length;
  const arch = group.filter((s) => s.meta.archived).length;
  const bits = [`${group[0].packLabel || state.pack}：${group.length} 个`];
  if (off) bits.push(`已停用 ${off}`);
  if (arch) bits.push(`已归档 ${arch}`);
  $('#bulkLabel').textContent = bits.join(' · ');
  bar.hidden = false;
}

async function bulkRun(action, extra) {
  const group = state.pack ? state.data.skills.filter((s) => s.packId === state.pack) : [];
  const ids = group.map((s) => s.id);
  if (!ids.length) return;

  if (action === 'disable') {
    const ok = await askConfirm(`停用这一组的 ${ids.length} 个技能？`,
      '把 SKILL.md 改名成 SKILL.md.disabled，agent 就不再加载它。内容一个字节不改，改回来即恢复。', '停用');
    if (!ok) return;
  }
  if (action === 'archive') {
    const ok = await askConfirm(`归档这一组的 ${ids.length} 个技能？`,
      '归档后它们从列表里消失，文件不动。视图「已归档」里可以取消归档。', '归档');
    if (!ok) return;
  }
  if (action === 'confirm') {
    // The ledger means "I looked at this". Stamping 27 at once is a claim the
    // dashboard cannot verify, so it asks before writing it down.
    const ok = await askConfirm(`给 ${ids.length} 个技能一起盖章？`,
      '账本记的是「你看过它，它仍然成立」。一次确认一整组，等于宣称你逐个看过——如果不是，以后它不会再提醒你。', '仍然全部成立');
    if (!ok) return;
  }

  try {
    const r = await api('/api/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, ids, ...(extra || {}) })
    });
    state.data = r.state;
    render();
    if (r.failed && r.failed.length) {
      toast(`${r.changed} 个成功，${r.failed.length} 个失败：${r.failed[0].error}`, 'err');
    } else {
      toast(`${r.changed} 个已处理`);
    }
  } catch (e) {
    toast('批量操作失败：' + e.message, 'err');
  }
}

function bindBulk() {
  const applyTag = () => {
    const v = $('#bulkTag').value.trim();
    if (!v) { toast('先写一个标签名', 'err'); return; }
    bulkRun('tag', { tags: [v] }).then(() => { $('#bulkTag').value = ''; });
  };
  $('#bulkDisable').onclick = () => bulkRun('disable');
  $('#bulkEnable').onclick = () => bulkRun('enable');
  $('#bulkArchive').onclick = () => bulkRun('archive');
  $('#bulkUnarchive').onclick = () => bulkRun('unarchive');
  $('#bulkConfirm').onclick = () => bulkRun('confirm');
  $('#bulkTagBtn').onclick = applyTag;
  $('#bulkTag').onkeydown = (e) => { if (e.key === 'Enter') applyTag(); };
}

/**
 * A worktree is one skill checked out N times, so the useful fact is which
 * checkout this is and which branch it holds - the folder alone is often a hash
 * like `050d`.
 */
function wtDetail(s) {
  const lines = ['worktree：' + (s.worktreeName || '未知分支')];
  if (s.worktreeFolder && s.worktreeFolder !== s.worktreeName) lines.push('目录：' + s.worktreeFolder);
  if (s.project) lines.push('主仓库：' + s.project);
  if (s.repoTop) lines.push(s.repoTop);
  return lines.join('\n');
}

/** Short, human-readable provenance. The raw evidence stays in the tooltip. */
function originBrief(s) {
  if (s.originManual) return '手动标记';
  switch (s.originKind) {
    case 'bundled': return '工具自带';
    case 'oss': return s.originWhy && s.originWhy.indexOf('git:') === 0 ? '上游仓库' : '第三方目录';
    case 'self': return '你的仓库';
    case 'team': return '公司仓库';
    case 'local-git': return '本地 git';
    case 'local': return '本地目录';
    default: return '';
  }
}

function originDetail(s) {
  if (s.originManual) return '你手动标记为「' + (s.origin === 'upstream' ? '上游' : '我的') + '」';
  const why = s.originWhy || '';
  if (why.indexOf('git:') === 0) return 'git remote: ' + why.slice(4);
  if (why === 'path:.system') return '位于工具自带目录 .system';
  if (why === 'path:vendor') return '路径命中第三方 / 插件目录';
  if (why === 'git:no-remote') return '本地 git 仓库，没有 remote';
  if (why === 'no-git') return '不在 git 仓库里，按本地技能处理';
  return why;
}

function relTime(ms) {
  if (!ms) return '—';
  const d = Math.floor((Date.now() - ms) / 86400000);
  if (d <= 0) return '今天';
  if (d === 1) return '昨天';
  if (d < 30) return d + ' 天前';
  if (d < 365) return Math.round(d / 30) + ' 个月前';
  return (d / 365).toFixed(1) + ' 年前';
}
/** Keep the current view in the URL so a refresh, a bookmark or a shared link
 *  lands on the same slice of the list. The skill drawer keeps using the hash. */
function syncUrl() {
  const p = new URLSearchParams();
  if (state.view !== 'decisions') p.set('view', state.view);
  if (state.q) p.set('q', state.q);
  if (state.sort !== 'attention') p.set('sort', state.sort);
  if (state.dir) p.set('dir', state.dir);
  if (state.project) p.set('project', state.project);
  if (state.device) p.set('device', state.device);
  if (state.tag) p.set('tag', state.tag);
  if (state.origin) p.set('origin', state.origin);
  if (state.scope) p.set('scope', state.scope);
  if (state.pack) p.set('pack', state.pack);
  const qs = p.toString();
  history.replaceState(null, '', location.pathname + (qs ? '?' + qs : '') + location.hash);
}

function readUrl() {
  const p = new URLSearchParams(location.search);
  const v = p.get('view');
  if (v && VIEWS.some((x) => x.id === v)) state.view = v;
  state.q = p.get('q') || '';
  if (state.q) $('#q').value = state.q;
  const sort = p.get('sort');
  if (sort && $('#sort').querySelector('option[value="' + sort + '"]')) {
    state.sort = sort;
    $('#sort').value = sort;
  }
  const dir = p.get('dir');
  if (dir === 'asc' || dir === 'desc') state.dir = dir;
  state.project = p.get('project') || null;
  state.device = p.get('device') || null;
  state.tag = p.get('tag') || null;
  const origin = p.get('origin');
  state.origin = origin === 'mine' || origin === 'upstream' ? origin : null;
  const scope = p.get('scope');
  state.scope = scope === 'global' || scope === 'project' ? scope : null;
  state.pack = p.get('pack') || null;
}
function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Back to the whole library: the escape hatch every empty state points at. */
function showAll() {
  clearSearch();
  state.view = 'all';
  state.sort = 'attention';
  state.dir = null;
  state.scope = null;
  state.origin = null;
  state.project = null;
  state.device = null;
  state.tag = null;
  state.pack = null;
  render();
}

/** Search is global, so touching any facet means "I am done searching". */
function clearSearch() {
  if (!state.q) return;
  state.q = '';
  const box = $('#q');
  if (box) box.value = '';
}

/** Off-canvas navigation, so a narrow window still keeps every view reachable. */
function toggleNav(open) {
  const sb = $('#sidebar');
  const bd = $('#sidebarBackdrop');
  if (!sb || !bd) return;
  const want = typeof open === 'boolean' ? open : !sb.classList.contains('open');
  sb.classList.toggle('open', want);
  bd.hidden = !want;
}

/* ---------------- markdown ---------------- */

function md(src) {
  let text = String(src || '').replace(/\r\n/g, '\n');
  if (text.replace(/^\uFEFF/, '').startsWith('---')) {
    const clean = text.replace(/^\uFEFF/, '');
    const end = clean.indexOf('\n---', 3);
    if (end > -1) text = clean.slice(end + 4).replace(/^\n+/, '');
  }
  const lines = text.split('\n');
  let out = [];
  let i = 0;
  let inFence = false;
  let fence = [];
  let list = [];
  let quote = [];

  const flushList = () => { if (list.length) { out.push('<ul>' + list.map((t) => '<li>' + t + '</li>').join('') + '</ul>'); list = []; } };
  const flushQuote = () => { if (quote.length) { out.push('<blockquote>' + quote.join('<br>') + '</blockquote>'); quote = []; } };

  while (i < lines.length) {
    const raw = lines[i];
    const line = raw;
    if (/^```/.test(line.trim())) {
      if (!inFence) { inFence = true; fence = []; }
      else { out.push('<pre><code>' + esc(fence.join('\n')) + '</code></pre>'); inFence = false; }
      i++; continue;
    }
    if (inFence) { fence.push(raw); i++; continue; }

    if (!line.trim()) { flushList(); flushQuote(); i++; continue; }

    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      flushList(); flushQuote();
      const lv = Math.min(h[1].length, 3);
      out.push('<h' + lv + '>' + inline(h[2]) + '</h' + lv + '>');
      i++; continue;
    }
    if (/^\s*([-*+])\s+/.test(line)) {
      flushQuote();
      list.push(inline(line.replace(/^\s*([-*+])\s+/, '')));
      i++; continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      flushQuote();
      list.push(inline(line.replace(/^\s*\d+\.\s+/, '')));
      i++; continue;
    }
    if (/^>\s?/.test(line)) { flushList(); quote.push(inline(line.replace(/^>\s?/, ''))); i++; continue; }
    if (/^(---|\*\*\*|___)\s*$/.test(line)) { flushList(); flushQuote(); out.push('<hr>'); i++; continue; }
    if (/^\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      flushList(); flushQuote();
      const rows = [line];
      i += 2;
      while (i < lines.length && /^\|.*\|\s*$/.test(lines[i])) { rows.push(lines[i]); i++; }
      const cells = (r) => r.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      let t = '<table><thead><tr>' + cells(rows[0]).map((c) => '<th>' + inline(c) + '</th>').join('') + '</tr></thead><tbody>';
      for (let k = 1; k < rows.length; k++) t += '<tr>' + cells(rows[k]).map((c) => '<td>' + inline(c) + '</td>').join('') + '</tr>';
      out.push(t + '</tbody></table>');
      continue;
    }
    flushList(); flushQuote();
    out.push('<p>' + inline(line) + '</p>');
    i++;
  }
  if (inFence && fence.length) out.push('<pre><code>' + esc(fence.join('\n')) + '</code></pre>');
  flushList(); flushQuote();
  return out.join('\n');

  function inline(t) {
    let s = esc(t);
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
    s = s.replace(/(^|[^*])\*([^*]+)\*/g, '$1<i>$2</i>');
    s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
    return s;
  }
}

/* ---------------- data ---------------- */

async function api(path, opts) {
  const r = await fetch(path, opts);
  if (!r.ok) throw new Error('请求失败 ' + r.status);
  return r.json();
}

async function load() {
  state.data = await api('/api/state');
  readUrl();
  render();
  const h = decodeURIComponent(location.hash.replace(/^#/, ''));
  if (h) {
    const s = state.data.skills.find((x) => x.id === h);
    if (s) openDrawer(s);
  }
}

async function scan() {
  const btn = $('#btnScan');
  btn.disabled = true; btn.textContent = '扫描中…';
  try {
    state.data = await api('/api/scan', { method: 'POST' });
    render();
  } catch (e) {
    toast('扫描失败：' + e.message, 'err');
  } finally {
    btn.disabled = false; btn.textContent = '重新扫描';
  }
}

/* ---------------- sort ---------------- */

/** Paint the arrow and aria-sort so the current ordering is visible, not guessed. */
function syncSortHeaders() {
  const dir = Sort.dirOf(state.sort, state.dir);
  for (const th of document.querySelectorAll('th.sortable')) {
    const on = th.dataset.sort === state.sort;
    th.classList.toggle('sorted', on);
    th.setAttribute('aria-sort', on ? (dir === 'asc' ? 'ascending' : 'descending') : 'none');
    const arrow = th.querySelector('.arrow');
    if (arrow) arrow.textContent = on ? (dir === 'asc' ? '↑' : '↓') : '';
  }
}

function applySort(key) {
  if (!SORTS[key]) return;
  const next = Sort.nextSort({ sort: state.sort, dir: state.dir }, key);
  state.sort = next.sort;
  state.dir = next.dir;
  const sel = $('#sort');
  if (sel.querySelector('option[value="' + key + '"]')) sel.value = key;
  render();
}

/* ---------------- render ---------------- */

function filterSkills() {
  const v = VIEWS.find((x) => x.id === state.view) || VIEWS[0];
  // A search is a "where is this thing" question, not a filter on the current
  // slice. Searching inside "decisions" made a brand-new skill (status: new)
  // unfindable, which reads as "it was never scanned". So while a query is
  // active, every skill is searched and the other facets are ignored; clearing
  // the query restores whatever view and filters you had.
  const searching = !!state.q;
  let list = state.data.skills.filter((s) => (searching ? true : inView(s, v)));
  if (!searching) {
    if (state.device) list = list.filter((s) => s.device === state.device);
    if (state.project) list = list.filter((s) => s.project === state.project);
    if (state.origin) list = list.filter((s) => s.origin === state.origin);
    if (state.scope) list = list.filter((s) => s.scope === state.scope);
    if (state.pack) list = list.filter((s) => s.packId === state.pack);
    if (state.tag) {
      const t = state.tag.toLowerCase();
      list = list.filter((s) => (s.meta.tags || []).some((x) => x.toLowerCase() === t));
    }
  }
  if (searching) {
    const q = state.q.toLowerCase();
    list = list.filter((s) =>
      (s.name + ' ' + s.description + ' ' + s.project + ' ' + (s.meta.tags || []).join(' ') + ' ' + s.rel)
        .toLowerCase().includes(q));
  }
  list.sort(sortFn(state.sort, state.dir));
  return list;
}

function render() {
  const active = state.data.skills.filter((s) => !s.meta.archived && !s.flags.disabled);

  const drift = active.filter((s) => s.flags.drift).length;
  const dup = active.filter((s) => s.flags.dup).length;
  const decisions = active.filter((s) => !!s.decision).length;
  const never = active.filter((s) => s.flags.neverReviewed).length;
  const reviewed = active.length - never;
  const pct = active.length ? Math.round((reviewed / active.length) * 100) : 0;

  $('#statTotal').textContent = active.length;
  $('#statDecision').textContent = decisions;
  $('#statDecisionCell').title = decisions
    ? ['有证据说明它可能不对', `项目已领先 ${drift} · 重复副本 ${dup}`].join('\n')
    : '没有发现需要决策的技能';
  $('#statConfirmed').textContent = never;
  $('#statConfirmedCell').title = never
    ? `${never} 个技能你还没确认过它是否仍然成立`
    : '全部确认过了';
  $('#statReviewed').textContent = reviewed;
  $('#statReviewedCell').title = `账本覆盖 ${pct}%（${reviewed}/${active.length}）`;

  // The top-bar shortcut mirrors the "全部技能" view so it is reachable even
  // when the sidebar is off-canvas.
  const allCount = state.data.skills.filter((s) => !s.meta.archived).length;
  $('#btnAllCount').textContent = allCount;
  $('#btnAll').classList.toggle('on', state.view === 'all' && !state.q);

  // A quiet line above the table: "you changed 3 skills today". Without it the
  // default view (decisions only) makes fresh work look missing.
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const changedToday = active.filter((s) => s.mtime >= todayStart.getTime()).length;
  const hint = $('#recentHint');
  if (changedToday && state.view !== 'recent') {
    hint.hidden = false;
    hint.innerHTML = '';
    hint.appendChild(el('span', null, `今天改过 ${changedToday} 个`));
    const b = el('button', 'link-btn', '查看');
    b.onclick = () => { state.view = 'recent'; state.sort = 'mtime'; render(); };
    hint.appendChild(b);
  } else {
    hint.hidden = true;
  }

  // nav
  const nav = $('#nav');
  nav.innerHTML = '';
  const all = state.data.skills;
  for (const v of VIEWS) {
    const n = all.filter((s) => inView(s, v)).length;
    const li = el('li');
    li.dataset.view = v.id;
    if (state.view === v.id) li.classList.add('active');
    li.appendChild(el('span', null, v.label));
    li.appendChild(el('span', 'cnt', n));
    li.onclick = () => {
      clearSearch();
      state.view = v.id;
      state.project = null;
      // "Just changed" is a time question, so sort it by time. Any other view
      // keeps whatever sort you picked.
      if (v.id === 'recent') state.sort = 'mtime';
      render();
    };
    nav.appendChild(li);
  }

  // scope - "is this skill available everywhere, or only inside one repo?"
  const scopeList = $('#scopeList');
  scopeList.innerHTML = '';
  const scopePool = all.filter((s) => !s.meta.archived && !s.flags.disabled);
  const globalCount = scopePool.filter((s) => s.scope === 'global').length;
  const liAllScope = el('li');
  if (!state.scope) liAllScope.classList.add('active');
  liAllScope.appendChild(el('span', null, '全部范围'));
  liAllScope.appendChild(el('span', 'cnt', scopePool.length));
  liAllScope.onclick = () => { clearSearch(); state.scope = null; render(); };
  scopeList.appendChild(liAllScope);
  for (const o of [
    { id: 'global', label: '全局技能', n: globalCount },
    { id: 'project', label: '项目级技能', n: scopePool.length - globalCount }
  ]) {
    const li = el('li');
    if (state.scope === o.id) li.classList.add('active');
    li.appendChild(el('span', null, o.label));
    li.appendChild(el('span', 'cnt', o.n));
    li.onclick = () => {
      clearSearch();
      state.scope = state.scope === o.id ? null : o.id;
      render();
    };
    scopeList.appendChild(li);
  }
  $('#scopeClear').hidden = !state.scope;

  // provenance - the first question about a skill you do not recognise
  const originList = $('#originList');
  originList.innerHTML = '';
  const originPool = all.filter((s) => !s.meta.archived && !s.flags.disabled);
  const liAllOrigin = el('li');
  if (!state.origin) liAllOrigin.classList.add('active');
  liAllOrigin.appendChild(el('span', null, '全部来源'));
  liAllOrigin.onclick = () => { clearSearch(); state.origin = null; render(); };
  originList.appendChild(liAllOrigin);
  for (const o of [{ id: 'mine', label: '我的' }, { id: 'upstream', label: '上游 / 开源' }]) {
    const li = el('li');
    if (state.origin === o.id) li.classList.add('active');
    li.appendChild(el('span', null, o.label));
    li.appendChild(el('span', 'cnt', originPool.filter((s) => s.origin === o.id).length));
    li.onclick = () => {
      clearSearch();
      state.origin = state.origin === o.id ? null : o.id;
      render();
    };
    originList.appendChild(li);
  }
  $('#originClear').hidden = !state.origin;

  // packs - "everything that came from this one place". The facets above slice
  // by a property of one skill; this one slices by provenance, which is the only
  // grouping you can act on as a set: 27 skills from one repository are one
  // decision, not 27.
  const packList = $('#packList');
  packList.innerHTML = '';
  const packCounts = new Map();
  for (const s of all) {
    if (!s.packId || s.meta.archived || s.flags.disabled) continue;
    packCounts.set(s.packId, (packCounts.get(s.packId) || 0) + 1);
  }
  const liAllPack = el('li');
  if (!state.pack) liAllPack.classList.add('active');
  liAllPack.appendChild(el('span', null, '全部安装包'));
  liAllPack.appendChild(el('span', 'cnt', [...packCounts.values()].reduce((a, b) => a + b, 0)));
  liAllPack.onclick = () => { clearSearch(); state.pack = null; render(); };
  packList.appendChild(liAllPack);
  // A pack of one is just a skill: acting on it is the row's own menu, and the
  // list would otherwise be dominated by one-skill repositories.
  const packRows = [...packCounts.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]);
  if (!packRows.length) {
    const li = el('li');
    li.appendChild(el('span', null, '没有成组的安装来源'));
    li.style.color = 'var(--faint)';
    packList.appendChild(li);
  }
  for (const [id, n] of packRows.slice(0, 30)) {
    const sample = all.find((s) => s.packId === id) || {};
    const li = el('li');
    if (state.pack === id) li.classList.add('active');
    li.appendChild(el('span', null, sample.packLabel || id));
    li.appendChild(el('span', 'cnt', n));
    li.title = PACK_WHY[sample.packWhy] || '';
    li.onclick = () => { clearSearch(); state.pack = state.pack === id ? null : id; render(); };
    packList.appendChild(li);
  }
  $('#packClear').hidden = !state.pack;

  renderBulkBar();

  // devices
  const devList = $('#devList');
  devList.innerHTML = '';
  const devs = {};
  all.forEach((s) => { if (!s.meta.archived && !s.flags.disabled) devs[s.device] = (devs[s.device] || 0) + 1; });
  const liAllDev = el('li');
  if (!state.device) liAllDev.classList.add('active');
  liAllDev.appendChild(el('span', null, '全部位置'));
  liAllDev.onclick = () => { clearSearch(); state.device = null; render(); };
  devList.appendChild(liAllDev);
  Object.entries(devs).sort((a, b) => b[1] - a[1]).forEach(([d, n]) => {
    const li = el('li');
    if (state.device === d) li.classList.add('active');
    li.appendChild(el('span', null, d || '未知'));
    li.appendChild(el('span', 'cnt', n));
    li.onclick = () => { clearSearch(); state.device = state.device === d ? null : d; render(); };
    devList.appendChild(li);
  });

  // projects
  const projList = $('#projList');
  projList.innerHTML = '';
  const projs = {};
  all.forEach((s) => { if (!s.meta.archived && !s.flags.disabled) projs[s.project] = (projs[s.project] || 0) + 1; });
  const pli = el('li');
  if (!state.project) pli.classList.add('active');
  pli.appendChild(el('span', null, '全部项目'));
  pli.onclick = () => { clearSearch(); state.project = null; render(); };
  projList.appendChild(pli);
  Object.entries(projs).sort((a, b) => b[1] - a[1]).slice(0, 40).forEach(([p, n]) => {
    const li = el('li');
    if (state.project === p) li.classList.add('active');
    li.appendChild(el('span', null, projName(p)));
    li.appendChild(el('span', 'cnt', n));
    li.title = p;
    li.onclick = () => { clearSearch(); state.project = state.project === p ? null : p; render(); };
    projList.appendChild(li);
  });

  // tags - the fastest way to answer "what did I file this under"
  const tagList = $('#tagList');
  tagList.innerHTML = '';
  const tags = state.data.tags || [];
  const liAllTag = el('li');
  if (!state.tag) liAllTag.classList.add('active');
  liAllTag.appendChild(el('span', null, '全部标签'));
  liAllTag.onclick = () => { clearSearch(); state.tag = null; render(); };
  tagList.appendChild(liAllTag);
  if (!tags.length) {
    const li = el('li');
    li.appendChild(el('span', null, '还没有标签'));
    li.style.color = 'var(--faint)';
    tagList.appendChild(li);
  }
  for (const { tag, n } of tags.slice(0, 40)) {
    const li = el('li');
    const on = state.tag && state.tag.toLowerCase() === tag.toLowerCase();
    if (on) li.classList.add('active');
    li.appendChild(el('span', null, tag));
    li.appendChild(el('span', 'cnt', n));
    li.title = n + ' 个技能打了这个标签';
    li.onclick = () => { clearSearch(); state.tag = on ? null : tag; render(); };
    tagList.appendChild(li);
  }
  $('#tagClear').hidden = !state.tag;

  // meta line
  const sm = state.data;
  $('#scanMeta').innerHTML = sm.scannedAt
    ? `上次扫描 ${relTime(new Date(sm.scannedAt).getTime())}${sm.durationMs ? ' · ' + (sm.durationMs / 1000).toFixed(1) + 's' : ''}<br>${sm.stats.projects} 个项目 · ${sm.stats.devices} 个位置`
    : '尚未扫描';

  // rows
  $('#sort').value = state.sort;
  const list = filterSkills();
  const v = VIEWS.find((x) => x.id === state.view) || VIEWS[1];
  $('#viewTitle').textContent = state.q ? '搜索结果' : v.label;
  $('#viewCount').textContent = state.q
    ? `${list.length} 个 · 全部技能`
    : (v.includeOff ? `${list.length} 个 · 含已停用` : list.length + ' 个');
  const tbody = $('#rows');
  tbody.innerHTML = '';
  const frag = document.createDocumentFragment();

  for (const s of list) {
    const tr = document.createElement('tr');
    if (s.flags.disabled) tr.classList.add('row-off');

    const tdDot = el('td', 'c-dot');
    tdDot.appendChild(el('span', 'dot ' + s.status));
    tr.appendChild(tdDot);

    const tdName = el('td', 'c-name');
    const nm = el('div', 'skill-name', s.name);
    if (s.flags.disabled) nm.appendChild(el('span', 'chip off', '已停用'));
    if (s.meta.archived) nm.appendChild(el('span', 'chip', '已归档'));
    if (s.origin === 'upstream') nm.appendChild(el('span', 'chip vendor', '上游'));
    tdName.appendChild(nm);
    tdName.appendChild(el('div', 'skill-desc', s.description || '（无描述）'));
    tr.appendChild(tdName);

    const tdLoc = el('td', 'c-loc');
    const ll = el('div', 'loc-line');
    ll.appendChild(el('span', 'chip ' + (s.os === 'wsl' ? 'wsl' : 'win'), osLabel(s.os)));
    const pj = el('span', 'proj' + (s.scope === 'global' ? ' scope-global' : ''), projLabel(s));
    pj.title = s.scope === 'global'
      ? '全局技能：放在用户级目录，所有项目都能用'
      : '项目级技能：只在 ' + s.project + ' 里可见';
    ll.appendChild(pj);
    tdLoc.appendChild(ll);
    // Which folder inside that root. Without it, "全局" says nothing about
    // whether it is .claude, .agents or .codex that ships the skill.
    const folder = s.folderLabel || (s.scope === 'global' ? '' : '仓库根');
    if (folder) {
      const sub = el('div', 'loc-sub', folder);
      sub.title = s.dir;
      tdLoc.appendChild(sub);
    }
    tr.appendChild(tdLoc);

    // The ledger, moved out of the drawer and into the list: the question this
    // tool exists to answer is "when did I last confirm this still holds".
    const tdConfirm = el('td', 'c-confirm');
    if (s.meta.reviewedAt) {
      const b = el('b', null, s.sinceReview === 0 ? '今天' : s.sinceReview + ' 天前');
      if (s.flags.dueReview) b.className = 'confirm-due';
      b.title = new Date(s.meta.reviewedAt).toLocaleString('zh-CN');
      tdConfirm.appendChild(b);
    } else {
      tdConfirm.appendChild(el('span', 'confirm-never', '从没'));
    }
    tr.appendChild(tdConfirm);

    const tdTime = el('td', 'c-time');
    const tc = el('div', 'time-cell');
    const when = el('b', null, relTime(s.mtime));
    when.title = new Date(s.mtime).toLocaleString('zh-CN');
    tc.appendChild(when);
    tdTime.appendChild(tc);
    tr.appendChild(tdTime);

    const tdB = el('td', 'c-badge');
    if (s.flags.drift) tdB.appendChild(el('span', 'chip drift', '提交 +' + s.driftCommits));
    if (s.flags.dup) tdB.appendChild(el('span', 'chip dup', '同名 ×' + s.dupCount));
    if (s.flags.dueReview) tdB.appendChild(el('span', 'chip due', '该复查'));
    if (s.worktree) {
      const c = el('span', 'chip wt', 'wt ' + (s.worktreeName || '副本'));
      c.title = wtDetail(s);
      tdB.appendChild(c);
    }
    (s.meta.tags || []).slice(0, 2).forEach((t) => tdB.appendChild(el('span', 'chip', t)));
    tr.appendChild(tdB);

    const tdStar = el('td', 'c-star');
    const star = el('button', 'star' + (s.meta.star ? ' on' : ''), s.meta.star ? '★' : '☆');
    star.onclick = async (ev) => {
      ev.stopPropagation();
      await api('/api/meta', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: s.id, patch: { star: !s.meta.star } }) });
      s.meta.star = !s.meta.star;
      star.textContent = s.meta.star ? '★' : '☆';
      star.classList.toggle('on', s.meta.star);
    };
    tdStar.appendChild(star);
    tr.appendChild(tdStar);

    tr.onclick = () => openDrawer(s);
    frag.appendChild(tr);
  }
  tbody.appendChild(frag);

  // Empty states differ by cause: an empty machine needs setup help, an empty
  // filter needs an escape hatch. Showing "no skills" for all three is what
  // makes a fresh install look broken.
  const empty = $('#empty');
  empty.hidden = list.length > 0;
  if (!list.length) {
    empty.innerHTML = '';
    const hasAny = state.data.skills.filter((s) => !s.meta.archived).length > 0;
    if (!hasAny) {
      empty.appendChild(el('h3', null, '还没有扫描到任何技能'));
      empty.appendChild(el('p', null, '检查「设置」里的扫描位置是否正确，或在终端运行 skilltidy init 让它自己找。'));
      const b = el('button', 'btn primary sm', '打开设置');
      b.onclick = openSettings;
      empty.appendChild(b);
    } else if (state.q) {
      empty.appendChild(el('h3', null, '没有匹配「' + state.q + '」的技能'));
      empty.appendChild(el('p', null, '搜索范围是全部技能（含已停用、已归档），匹配名称、描述、项目、标签和路径。'));
      const b = el('button', 'btn sm', '清除搜索');
      b.onclick = () => { state.q = ''; $('#q').value = ''; render(); };
      empty.appendChild(b);
    } else if (state.tag) {
      empty.appendChild(el('h3', null, '没有技能带「' + state.tag + '」这个标签'));
      empty.appendChild(el('p', null, '标签在技能详情的「笔记」里添加，也可以批量：skilltidy tag <名字> --add ' + state.tag));
      const b = el('button', 'btn sm', '清除标签');
      b.onclick = () => { state.tag = null; render(); };
      empty.appendChild(b);
    } else if (state.scope) {
      empty.appendChild(el('h3', null, state.scope === 'global' ? '没有全局技能' : '没有项目级技能'));
      empty.appendChild(el('p', null, state.scope === 'global'
        ? '当前筛选下没有放在用户级目录里的技能。'
        : '当前筛选下没有放在仓库里的技能。'));
      const b = el('button', 'btn sm', '清除范围筛选');
      b.onclick = () => { state.scope = null; render(); };
      empty.appendChild(b);
    } else if (state.project || state.device) {
      empty.appendChild(el('h3', null, '这个筛选下没有符合条件的技能'));
      empty.appendChild(el('p', null, '当前限定在' + [state.device, projName(state.project)].filter(Boolean).join(' · ')));
      const b = el('button', 'btn sm', '清除筛选');
      b.onclick = () => { state.project = null; state.device = null; render(); };
      empty.appendChild(b);
    } else if (state.view === 'recent') {
      empty.appendChild(el('h3', null, '最近没有技能被改动'));
      empty.appendChild(el('p', null, `过去 ${state.data.settings.recentDays} 天内没有 SKILL.md 被修改。这个窗口可以在设置里调整。`));
      const b = el('button', 'btn sm', '看全部技能');
      b.onclick = showAll;
      empty.appendChild(b);
    } else {
      empty.appendChild(el('h3', null, '这个视图下暂时没有技能'));
      empty.appendChild(el('p', null, state.view === 'decisions'
        ? '没有发现证据说哪个技能不对：没有项目领先、没有重复副本。剩下的只是你还没确认过，去「待确认」里过一遍。'
        : '换个视图看看，或者确认这个分类是否为空。'));
      const b = el('button', 'btn sm', '看全部技能');
      b.onclick = showAll;
      empty.appendChild(b);
    }
  }

  syncSortHeaders();
  syncUrl();
}

/* ---------------- drawer ---------------- */

async function openDrawer(s) {
  state.current = s;
  state.editing = false;
  state.fileSel = (s.file || 'SKILL.md').split(/[\\/]/).pop();
  history.replaceState(null, '', location.pathname + location.search + '#' + s.id);
  $('#drawer').hidden = false;
  $('#backdrop').hidden = false;
  $('#dName').textContent = s.name;
  $('#dPath').textContent = s.file;
  $('#dContent').textContent = '加载中…';
  $('#dEditor').hidden = true;
  $('#dContent').hidden = false;
  switchTab('preview');
  renderDrawerMeta(s);
  renderMetaFields(s);
  try {
    const d = await api('/api/skill?id=' + encodeURIComponent(s.id) + '&meta=1');
    state.files = d.files || [];
    $('#dContent').innerHTML = md(d.content);
    renderFiles();
  } catch (e) {
    $('#dContent').textContent = '读取失败：' + e.message;
  }
}

function renderDrawerMeta(s) {
  const box = $('#dMeta');
  box.innerHTML = '';
  box.appendChild(el('span', 'chip ' + (s.os === 'wsl' ? 'wsl' : 'win'), osLabel(s.os)));
  box.appendChild(el('span', 'chip', s.device || '未知设备'));
  box.appendChild(el('span', 'chip', s.scope === 'global' ? '全局技能' : '项目技能'));
  box.appendChild(el('span', 'chip', projLabel(s)));
  if (s.worktree) {
    const c = el('span', 'chip wt', 'worktree · ' + (s.worktreeName || '副本'));
    c.title = wtDetail(s);
    box.appendChild(c);
  }
  const oc = el('span', 'chip' + (s.origin === 'upstream' ? ' vendor' : ''),
    (s.origin === 'upstream' ? '上游' : '我的') + (originBrief(s) ? ' · ' + originBrief(s) : ''));
  oc.title = originDetail(s) + (s.originConfidence === 'low' ? '\n依据不足，可在「笔记」里改判' : '');
  box.appendChild(oc);
  box.appendChild(el('span', 'chip', '更新于 ' + relTime(s.mtime)));
  box.appendChild(el('span', 'chip', '上次确认 ' + (s.meta.reviewedAt ? relTime(new Date(s.meta.reviewedAt).getTime()) : '从没')));
  if (s.flags.disabled) box.appendChild(el('span', 'chip off', '已停用 · agent 不会加载'));
  if (s.flags.dup) box.appendChild(el('span', 'chip dup', '同名 ×' + s.dupCount + (s.sameContentCount > 1 ? ' · 同内容 ×' + s.sameContentCount : '')));
  if (s.flags.drift) {
    const c = el('span', 'chip drift', '技能上次改动后，仓库又提交了 ' + s.driftCommits + ' 次');
    c.title = s.skillCommit ? '技能最后改动于 ' + s.skillCommit : '';
    box.appendChild(c);
  }
  for (const t of (s.meta.tags || [])) box.appendChild(el('span', 'chip tag', t));
  $('#dStar').textContent = s.meta.star ? '取消收藏' : '收藏';
  $('#dArchive').textContent = s.meta.archived ? '取消归档' : '归档';
  const tgl = $('#dToggle');
  tgl.textContent = s.flags.disabled ? '启用' : '停用';
  tgl.title = s.flags.disabled
    ? '改名回 SKILL.md，agent 会重新加载它'
    : '改名 SKILL.md → SKILL.md.disabled，agent 不再加载它（不会删除任何内容）';
  tgl.classList.toggle('danger', !s.flags.disabled);
}

function renderMetaFields(s) {
  $('#dOrigin').value = s.meta.origin || '';
  $('#dTags').value = (s.meta.mineTags || []).join(', ');
  $('#dNote').value = s.meta.note || '';
  renderTagSuggest(s.meta.mineTags || []);
}

/** Single click to reuse a tag you already use elsewhere, instead of retyping. */
function renderTagSuggest(tags) {
  const box = $('#dTagSuggest');
  box.innerHTML = '';
  const have = tags.map((t) => t.toLowerCase());
  const pool = (state.data.tags || [])
    .filter((t) => !have.includes(t.tag.toLowerCase()))
    .slice(0, 16);
  if (!pool.length) return;
  box.appendChild(el('span', 'suggest-label', '已有标签'));
  for (const { tag, n } of pool) {
    const b = el('button', 'chip tag-btn', tag);
    b.title = n + ' 个技能用过这个标签';
    b.onclick = () => {
      const cur = $('#dTags').value.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
      if (!cur.some((x) => x.toLowerCase() === tag.toLowerCase())) cur.push(tag);
      $('#dTags').value = cur.join(', ');
      renderTagSuggest(cur);
    };
    box.appendChild(b);
  }
}

function switchTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  $('#tab-preview').hidden = name !== 'preview';
  $('#tab-files').hidden = name !== 'files';
  $('#tab-notes').hidden = name !== 'notes';
}

function renderFiles() {
  const ul = $('#dFiles');
  ul.innerHTML = '';
  for (const f of state.files) {
    const li = el('li', f.rel === state.fileSel ? 'sel' : '');
    li.appendChild(el('span', null, f.rel));
    li.appendChild(el('span', 'sz', f.size > 1024 ? (f.size / 1024).toFixed(1) + ' KB' : f.size + ' B'));
    li.onclick = async () => {
      state.fileSel = f.rel;
      renderFiles();
      const d = await api('/api/skill?id=' + encodeURIComponent(state.current.id) + '&file=' + encodeURIComponent(f.rel));
      if (state.editing) $('#dText').value = d.content;
      else $('#dContent').innerHTML = md(d.content);
    };
    ul.appendChild(li);
  }
  if (!state.files.length) ul.appendChild(el('li', null, '（空）'));
}

function closeDrawer() {
  $('#drawer').hidden = true;
  $('#backdrop').hidden = true;
  state.current = null;
  history.replaceState(null, '', location.pathname + location.search);
}

/* ---------------- actions ---------------- */

async function patchMeta(patch) {
  if (!state.current) return;
  const id = state.current.id;
  await api('/api/meta', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, patch }) });
  // Re-read the decorated state instead of patching it by hand: flags, status,
  // the merged tag list and the tag histogram all depend on the rules layer.
  state.data = await api('/api/state');
  const fresh = state.data.skills.find((x) => x.id === id);
  if (fresh) state.current = fresh;
  render();
  if (fresh) { renderDrawerMeta(fresh); renderMetaFields(fresh); }
}

function bind() {
  $('#q').oninput = (e) => { state.q = e.target.value.trim(); render(); };
  // The dropdown picks a key; the headers pick a key *and* a direction.
  $('#sort').onchange = (e) => { state.sort = e.target.value; state.dir = null; render(); };
  document.querySelectorAll('th.sortable').forEach((th) => {
    th.onclick = () => applySort(th.dataset.sort);
    th.onkeydown = (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); applySort(th.dataset.sort); }
    };
  });
  $('#btnScan').onclick = scan;
  $('#btnAll').onclick = showAll;
  $('#devClear').onclick = () => { clearSearch(); state.device = null; render(); };
  $('#tagClear').onclick = () => { clearSearch(); state.tag = null; render(); };
  $('#scopeClear').onclick = () => { clearSearch(); state.scope = null; render(); };
  $('#originClear').onclick = () => { clearSearch(); state.origin = null; render(); };
  $('#packClear').onclick = () => { clearSearch(); state.pack = null; render(); };
  bindBulk();
  $('#backdrop').onclick = closeDrawer;
  $('#dClose').onclick = closeDrawer;
  $('#btnNav').onclick = () => toggleNav();
  $('#sidebarBackdrop').onclick = () => toggleNav(false);
  // Picking a view / device / tag / project closes the off-canvas panel, the
  // same way a native drawer behaves.
  $('#sidebar').addEventListener('click', (e) => {
    if (e.target.closest('li') && window.matchMedia('(max-width:1180px)').matches) toggleNav(false);
  });

  document.querySelectorAll('.tab').forEach((t) => t.onclick = () => switchTab(t.dataset.tab));

  $('#dStar').onclick = async () => { await patchMeta({ star: !state.current.meta.star }); };
  $('#dReview').onclick = async () => {
    await patchMeta({ reviewedAt: new Date().toISOString() });
    $('#dSaveHint').textContent = '';
    $('#dReview').textContent = '已记入账本 ✓';
    setTimeout(() => { $('#dReview').textContent = '确认仍然成立'; }, 1400);
  };
  $('#dArchive').onclick = async () => {
    const want = !state.current.meta.archived;
    await patchMeta({ archived: want });
    if (want) closeDrawer();
  };
  // The one button in here that changes the disk. A disabled skill is the same
  // file renamed, so it can always be turned back on from this same place.
  $('#dToggle').onclick = async () => {
    const s = state.current;
    if (!s) return;
    const enable = !!s.flags.disabled;
    if (!enable) {
      const ok = await askConfirm(
        '停用「' + s.name + '」',
        '做法是把 SKILL.md 改名为 SKILL.md.disabled，内容一个字节都不会动。'
        + 'agent 会立刻不再加载它，随时可以在这里点「启用」恢复。'
        + '如果这个目录在 git 仓库里，改名会显示为一次文件变更。',
        '停用'
      );
      if (!ok) return;
    }
    const btn = $('#dToggle');
    btn.disabled = true;
    try {
      const r = await api('/api/toggle', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: s.id, enabled: enable })
      });
      state.data = r.state;
      const fresh = state.data.skills.find((x) => x.id === s.id);
      state.current = fresh || s;
      if (fresh) state.fileSel = (fresh.file || 'SKILL.md').split(/[\\/]/).pop();
      render();
      if (fresh) { renderDrawerMeta(fresh); renderMetaFields(fresh); }
      $('#dSaveHint').textContent = enable ? '已启用' : '已停用';
      setTimeout(() => { $('#dSaveHint').textContent = ''; }, 1800);
    } catch (e) {
      toast('操作失败：' + e.message, 'err');
    } finally {
      btn.disabled = false;
    }
  };
  $('#dOpen').onclick = async () => {
    await api('/api/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: state.current.id }) });
  };
  $('#dEdit').onclick = async () => {
    if (state.editing) return;
    const d = await api('/api/skill?id=' + encodeURIComponent(state.current.id) + '&file=' + encodeURIComponent(state.fileSel));
    $('#dText').value = d.content;
    state.editing = true;
    $('#dContent').hidden = true;
    $('#dEditor').hidden = false;
  };
  $('#dCancel').onclick = () => {
    state.editing = false;
    $('#dEditor').hidden = true;
    $('#dContent').hidden = false;
  };
  $('#dSave').onclick = async () => {
    $('#dSaveHint').textContent = '保存中…';
    try {
      await api('/api/skill', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: state.current.id, file: state.fileSel, content: $('#dText').value })
      });
      $('#dSaveHint').textContent = '已保存';
      state.editing = false;
      $('#dEditor').hidden = true;
      $('#dContent').hidden = false;
      $('#dContent').innerHTML = md($('#dText').value);
      const d = await api('/api/skill?id=' + encodeURIComponent(state.current.id) + '&meta=1');
      const fresh = state.data.skills.find((x) => x.id === state.current.id);
      if (fresh) { fresh.mtime = d.skill.mtime; fresh.name = d.skill.name; fresh.description = d.skill.description; fresh.ageDays = d.skill.ageDays; fresh.status = d.skill.status; fresh.flags = d.skill.flags; }
      state.current = d.skill;
      render();
      renderDrawerMeta(state.current);
      setTimeout(() => { $('#dSaveHint').textContent = ''; }, 2000);
    } catch (e) {
      $('#dSaveHint').textContent = '保存失败：' + e.message;
    }
  };
  $('#dSaveMeta').onclick = async () => {
    const tags = $('#dTags').value.split(/[,，]/).map((t) => t.trim()).filter(Boolean);
    await patchMeta({ tags, note: $('#dNote').value, origin: $('#dOrigin').value || null });
    $('#dSaveMeta').textContent = '已保存 ✓';
    setTimeout(() => { $('#dSaveMeta').textContent = '保存标签、备注与来源'; }, 1400);
  };

  // settings
  $('#btnSettings').onclick = openSettings;
  $('#btnCloseSettings').onclick = () => { $('#settingsModal').hidden = true; };
  $('#settingsModal').onclick = (e) => { if (e.target.id === 'settingsModal') $('#settingsModal').hidden = true; };
  $('#btnSaveSettings').onclick = async () => {
    const roots = state.editRoots.map((r) => ({ ...r, enabled: r.enabled !== false }));
    if (!roots.some((r) => r.enabled !== false)) {
      toast('至少要保留一个启用的扫描位置。', 'err');
      return;
    }
    const btn = $('#btnSaveSettings');
    btn.disabled = true;
    btn.textContent = '保存并扫描…';
    try {
      await api('/api/roots', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roots,
          settings: {
            staleDays: $('#staleDays').value,
            reviewDays: $('#reviewDays').value,
            recentDays: $('#recentDays').value
          }
        })
      });
      $('#settingsModal').hidden = true;
      await scan();
    } catch (e) {
      toast('保存失败：' + e.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = '保存';
    }
  };
  $('#btnAddRoot').onclick = addRootFromInput;
  $('#newRootPath').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addRootFromInput(); }
  });
  $('#btnExport').onclick = () => { window.open('/api/export', '_blank'); };
  $('#btnImport').onclick = () => $('#fileImport').click();
  $('#fileImport').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const text = await f.text();
    try {
      const payload = JSON.parse(text);
      const r = await api('/api/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      toast('已合并 ' + r.merged + ' 条笔记');
      await load();
    } catch (err) { toast('导入失败：' + err.message, 'err'); }
  };

  // keyboard
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'TEXTAREA') {
      e.preventDefault(); $('#q').focus();
    }
    if (e.key === 'Escape') {
      if (!$('#confirmModal').hidden) $('#confirmNo').click();
      else if (!$('#settingsModal').hidden) $('#settingsModal').hidden = true;
      else if (!$('#drawer').hidden) closeDrawer();
      else if ($('#sidebar').classList.contains('open')) toggleNav(false);
      else if (state.q) { clearSearch(); render(); }
    }
  });

  // auto refresh
  const saved = localStorage.getItem('skilltidy.auto') === '1';
  $('#autoRefresh').checked = saved;
  let timer = null;
  const setupAuto = () => {
    if (timer) clearInterval(timer);
    timer = null;
    if ($('#autoRefresh').checked) timer = setInterval(() => scan().catch(() => { }), 5 * 60 * 1000);
  };
  $('#autoRefresh').onchange = (e) => {
    localStorage.setItem('skilltidy.auto', e.target.checked ? '1' : '0');
    setupAuto();
  };
  setupAuto();
}

function openSettings() {
  // Work on a copy: closing the dialog without saving must not change anything.
  state.editRoots = state.data.roots.map((r) => ({ ...r }));
  renderRoots();
  $('#newRootPath').value = '';
  $('#staleDays').value = state.data.settings.staleDays;
  $('#reviewDays').value = state.data.settings.reviewDays;
  $('#recentDays').value = state.data.settings.recentDays;
  $('#settingsModal').hidden = false;
}

function renderRoots() {
  const box = $('#rootsList');
  box.innerHTML = '';
  if (!state.editRoots.length) {
    box.appendChild(el('div', 'ri-path', '还没有扫描位置。粘贴一个文件夹路径添加，或者运行 skilltidy init。'));
  }
  for (const r of state.editRoots) {
    const item = el('div', 'root-item');
    item.dataset.id = r.id || '';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = r.enabled !== false;
    cb.title = '取消勾选会保留配置但不扫描';
    cb.onchange = () => { r.enabled = cb.checked; };
    item.appendChild(cb);
    const main = el('div', 'ri-main');
    main.appendChild(el('div', 'ri-label', (r.label || r.path) + (r.kind === 'vendor' ? '（第三方）' : '') + ' · ' + (r.scope === 'global' ? '全局' : '项目')));
    main.appendChild(el('div', 'ri-path', r.path));
    item.appendChild(main);
    const del = el('button', 'btn ghost sm ri-del', '移除');
    del.title = '只从扫描列表移除，不会删除磁盘上的任何文件';
    del.onclick = () => {
      state.editRoots = state.editRoots.filter((x) => x !== r);
      renderRoots();
    };
    item.appendChild(del);
    box.appendChild(item);
  }
}

/** Add a folder by hand: the path someone knows about but `init` did not guess. */
function addRootFromInput() {
  const input = $('#newRootPath');
  const raw = input.value.trim().replace(/^"+|"+$/g, '');
  if (!raw) return;
  if (state.editRoots.some((r) => String(r.path).toLowerCase() === raw.toLowerCase())) {
    toast('这个路径已经在列表里了。', 'err');
    return;
  }
  const label = raw.split(/[\\/]/).filter(Boolean).pop() || raw;
  state.editRoots.push({
    label,
    path: raw,
    device: '',
    scope: 'project',
    kind: 'mine',
    enabled: true
  });
  input.value = '';
  renderRoots();
}

bind();
load().catch((e) => {
  document.body.innerHTML = '<div style="padding:40px;font-family:system-ui">加载失败：' + esc(e.message) + '</div>';
});
