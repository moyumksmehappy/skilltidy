'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

const configLib = require('./config');
const metaLib = require('./meta');
const engine = require('./engine');
const rules = require('./rules');
const toggle = require('./toggle');
const { openPath } = require('./adapters');
const { sha1, HEAD_BYTES } = require('./util');

const UI_DIR = path.join(__dirname, '..', 'ui');

// What a whole pack can be asked to do in one request. Kept as a list so an
// unknown action is a 400 rather than a silent no-op that looks like success.
const BULK_ACTIONS = ['disable', 'enable', 'archive', 'unarchive', 'tag', 'confirm'];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png'
};

const LOGIN_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>SkillTidy · 访问码</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
    background:#F5F5F2;color:#1C1C1A;font:400 14px/1.6 "Segoe UI",system-ui,"PingFang SC",sans-serif}
  form{background:#fff;border:1px solid #E4E3DC;border-radius:14px;padding:26px 24px;width:min(320px,88vw)}
  h1{font-size:16px;font-weight:500;margin:0 0 4px}
  p{margin:0 0 14px;color:#6F6E67;font-size:12px}
  input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #E4E3DC;border-radius:9px;
    background:#FAFAF8;font:inherit;letter-spacing:.08em}
  input:focus{outline:none;border-color:#185FA5;background:#fff}
  button{width:100%;margin-top:10px;height:38px;border:none;border-radius:9px;background:#185FA5;color:#fff;
    font:inherit;cursor:pointer}
  .err{color:#A32D2D;font-size:12px;margin-top:10px}
  .tip{color:#9A998F;font-size:11px;margin-top:14px;line-height:1.5}
</style></head>
<body><form method="get" action="/">
  <h1>SkillTidy</h1>
  <p>输入访问码继续</p>
  <input name="k" autocomplete="off" autocapitalize="off" spellcheck="false" autofocus>
  <button>进入</button>
  {{ERR}}
  <div class="tip">访问码在电脑上运行 skilltidy ui 时打印的那一行里。</div>
</form></body></html>`;

function parseCookie(header) {
  const out = {};
  String(header || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  });
  return out;
}

function sendLogin(res, bad) {
  res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(LOGIN_HTML.replace('{{ERR}}', bad ? '<p class="err">访问码不对，再试一次</p>' : ''));
}

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function sendFile(res, file) {
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(buf);
  });
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 16 * 1024 * 1024) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } });
  });
}

function safeInside(dir, rel) {
  const base = path.resolve(dir);
  const target = path.resolve(base, rel);
  return target === base || target.startsWith(base + path.sep) ? target : null;
}

async function listFiles(dir) {
  const out = [];
  const skip = new Set(['.git', 'node_modules', '__pycache__', '.DS_Store']);
  async function walk(d, rel, depth) {
    if (depth > 3) return;
    let ents;
    try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.isDirectory()) {
        if (skip.has(e.name)) continue;
        await walk(path.join(d, e.name), rel ? rel + '/' + e.name : e.name, depth + 1);
      } else {
        if (/:Zone\.Identifier$/i.test(e.name) || e.name === '.DS_Store') continue;
        try {
          const st = await fsp.stat(path.join(d, e.name));
          out.push({ rel: rel ? rel + '/' + e.name : e.name, size: st.size, mtime: st.mtimeMs });
        } catch { }
      }
    }
  }
  await walk(dir, '', 0);
  out.sort((a, b) => (a.rel === 'SKILL.md' ? -1 : b.rel === 'SKILL.md' ? 1 : a.rel.localeCompare(b.rel)));
  return out.slice(0, 120);
}

function createServer(opts = {}) {
  const token = opts.token || null;
  let cfg = configLib.load();
  let meta = metaLib.load();
  // A cache from an older build is not "a slightly stale cache": it lacks the
  // fields the page now reads. Treat it as no cache so the dashboard rescans.
  // The same goes for a cache built from a different set of scan roots: it
  // would keep showing the same skill list while answering "not found" for
  // everything in the folder the config just gained.
  const cached = configLib.readJson(configLib.cachePath());
  const cacheKey = engine.cacheKey(cfg);
  let cache = cached && cached.version === engine.CACHE_VERSION && cached.key === cacheKey
    ? cached
    : { version: engine.CACHE_VERSION, key: cacheKey, scannedAt: null, skills: [], errors: [] };
  let scanning = false;
  let scanError = null;

  function settings() {
    return { staleDays: cfg.staleDays, reviewDays: cfg.reviewDays, driftCommits: cfg.driftCommits, recentDays: cfg.recentDays };
  }

  async function doScan() {
    if (scanning) return cache;
    scanning = true;
    scanError = null;
    try {
      const result = await engine.scan(cfg);
      cache = result;
      if (result.errors && result.errors.length) {
        scanError = result.errors.map((e) => `${e.root}: ${e.message}`).join('; ');
      }
      configLib.writeJson(configLib.cachePath(), cache);
    } catch (e) {
      scanError = String((e && e.message) || e);
    } finally {
      scanning = false;
    }
    return cache;
  }

  function buildState() {
    const skills = (cache.skills || []).map((s) => rules.decorate(s, meta.skills[s.id], settings()));
    // Tag navigation spans disabled skills too: you still want to find a tag you
    // filed something under, even if that skill is currently turned off.
    const tagged = skills.filter((s) => !s.meta.archived);
    return {
      scannedAt: cache.scannedAt,
      durationMs: cache.durationMs || null,
      scanning,
      scanError,
      roots: cfg.roots.map((r) => ({
        id: r.id, label: r.label, path: r.path, device: r.device,
        scope: r.scope, kind: r.kind, enabled: !!r.enabled
      })),
      settings: { ...settings(), port: cfg.port, home: configLib.home() },
      tags: rules.tagCounts(tagged),
      stats: rules.summarize(skills),
      skills
    };
  }

  function findSkill(id) {
    return (cache.skills || []).find((s) => s.id === id) || null;
  }

  /**
   * Gate for a dashboard that is reachable from outside this machine.
   *
   * This UI can rename manifests, edit SKILL.md and rewrite the config, so a
   * URL alone must not be enough. `?k=<token>` sets a long-lived cookie and
   * redirects to the clean URL; without it you get a one-field login page.
   * Everything is checked, including loopback, because a tunnel forwards from
   * 127.0.0.1 and would otherwise look like a local request.
   */
  function authorized(req, res) {
    if (!token) return true;
    const u = new URL(req.url, 'http://127.0.0.1');
    const k = u.searchParams.get('k');
    if (k && k === token) {
      u.searchParams.delete('k');
      const loc = u.pathname + (u.search ? u.search : '');
      res.writeHead(302, {
        'Set-Cookie': 'st=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000',
        Location: loc || '/'
      });
      res.end();
      return false;
    }
    if (k) { sendLogin(res, true); return false; }
    if (parseCookie(req.headers.cookie).st === token) return true;
    sendLogin(res, false);
    return false;
  }

  async function handle(req, res) {
    if (!authorized(req, res)) return;
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.pathname;

    if (p === '/') return sendFile(res, path.join(UI_DIR, 'index.html'));
    if (p.startsWith('/static/')) {
      const file = safeInside(UI_DIR, p.slice('/static/'.length));
      return file ? sendFile(res, file) : (res.writeHead(403), res.end());
    }

    if (p === '/api/state') return sendJson(res, 200, buildState());

    if (p === '/api/scan' && req.method === 'POST') {
      if (!scanning) await doScan();
      return sendJson(res, 200, buildState());
    }

    if (p === '/api/skill') {
      const isPost = req.method === 'POST';
      const body = isPost ? await readBody(req) : null;
      const id = isPost ? body.id : u.searchParams.get('id');
      const s = findSkill(id);
      if (!s) return sendJson(res, 404, { error: 'skill not found' });

      const rel = (isPost ? body.file : u.searchParams.get('file')) || path.basename(s.file || 'SKILL.md');
      const target = safeInside(s.dir, rel);
      if (!target) return sendJson(res, 403, { error: 'forbidden' });

      if (!isPost) {
        let content;
        try { content = await fsp.readFile(target, 'utf8'); }
        catch (e) { return sendJson(res, 404, { error: 'cannot read: ' + e.message }); }
        if (u.searchParams.get('meta') === '1') {
          return sendJson(res, 200, {
            skill: rules.decorate(s, meta.skills[s.id], settings()),
            content,
            files: await listFiles(s.dir)
          });
        }
        return sendJson(res, 200, { content });
      }

      try {
        await fsp.writeFile(target, String(body.content ?? ''), 'utf8');
        const st = await fsp.stat(target);
        if (/^skill\.md(\.disabled)?$/i.test(path.basename(rel))) {
          const head = String(body.content ?? '').slice(0, HEAD_BYTES);
          s.mtime = st.mtimeMs;
          s.size = st.size;
          s.headHash = sha1(head.replace(/\r\n/g, '\n'));
          const fm = require('./frontmatter').parseFrontmatter(head);
          if (fm.name) s.name = fm.name.trim();
          if (fm.description) s.description = fm.description.trim();
          configLib.writeJson(configLib.cachePath(), cache);
        }
        return sendJson(res, 200, { ok: true, mtime: st.mtimeMs });
      } catch (e) {
        return sendJson(res, 500, { error: e.message });
      }
    }

    if (p === '/api/meta' && req.method === 'POST') {
      const body = await readBody(req);
      if (!findSkill(body.id)) return sendJson(res, 404, { error: 'skill not found' });
      const next = metaLib.patch(meta, body.id, body.patch || {});
      return sendJson(res, 200, { ok: true, meta: next });
    }

    // The only endpoint that touches your skill folder: it renames the manifest
    // so agent tools stop loading the skill. Nothing is moved or edited.
    if (p === '/api/toggle' && req.method === 'POST') {
      const body = await readBody(req);
      const s = findSkill(body.id);
      if (!s) return sendJson(res, 404, { error: 'skill not found' });
      const want = body.enabled !== false;
      try {
        const r = await toggle.setEnabled(s, want);
        s.disabled = !want;
        s.file = r.file;
        s.mtime = r.mtime;
        s.size = r.size;
        engine.recomputeDuplicates(cache.skills || []);
        configLib.writeJson(configLib.cachePath(), cache);
        return sendJson(res, 200, { ok: true, changed: r.changed, disabled: s.disabled, state: buildState() });
      } catch (e) {
        return sendJson(res, 500, { error: String((e && e.message) || e) });
      }
    }

    if (p === '/api/bulk' && req.method === 'POST') {
      const body = await readBody(req);
      const action = String(body.action || '');
      const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(String))] : [];
      if (!BULK_ACTIONS.includes(action)) {
        return sendJson(res, 400, { error: 'unknown action: ' + action });
      }
      if (!ids.length) return sendJson(res, 400, { error: 'no ids' });

      // Per-skill failures are collected rather than thrown: one read-only
      // folder inside a pack of 27 must not cost you the other 26.
      const failed = [];
      let changed = 0;
      for (const id of ids) {
        const s = findSkill(id);
        if (!s) { failed.push({ id, error: 'skill not found' }); continue; }
        try {
          if (action === 'disable' || action === 'enable') {
            const want = action === 'enable';
            const r = await toggle.setEnabled(s, want);
            s.disabled = !want;
            s.file = r.file;
            s.mtime = r.mtime;
            s.size = r.size;
            if (r.changed) changed += 1;
          } else if (action === 'archive' || action === 'unarchive') {
            metaLib.patch(meta, id, { archived: action === 'archive' });
            changed += 1;
          } else if (action === 'confirm') {
            metaLib.patch(meta, id, { touchReview: true });
            changed += 1;
          } else if (action === 'tag') {
            const add = (Array.isArray(body.tags) ? body.tags : [body.tag])
              .map((t) => String(t == null ? '' : t).trim()).filter(Boolean);
            if (!add.length) { failed.push({ id, error: 'empty tag' }); continue; }
            const cur = (meta.skills && meta.skills[id] && meta.skills[id].tags) || [];
            const merged = [...new Set([...cur, ...add])];
            metaLib.patch(meta, id, { tags: merged });
            changed += 1;
          }
        } catch (e) {
          failed.push({ id, error: String((e && e.message) || e) });
        }
      }

      if (action === 'disable' || action === 'enable') {
        engine.recomputeDuplicates(cache.skills || []);
      }
      configLib.writeJson(configLib.cachePath(), cache);
      return sendJson(res, 200, { ok: failed.length === 0, action, changed, failed, state: buildState() });
    }

    if (p === '/api/open' && req.method === 'POST') {
      const body = await readBody(req);
      const s = findSkill(body.id);
      if (!s) return sendJson(res, 404, { error: 'skill not found' });
      openPath(s.file);
      return sendJson(res, 200, { ok: true });
    }

    if (p === '/api/roots' && req.method === 'POST') {
      const body = await readBody(req);
      if (Array.isArray(body.roots)) {
        // A folder added from the dialog has no device yet. Label it with this
        // machine so the sidebar does not grow an "unknown" bucket.
        cfg.roots = body.roots.map((r) => ({
          ...r,
          device: r.device || (os.hostname() + ' (' + process.platform + ')')
        }));
      }
      if (body.settings) {
        if (Number(body.settings.staleDays)) cfg.staleDays = Number(body.settings.staleDays);
        if (Number(body.settings.reviewDays)) cfg.reviewDays = Number(body.settings.reviewDays);
        if (Number(body.settings.recentDays)) cfg.recentDays = Number(body.settings.recentDays);
      }
      cfg = configLib.save(cfg);
      return sendJson(res, 200, { ok: true, roots: cfg.roots });
    }

    if (p === '/api/export') {
      const payload = {
        app: 'skilltidy',
        version: 1,
        exportedAt: new Date().toISOString(),
        config: { staleDays: cfg.staleDays, reviewDays: cfg.reviewDays, roots: cfg.roots },
        meta,
        skills: (cache.skills || []).map((s) => ({ id: s.id, name: s.name, rel: s.rel, rootId: s.rootId, project: s.project }))
      };
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="skilltidy-export.json"'
      });
      return res.end(JSON.stringify(payload, null, 2));
    }

    if (p === '/api/import' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body || !body.meta) return sendJson(res, 400, { error: 'bad payload' });
      const n = metaLib.merge(meta, metaLib.migrate(body.meta));
      return sendJson(res, 200, { ok: true, merged: n });
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      try { sendJson(res, 500, { error: String((e && e.message) || e) }); } catch { }
    });
  });

  return {
    server,
    scan: doScan,
    state: buildState,
    get cache() { return cache; },
    get config() { return cfg; },
    list: () => engine.scan(cfg)
  };
}

module.exports = { createServer, UI_DIR };
