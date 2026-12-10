# Changelog

All notable changes to this project. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

One caveat up front: 0.1.0 – 0.3.0 were **tagged after the fact**. Each tag
points at the last commit that carried that version in `package.json`, so the
tree under the tag is right, but the tag date is the date it was attached, not
the date of the release.

## [Unreleased]

### Added

- **Packs: skills that came from the same place are one group.** Three kinds of
  evidence, strongest first - an installer's `.skill-lock.json` (which names
  `mattpocock/skills` outright), the git remote of the checkout, or a vendor path
  pattern. A skill with none of them gets no pack rather than a guess, because
  the label is what a bulk action is aimed at.
- **Acting on a whole pack.** Selecting one shows a bar with disable, enable,
  archive, unarchive, tag and confirm, applied to every skill in the pack -
  including copies already off or archived, since those are exactly the ones you
  want back. One failing folder does not abort the other twenty-six; the failures
  come back as a list.
- **`~/.local/share/agent-skills` is detected.** Skill installers that do not
  belong to one agent tool put their skills in the XDG data directory, directly
  inside it rather than under a `skills/` segment, so every other candidate
  location missed them. `init` now proposes it on the host and in each distro.
- **Drift has a test that runs real git.** Every scan test passed `{ git: false }`
  for speed, which left the commit count - the number the whole tool is about -
  completely unexercised. The filter that skips worktrees, vendor packs and
  switched-off skills is covered now, along with the no-git-machine fallback.
- **A failing test shows up as a check annotation in CI.** "unit tests: exit
  code 1" used to be the whole story; the TAP reporter's failing lines are
  echoed as `::error::` now, so the job page names the test.

### Fixed

- **A repository cloned into two shapes (`x` and `x/skills`) produced two labels
  for one collection,** so neither half could be handled as a whole. Packs are
  named by remote when there is one.
- **The test suite was asserting Windows-only behaviour, so CI had been red on
  Linux and macOS for several commits.** Five detection tests called
  `detectAll()` without a `platform` and expected the WSL error path, which only
  exists on Windows; the guides said "a test has to mean the same thing on every
  platform" and there was nothing enforcing it. Detection now takes a `platform`
  seam, the tests assert the contract on all nine matrix jobs, and the rule is
  written down in `AGENTS.md` next to the tests it governs.
- **The WSL adapter could not be tested where it could not run.** Its parser and
  its shell-script builder were one Windows-only body, so the tab/base64/UTF-16
  handling was invisible on the Linux runner that measures coverage. The parsers
  are pure functions now, the adapter takes `run` and `isWin` as seams, and both
  halves have tests - including the UTF-16 BOM case, which the old `buf[1] === 0`
  check missed and which turned a real distro list into mojibake.
- **A cached scan is tied to the config that produced it.** Adding or editing a
  scan root used to leave the dashboard serving the previous skill list until
  someone pressed rescan, so a folder the config now included still answered
  "not found" — indistinguishable from a skill that is genuinely missing. The
  cache now carries a fingerprint of the discovery inputs (roots, skip dirs,
  vendor patterns, git switches) and is dropped when they differ; thresholds stay
  out of it, because they are applied when a skill is decorated and re-walking
  the disk for them would be waste.

## [0.4.0] - 2026-12-04

### Added

- **Scope is read from the shape of the path, not from the absence of a tool
  directory.** `<tool>/skills/<name>`, `<root>/skills/<name>`,
  `<root>/skills/<group>/<name>` and a bare `<name>` are global; everything else
  under a project root is project-level. A nested repository inside a global root
  no longer flips the answer just because it happens to be there.
- **The location column shows the folder**, not only the root label, so two
  skills in the same repository are distinguishable at a glance.
- **Origin: mine vs upstream**, decided from the repository remote and from
  vendor paths, with a manual override in the note panel. Upstream skills stop
  counting toward drift and duplicate flags — someone else's repo drifting is
  not your decision to make.
- **Worktree copies are named after the repository they were cut from and show
  their branch.** `git worktree add ../wt` with no `worktrees/` segment is still
  recognised, because the common git dir is what identifies the main checkout.
- **Views that cover the whole library**: just-changed, all, disabled, archived
  and worktree, alongside the existing decision views, plus source and scope
  filters. Search runs over the full library instead of the current view, so a
  skill you cannot see in this view is still findable.
- **Sortable columns.** The comparators live in `ui/sort.js`, loaded by the page
  and by `node --test`, so the ordering under test is the ordering the page runs.
- **The Agent Skills specification, checked in** under `docs/spec/agent-skills/`
  with a source manifest and a zero-dependency fetcher
  (`tools/fetch-agent-skills-spec.js`), including `--check` to detect upstream
  drift without writing anything.

### Changed

- **Duplicate counts no longer include vendor packs, worktree copies or
  upstream skills.** On one real machine that moved the count from 131 to under
  40; nothing about the underlying files changed, only what the tool was willing
  to call a duplicate.
- Disabled and archived skills are out of every rule, including `check`, so a
  skill you turned off stops asking for attention.

### Fixed

- **The disable button did nothing in the dashboard.** `confirm()` and `alert()`
  are inert inside a sandboxed iframe, so the dialog never appeared and the
  request was never sent; seven silent `alert()` failure paths made it look like
  a no-op. Replaced with an in-page modal and a toast.
- A blocked `wsl.exe` no longer takes the whole `init` detection down with it.
- A JSON state file written with a BOM stopped parsing and silently emptied the
  config; it is now read with the BOM stripped.
- A cache file from an older scan was trusted as fact after the classification
  rules changed; the cache now carries a version and is dropped when it differs.

### Internal

- A coverage floor in CI, with `test/modules.test.js` requiring every module so
  an untested file cannot hide from the coverage report.
- `AGENTS.md` records the acceptance rule and the guarantees that are not style
  choices.

## [0.3.0] - 2026-11-23

### Added

- **Tags**, stored in `~/.skilltidy/meta.json` and never in your skill files,
  with frontmatter `tags:` merged in read-only.
- **`disable` / `enable`**: the only write this tool performs, a rename of
  `SKILL.md` to `SKILL.md.disabled`. A flag in metadata would only make the
  dashboard look like the skill is off while the agent kept loading it.
- A full Chinese README, mirrored section for section with the English one.

## [0.2.0] - 2026-11-23

### Added

- **A review ledger.** "Confirm still holds" writes no files; it records that you
  looked, and a confirmation newer than the newest commit settles the drift.

### Changed

- **Drift is a commit count, not a date.** A skill untouched for a year that
  describes an unchanged process is fine; a skill edited last week that points at
  a renamed flag is not. Counting commits is what tells those two apart.

## [0.1.0] - 2026-11-20

### Added

- First release: scan `.claude/skills`, `.codex/skills`, `.agents/skills`,
  `.workbuddy/skills` and project folders on the host and inside every WSL
  distro, group duplicates across both, flag stale manifests, and keep track of
  what you already reviewed.
- The local dashboard, and the sidebar whose numbers are supposed to add up.

[0.4.0]: https://github.com/moyumksmehappy/skilltidy/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/moyumksmehappy/skilltidy/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/moyumksmehappy/skilltidy/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/moyumksmehappy/skilltidy/releases/tag/v0.1.0
