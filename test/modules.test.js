'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'skilltidy.js');
const pkg = require('../package.json');

function jsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory()
      ? jsFiles(path.join(dir, e.name))
      : (e.name.endsWith('.js') ? [path.join(dir, e.name)] : [])));
}

const libModules = jsFiles(path.join(ROOT, 'lib')).sort();
const binSource = fs.readFileSync(BIN, 'utf8');

/** Command names the dispatcher actually exposes. */
const CLI_COMMANDS = [...binSource.matchAll(/^ {2}([a-z]+): \(\) =>/gm)].map((m) => m[1]);

/**
 * Run the real CLI as a child process.
 *
 * The coverage run counts this. `node --test --experimental-test-coverage` marks
 * test children with NODE_TEST_CONTEXT=child-v8 and re-derives NODE_V8_COVERAGE
 * for anything they spawn, so a CLI run reports its own coverage and gets merged
 * in. Stripping the variable does nothing: the runner puts it back.
 *
 * That is acceptable, and worth knowing when reading the report: a file like
 * lib/args.js reads far higher here than the tests alone would explain, because
 * the CLI really did parse arguments. What a floor needs is a number that means
 * the same thing every run, and this one does.
 */
function run(args) {
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], { encoding: 'utf8', stdio: 'pipe' });
    return { code: 0, stdout };
  } catch (e) {
    return { code: e.status, stdout: String(e.stdout || ''), stderr: String(e.stderr || '') };
  }
}

/**
 * Loading every module is not busywork: the coverage report only lists files a
 * test has pulled in, so without this test a brand new module ships with no
 * tests and never shows up as uncovered. It also catches require-time throwers
 * (bad relative paths, circular requires, top-level I/O) that no unit test
 * would ever reach, because nothing imports them.
 */
test('every lib module loads and exports something usable', () => {
  assert.ok(libModules.length >= 20, `expected the lib tree, found ${libModules.length} files`);
  for (const file of libModules) {
    const rel = path.relative(ROOT, file);
    const mod = require(file);
    assert.notStrictEqual(mod, null, `${rel} exports null`);
    assert.notStrictEqual(mod, undefined, `${rel} exports nothing`);
    const usable = typeof mod === 'function'
      || (typeof mod === 'object' && Object.keys(mod).length > 0);
    assert.ok(usable, `${rel} exports an empty object, so no caller can use it`);
  }
});

test('every command file is wired into the dispatcher', () => {
  const files = fs.readdirSync(path.join(ROOT, 'lib', 'commands')).filter((f) => f.endsWith('.js'));
  assert.ok(files.length > 0);
  for (const f of files) {
    const base = f.replace(/\.js$/, '');
    assert.ok(
      binSource.includes(`lib/commands/${base}`),
      `lib/commands/${base}.js exists but bin/skilltidy.js never requires it`
    );
  }
});

test('every dispatcher command is documented in --help', () => {
  const help = run(['--help']).stdout;
  assert.ok(CLI_COMMANDS.length >= 6, `expected commands, parsed ${CLI_COMMANDS.join(',')}`);
  for (const name of CLI_COMMANDS) {
    assert.ok(
      new RegExp(`^\\s{4}${name}\\b`, 'm').test(help),
      `command "${name}" runs but is missing from the help text`
    );
  }
});

test('--version prints the version from package.json', () => {
  const r = run(['--version']);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.stdout.trim(), pkg.version);
});

test('an unknown command exits 2 and still shows the help', () => {
  const r = run(['nonsense-command']);
  assert.strictEqual(r.code, 2, 'unknown commands must be distinguishable from failures (exit 1)');
  assert.match(r.stdout, /usage/);
});

test('check rejects an unknown --fail-on value with exit 2', () => {
  // AGENTS.md promises the exit codes are an interface: 1 = gated skills found,
  // 2 = the invocation was wrong. check.js returns before touching config, so
  // this cannot read or write the developer's real ~/.skilltidy.
  const r = run(['check', '--fail-on', 'bogus,nonsense']);
  assert.strictEqual(r.code, 2, 'a bad flag value is not the same failure as a gated skill');
  assert.match(r.stderr, /unknown --fail-on/);
  assert.match(r.stderr, /stale/, 'the error should list the values that are accepted');
});
