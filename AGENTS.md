# Working on skilltidy

Instructions for anyone — agent or human — changing this repository.

## The acceptance rule

**A change is not done until it comes with tests.** A feature, a fix or a
refactor that ships without one is unfinished, no matter how small it looks or
how obvious the behaviour seems. "I checked it by hand" is not a substitute: a
manual check leaves nothing behind that fails when the code later breaks.

If a change genuinely cannot be tested — a colour tweak, a help-string wording —
say so explicitly in the commit body. Silence is not the same as an exception.

## What runs

```sh
npm test               # node --test, no install step, no dependencies
npm run test:coverage  # the same suite plus the coverage floor (Node >= 22.8)
npm start              # the dashboard on http://127.0.0.1:7788
```

CI (`.github/workflows/ci.yml`) runs three things, and all three must be green:

1. `test` — the suite on Linux, macOS and Windows across Node 18, 20 and 22.
2. `coverage` — the floor, on Node 22 only (the `--test-coverage-*` flags need 22.8+).
3. `smoke` — a clean machine: `init` → `scan --json` → `check`, including the
   exit codes, because a CLI that only works on the machine it was written on is
   not working.

## The floor is a ratchet

At the time of writing: 72.8% lines, 83.8% branches, 77.3% functions, against
thresholds of 70 / 82 / 75. Those numbers are a floor to raise, never a target to
rest on. When you add tests, raise them in the same commit.

Never lower a threshold to get a change through. A floor that blocks you is
telling you the change has no test yet.

To check the floor still has teeth, drop a ~200-line module with no tests into
`lib/` and run `npm run test:coverage`: it must fail. If it passes, the gate is
decorative and the thresholds are too loose.

## Coverage only counts files a test has loaded

`node --test --experimental-test-coverage` lists the files the suite has actually
required. Files nothing imports do not appear at all — not as zero, just absent.
Before `test/modules.test.js` existed, `lib/server.js` and all of `lib/commands/*`
were invisible to the report, and the aggregate read 54% while measuring 11 of 22
modules.

`test/modules.test.js` requires every module under `lib/` for that reason. Keep
it that way. Without it, every new untested module makes the gate easier to pass,
which is exactly backwards.

One wrinkle when reading the report: `node --test` marks test children with
`NODE_TEST_CONTEXT=child-v8` and re-derives `NODE_V8_COVERAGE` for anything they
spawn, so the CLI tests are counted too and a file like `lib/args.js` reads much
higher than its own tests would explain. That is real coverage — the CLI did parse
those arguments — and it is deterministic, which is what a floor needs. Do not
try to strip the variable: the runner puts it straight back.

`ui/app.js` (827 lines: rendering, the drawer, settings) is still outside the
measurement — it is a browser script with no DOM in this repository. That is a
known gap, not a licence: it is the largest untested surface in the project.

## A test worth having

- **Prove it can fail.** Break the code on purpose (revert the fix, invert the
  comparison, drop a guard) and watch the test go red. A test that passes against
  every version of the function is documentation, not a test.
- **Fixtures must differ only in the field under test.** A past regression test
  for the location sort used two rows with different names, so the name — not
  the position being tested — was breaking the tie. It passed for the wrong
  reason and a mutation run caught it.
- **Prefer contracts between files over restating behaviour** where two files
  have to agree: every `data-sort` in `index.html` must exist in `SORTS`, every
  command must appear in `--help`, `--version` must equal `package.json`. These
  catch the mistakes that nobody notices for months.
- **Test the boundary, not the middle.** Degradation paths matter more than the
  happy path: an unavailable `wsl.exe`, an unparseable date, a config file that
  half-parses.
- **A test has to mean the same thing on every platform.** The suite runs on
  Linux, macOS and Windows, so an assertion that only holds on one of them is not
  a test, it is a red CI run somewhere else. Two ways out, in order of preference:
  inject the thing that differs (`platform`, `run`, `probeWsl`) and assert the
  contract everywhere, or skip with a stated reason. Reaching for the real
  `process.platform` or the real `wsl.exe` inside an assertion is how a green
  suite becomes a red one on three of nine matrix jobs.

## Layout

```
bin/skilltidy.js     argument dispatch, help text
lib/engine.js        scan: adapters -> classify -> duplicates -> drift
lib/rules.js         the six states: drift dup due stale never off
lib/detect.js        find skill roots on this machine (host + WSL)
lib/adapters/        fs.js and wsl.js: two ways to list directories
lib/server.js        HTTP API behind the dashboard
lib/commands/        one file per CLI command
ui/sort.js           sort keys and comparators (shared with the tests)
ui/app.js            the single-page dashboard
test/                node:test, one file per concern
```

`ui/sort.js` is loaded twice on purpose: by the page as a plain `<script>`, where
it publishes `window.SkillTidySort`, and by `node --test` through `require()`. The
point is that the comparators under test are the ones the page runs. `index.html`
must load it **before** `app.js`, because `app.js` reads it at parse time — there
is a test for that ordering.

## House style

- **This file is the source of truth for these rules.** A new rule lands here in
  the same commit as the code that enforces it. A rule with no gate is a wish.
- **Zero runtime dependencies, no build step.** If a feature needs a library, it
  needs a very good reason; this tool is meant to still run in five years.
- **Node >= 18** for everything except `test:coverage`, which needs >= 22.8.
- **Commits**: conventional prefix (`feat:`, `fix:`, `test:`, `docs:`, `chore:`),
  lowercase summary, then a prose body that explains *why* and what the edge
  cases are. Not a bullet list restating the diff.
- **README.md and README.zh-CN.md are mirrors.** Same sections, same order, same
  absolute GitHub URLs (npm renders only `README.md`, so relative links die
  there). A change to one is a change to both.
- **Windows is a first-class target.** Paths come from `path.join`, the WSL
  adapter exists because of it, and `xargs` is not available in every shell.
- **The dashboard is vanilla JS.** No framework, no bundler. Keep it readable in
  view-source; that is a feature.

## Not style choices

These are the product's guarantees. Do not "simplify" them:

- **Disabling renames `SKILL.md` → `SKILL.md.disabled`.** No moved file, no
  edited bytes, and the rename back is the whole undo. A flag in metadata would
  let the dashboard say "off" while the agent kept loading the skill.
- **`~/.skilltidy` is user state** — config, notes, review ledger, tags. It never
  gets committed and never gets rewritten into a skill's own folder.
- **Drift is a commit count, not a date.** Same skills on a quiet repo and a busy
  repo must not read the same.
- **`check` exit codes are an interface.** 1 means "gated skills exist", 2 means
  "you asked for something that does not exist" — an unknown `--fail-on` value,
  an unknown command. Do not collapse them: a script needs to tell "found
  problems" apart from "your invocation was wrong".
