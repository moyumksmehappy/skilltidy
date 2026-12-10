'use strict';

/**
 * WSL adapter.
 *
 * Why not just walk the \\wsl.localhost UNC path from Windows? Because it is
 * roughly 90x slower: a recursive 9p readdir over a mid-size repo took 89s
 * against 1s for a native `find`. So everything happens inside the distro.
 *
 * Why base64 the script? `wsl.exe` mangles the command line it forwards:
 * `$variables` get expanded by an outer layer and single quotes get stripped,
 * which silently turns `read -r -d '' f` into nonsense. Passing the script as a
 * base64 blob sidesteps every quoting rule on both sides.
 */

const { execFile } = require('child_process');
const { HEAD_BYTES, parseWslUnc, toUnc } = require('../util');

const IS_WIN = process.platform === 'win32';

function decodeWsl(buf) {
  // `wsl.exe -l -q` emits UTF-16LE; command output inside the distro is UTF-8.
  // UTF-16LE shows up either as a BOM (`FF FE`) or, for ASCII names, as every
  // second byte being zero - the BOM case matters because a BOM pushed the
  // check off by one and the distro list came back as mojibake.
  const bom = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe;
  if (bom || (buf.length >= 2 && buf[1] === 0)) {
    return buf.toString('utf16le').replace(/^\uFEFF/, '');
  }
  return buf.toString('utf8');
}

function runWsl(args, { timeout = 120000 } = {}) {
  return new Promise((resolve) => {
    // `spawn` can fail *synchronously* - EPERM when a security policy blocks the
    // binary, EACCES/ENOENT when it is missing or not executable. In that case
    // the callback never fires, so without this try/catch the rejection escapes
    // into every caller up to `init`, which then dies before writing a config.
    // A machine without a usable WSL is a normal machine; report it, do not throw.
    try {
      execFile('wsl.exe', args, { maxBuffer: 96 * 1024 * 1024, timeout, windowsHide: true, encoding: 'buffer' },
        (err, stdout, stderr) => resolve({
          ok: !err,
          out: decodeWsl(stdout || Buffer.alloc(0)),
          err: err ? String((stderr && stderr.toString()) || err.message) : null
        }));
    } catch (e) {
      resolve({ ok: false, out: '', err: String((e && e.message) || e), spawnFailed: true });
    }
  });
}

function runScript(distro, script, opts) {
  const b64 = Buffer.from(script, 'utf8').toString('base64');
  return runWsl(['-d', distro, '--', 'bash', '-c', `echo ${b64} | base64 -d | bash`], opts);
}

/**
 * The two things every function here needs: whether WSL can exist at all, and
 * how to ask. Both are test seams (`isWin`, `run`) so the adapter's real job -
 * build a script, read the answer - can be exercised on a machine without WSL.
 * Production callers pass neither.
 */
function deps(opts) {
  return {
    win: opts && typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN,
    run: (opts && opts.run) || runScript
  };
}

/**
 * Can wsl.exe be used at all? Returns the distro list plus, when it cannot, the
 * reason - so `init` can say "WSL unavailable: <why>" instead of silently
 * reporting an empty machine. Silent emptiness is the worst outcome here: the
 * user concludes their distro has no skills, when the truth is we never looked.
 */
async function available(opts = {}) {
  const { timeout = 15000 } = opts;
  if (!deps(opts).win) return { ok: false, distros: [], reason: 'not running on Windows' };
  const r = await (opts.runWsl || runWsl)(['-l', '-q'], { timeout });
  if (!r.ok && !r.out) return { ok: false, distros: [], reason: r.err || 'wsl.exe produced no output' };
  const distros = parseDistros(r.out);
  return { ok: true, distros, reason: null };
}

/** `wsl.exe -l -q` output -> distro names. Pure, for tests. */
function parseDistros(text) {
  return String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

/** `find -printf` + awk output -> the adapter's list shape. Pure, for tests. */
function parseListOutput(metaOut, headOut, distro) {
  const headMap = new Map();
  for (const line of String(headOut || '').split('\n')) {
    const i = line.indexOf('\t');
    if (i < 0) continue;
    headMap.set(line.slice(0, i), line.slice(i + 1).split('\x01').join('\n'));
  }

  const out = [];
  for (const line of String(metaOut || '').split('\n')) {
    if (!line) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const mtime = Math.round(parseFloat(parts[0]) * 1000);
    const size = parseInt(parts[1], 10);
    const filePosix = parts[2];
    const dirPosix = filePosix.replace(/\/SKILL\.md(\.disabled)?$/, '');
    out.push({
      dir: toUnc(distro, dirPosix),
      file: /\.disabled$/.test(filePosix) ? 'SKILL.md.disabled' : 'SKILL.md',
      disabled: /\.disabled$/.test(filePosix),
      mtime,
      size,
      head: headMap.get(filePosix) || ''
    });
  }
  return out;
}

/** `SD\t<base64 dir>\t<sha>\t<ct>\t<after>\t<headAt>` lines -> Map. Pure. */
function parseDriftOutput(text) {
  const out = new Map();
  for (const line of String(text || '').split('\n')) {
    if (!line.startsWith('SD\t')) continue;
    const p = line.split('\t');
    if (p.length < 6) continue;
    const dir = Buffer.from(p[1], 'base64').toString('utf8');
    out.set(dir, {
      lastSha: p[2].slice(0, 7),
      lastAt: parseInt(p[3], 10) * 1000 || null,
      commitsAfter: p[4] === '' ? null : parseInt(p[4], 10),
      headAt: parseInt(p[5], 10) * 1000 || null
    });
  }
  return out;
}

/** `RM\t<base64 dir>\t<top>\t<url>` lines -> Map. Pure. */
function parseRemotesOutput(text) {
  const out = new Map();
  for (const line of String(text || '').split('\n')) {
    if (!line.startsWith('RM\t')) continue;
    const p = line.split('\t');
    if (p.length < 4) continue;
    const dir = Buffer.from(p[1], 'base64').toString('utf8');
    out.set(dir, { top: p[2], url: p[3] || '' });
  }
  return out;
}

/** `CM\t<base64 dir>\t<root>\t<top>\t<base64 branch>` lines -> Map. Pure. */
function parseCommonDirsOutput(text) {
  const out = new Map();
  for (const line of String(text || '').split('\n')) {
    if (!line.startsWith('CM\t')) continue;
    const p = line.split('\t');
    if (p.length < 3) continue;
    const dir = Buffer.from(p[1], 'base64').toString('utf8');
    const root = p[2].replace(/\/\.git$/, '').replace(/\/+$/, '');
    if (!root) continue;
    const top = (p[3] || '').replace(/\/+$/, '');
    const branch = p[4] ? Buffer.from(p[4], 'base64').toString('utf8').trim() : '';
    out.set(dir, { top, root, branch: branch && branch !== 'HEAD' ? branch : '' });
  }
  return out;
}


async function listDistros(opts = {}) {
  const a = await available(opts);
  return a.distros;
}

const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

async function list(rootPath, opts = {}) {
  const { win, run } = deps(opts);
  if (!win) return [];
  const w = parseWslUnc(rootPath);
  if (!w) return [];
  const maxDepth = opts.maxDepth || 8;
  const nots = (opts.skipDirs || []).map((d) => `-not -path ${q('*/' + d + '/*')}`).join(' ');
  // Both the live manifest and the renamed one: a disabled skill has to stay
  // visible in the dashboard, otherwise it disappears the moment you turn it off
  // and there is no way back.
  const match = "\\( -name SKILL.md -o -name SKILL.md.disabled \\)";
  const base = `find "$R" -maxdepth ${maxDepth} ${match} ${nots} 2>/dev/null`;

  const metaScript = [`R=${q(w.posix)}`, `${base} -printf '%T@\\t%s\\t%p\\n'`].join('\n');
  const headScript = [
    `R=${q(w.posix)}`,
    `${base} -print0 | xargs -0 -r awk 'FNR==1{if(buf!="")printf "%s\\t%s\\n",file,buf; file=FILENAME; buf=""} FNR<=36{l=$0; gsub(/[\\t\\r]/," ",l); buf=buf (buf==""?"":"\\001") l} END{if(buf!="")printf "%s\\t%s\\n",file,buf}' 2>/dev/null`
  ].join('\n');

  const [meta, heads] = await Promise.all([
    run(w.distro, metaScript),
    run(w.distro, headScript)
  ]);

  return parseListOutput(meta.out, heads.out, w.distro);
}

/**
 * Rename a manifest inside the distro. Done with `mv` rather than a UNC rename
 * because the 9p mount has surprising semantics around case and metadata.
 * Returns the stat of the new file.
 */
async function rename(distro, fromPosix, toPosix, opts = {}) {
  const { win, run } = deps(opts);
  if (!win) throw new Error('wsl adapter is Windows only');
  const r = await run(
    distro,
    `mv -f ${q(fromPosix)} ${q(toPosix)} && stat -c '%Y %s' ${q(toPosix)}`,
    { timeout: 30000 }
  );
  if (!r.ok || !r.out.trim()) throw new Error(r.err || 'rename failed');
  const [sec, size] = r.out.trim().split(/\s+/);
  return { mtime: Math.round(parseFloat(sec) * 1000), size: parseInt(size, 10) };
}

/** Home directory of the distro's default user (cached per distro). */
const homeCache = new Map();
async function homeDir(distro, opts = {}) {
  const { win, run } = deps(opts);
  if (!win) return null;
  if (homeCache.has(distro)) return homeCache.get(distro);
  const r = await run(distro, 'echo $HOME', { timeout: 15000 });
  const h = r.out.trim();
  const val = h.startsWith('/') ? h : null;
  homeCache.set(distro, val);
  return val;
}

/** Cheap existence check used by `init`; `rel` is relative to $HOME. */
async function existsFromHome(distro, rel, opts = {}) {
  const { win, run } = deps(opts);
  if (!win) return false;
  const r = await run(
    distro,
    `test -d "$HOME/${rel}" && echo yes || true`,
    { timeout: 15000 }
  );
  return r.out.trim() === 'yes';
}

/** Does this $HOME-relative folder contain any skills directory within 3 levels? */
async function probeFromHome(distro, rel, opts = {}) {
  const { win, run } = deps(opts);
  if (!win) return false;
  const r = await run(
    distro,
    `find "$HOME/${rel}" -maxdepth 3 -type d -name skills 2>/dev/null | head -1`,
    { timeout: 25000 }
  );
  return r.out.trim().length > 0;
}

/**
 * Drift for many skill directories in one distro, in ONE wsl.exe call.
 *
 * Spawning wsl.exe per skill would cost ~200ms each; instead the whole loop
 * runs inside the distro and only git is spawned per directory. The directory
 * list travels as base64 so no path can break the quoting.
 *
 * Returns Map<posixDir, { lastSha, lastAt, commitsAfter, headAt, repo }>.
 */
async function drift(distro, posixDirs, opts = {}) {
  const { timeout = 180000, chunk = 80 } = opts;
  const { win, run } = deps(opts);
  const out = new Map();
  if (!win || !posixDirs.length) return out;

  for (let i = 0; i < posixDirs.length; i += chunk) {
    const slice = posixDirs.slice(i, i + chunk);
    const keys = slice.map((d) => Buffer.from(d, 'utf8').toString('base64'));
    const script = [
      'set +e',
      'for b in ' + keys.join(' ') + '; do',
      '  d=$(printf %s "$b" | base64 -d)',
      '  [ -d "$d" ] || continue',
      '  top=$(git -C "$d" rev-parse --show-toplevel 2>/dev/null) || continue',
      '  [ -n "$top" ] || continue',
      '  ln=$(git -C "$d" log -1 --format=%H_%ct -- . 2>/dev/null)',
      '  [ -n "$ln" ] || continue',
      '  sha=${ln%_*}',
      '  ct=${ln#*_}',
      '  af=$(git -C "$top" rev-list --count "$sha"..HEAD 2>/dev/null)',
      '  ha=$(git -C "$top" log -1 --format=%ct 2>/dev/null)',
      '  printf "SD\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$b" "$sha" "$ct" "$af" "$ha"',
      'done'
    ].join('\n');

    const r = await run(distro, script, { timeout });
    for (const [dir, value] of parseDriftOutput(r.out)) out.set(dir, value);
  }
  return out;
}

/**
 * Origin remote for many project directories in ONE wsl.exe call.
 * Returns Map<posixDir, { top, url }>; directories outside a repo are omitted.
 */
async function remotes(distro, posixDirs, opts = {}) {
  const { timeout = 60000 } = opts;
  const { win, run } = deps(opts);
  if (!win || !posixDirs.length) return new Map();
  const keys = posixDirs.map((d) => Buffer.from(d, 'utf8').toString('base64'));
  const script = [
    'set +e',
    'for b in ' + keys.join(' ') + '; do',
    '  d=$(printf %s "$b" | base64 -d)',
    '  [ -d "$d" ] || continue',
    '  top=$(git -C "$d" rev-parse --show-toplevel 2>/dev/null) || continue',
    '  [ -n "$top" ] || continue',
    '  u=$(git -C "$top" remote get-url origin 2>/dev/null)',
    '  printf "RM\\t%s\\t%s\\t%s\\n" "$b" "$top" "$u"',
    'done'
  ].join('\n');

  const r = await run(distro, script, { timeout });
  return parseRemotesOutput(r.out);
}

/**
 * For each directory: where this checkout starts, where the repository behind it
 * lives, and what branch it holds - in ONE wsl.exe call. Needed for worktrees:
 * their own toplevel is the branch folder, and the folder is often just a hash.
 * Returns Map<posixDir, { top, root, branch }>.
 */
async function commonDirs(distro, posixDirs, opts = {}) {
  const { timeout = 60000 } = opts;
  const { win, run } = deps(opts);
  if (!win || !posixDirs.length) return new Map();
  const keys = posixDirs.map((d) => Buffer.from(d, 'utf8').toString('base64'));
  const script = [
    'set +e',
    'for b in ' + keys.join(' ') + '; do',
    '  d=$(printf %s "$b" | base64 -d)',
    '  [ -d "$d" ] || continue',
    '  c=$(git -C "$d" rev-parse --git-common-dir 2>/dev/null) || continue',
    '  [ -n "$c" ] || continue',
    '  case "$c" in /*) a="$c";; *) a="$d/$c";; esac',
    '  r=$(realpath -m "$a" 2>/dev/null) || r="$a"',
    '  t=$(git -C "$d" rev-parse --show-toplevel 2>/dev/null)',
    // base64 the branch: it may contain a slash, and tab is the field separator.
    '  br=$(git -C "$d" rev-parse --abbrev-ref HEAD 2>/dev/null | head -1)',
    '  bb=$(printf %s "$br" | base64 | tr -d "\\n")',
    '  printf "CM\\t%s\\t%s\\t%s\\t%s\\n" "$b" "$r" "$t" "$bb"',
    'done'
  ].join('\n');

  const r = await run(distro, script, { timeout });
  return parseCommonDirsOutput(r.out);
}

module.exports = {
  id: 'wsl',
  list, available, listDistros, homeDir, existsFromHome, probeFromHome,
  drift, remotes, commonDirs, rename, runWsl, HEAD_BYTES,
  // Pure parsers, exported so the tab/base64/UTF-16 handling can be tested on
  // any platform - the WSL bodies themselves only run on Windows.
  decodeWsl, parseDistros, parseListOutput, parseDriftOutput,
  parseRemotesOutput, parseCommonDirsOutput
};
