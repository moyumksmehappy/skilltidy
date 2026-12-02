'use strict';

/**
 * Where did this skill come from: you, or somebody else's repository?
 *
 * Pure logic, no IO. The caller supplies what it found (`kind`, path, the git
 * remote of the owning repo) and this decides. Evidence is ordered strongest
 * first, because a wrong "this is yours" is worse than an honest "no remote":
 *
 *   1. tool-shipped path (.system)        -> upstream, bundled
 *   2. vendor path pattern                -> upstream, oss
 *   3. git remote on your account         -> mine, self
 *   4. git remote on the team's git host  -> mine, team
 *   5. any other remote                   -> upstream, oss
 *   6. repo with no remote                -> mine, local-git
 *   7. not in git                         -> mine, local (low confidence)
 *
 * "Mine" deliberately includes everything an agent wrote for you: the git
 * author is you either way. Company repos count as yours too - you are the one
 * maintaining the skill.
 */

const DEFAULT_IDENTITY = {
  selfOwners: ['moyumksmehappy'],
  teamHosts: ['hamedata.cn', '192.168.0.230']
};

function identity(cfg) {
  const raw = (cfg && cfg.origin) || {};
  const list = (v, fallback) => (Array.isArray(v) && v.length ? v : fallback)
    .map((s) => String(s).trim().toLowerCase())
    .filter(Boolean);
  return {
    selfOwners: list(raw.selfOwners, DEFAULT_IDENTITY.selfOwners),
    teamHosts: list(raw.teamHosts, DEFAULT_IDENTITY.teamHosts)
  };
}

function classify(skill, cfg) {
  const id = identity(cfg);
  const dir = String((skill && skill.dir) || '').replace(/\\/g, '/');

  if (/\/\.system(\/|$)/i.test(dir)) {
    return { origin: 'upstream', originKind: 'bundled', originWhy: 'path:.system', originConfidence: 'high' };
  }
  if (skill && skill.kind === 'vendor') {
    return { origin: 'upstream', originKind: 'oss', originWhy: 'path:vendor', originConfidence: 'high' };
  }

  const url = String((skill && skill.repoRemote) || '').toLowerCase();
  if (url) {
    if (id.selfOwners.some((o) => url.includes(o))) {
      return { origin: 'mine', originKind: 'self', originWhy: 'git:' + url, originConfidence: 'high' };
    }
    if (id.teamHosts.some((h) => url.includes(h))) {
      return { origin: 'mine', originKind: 'team', originWhy: 'git:' + url, originConfidence: 'high' };
    }
    return { origin: 'upstream', originKind: 'oss', originWhy: 'git:' + url, originConfidence: 'high' };
  }

  if (skill && skill.hasRepo) {
    return { origin: 'mine', originKind: 'local-git', originWhy: 'git:no-remote', originConfidence: 'medium' };
  }
  return { origin: 'mine', originKind: 'local', originWhy: 'no-git', originConfidence: 'low' };
}

module.exports = { DEFAULT_IDENTITY, identity, classify };
