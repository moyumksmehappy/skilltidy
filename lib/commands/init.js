'use strict';

const config = require('../config');
const detect = require('../detect');
const fmt = require('../format');
const args = require('../args');

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v == null ? '' : v).trim());

/**
 * One line about what happened to the WSL half of the search. Silence here is
 * the failure mode we are fixing: an empty result has to say whether a distro
 * was searched and came up empty, or was never searched at all.
 */
function wslLine(w) {
  if (w.skipped) return fmt.paint(fmt.dim, `wsl: ${w.reason}`);
  if (w.error) return fmt.paint(fmt.dim, `wsl: unavailable - ${w.error}`);
  const n = w.roots.length;
  return fmt.paint(fmt.dim, `wsl: ${n ? n + ' root(s) from a distro' : 'searched, no skill folders found'}`);
}

/**
 * Detect scan roots on this machine and write ~/.skilltidy/config.json.
 * Idempotent unless --force is passed, because overwriting hand-tuned roots is
 * the kind of thing that makes people distrust a CLI.
 */
module.exports = async function initCmd(argv) {
  const { flags } = args.parse(argv);
  const force = args.bool(flags, 'force');
  // Escapes for the machines where touching wsl.exe is slow, blocked by policy,
  // or simply not wanted: `--no-wsl` per run, SKILLTIDY_NO_WSL=1 permanently.
  const flagNoWsl = args.bool(flags, 'no-wsl');
  const noWsl = flagNoWsl || truthy(process.env.SKILLTIDY_NO_WSL);
  const skipReason = flagNoWsl ? '--no-wsl' : 'SKILLTIDY_NO_WSL';

  if (config.exists() && !force) {
    console.error(`config already exists: ${config.configPath()}`);
    console.error('re-run with --force to detect again (this overwrites scan roots).');
    return 1;
  }

  process.stderr.write('looking for skill directories...\n');
  const { roots, wsl: wslInfo } = await detect.detectAll({ wsl: !noWsl, skipReason });

  if (!roots.length) {
    console.error(`\nwsl: ${wslInfo.skipped ? wslInfo.reason : (wslInfo.error || 'searched')}`);
    console.error('no skills directories found.');
    if (wslInfo.error) {
      console.error(`wsl was not searched either: ${wslInfo.error}`);
      console.error('if your skills live inside a distro, fix wsl.exe access (or unset SKILLTIDY_NO_WSL) and re-run.');
    }
    console.error('add roots by hand in ' + config.configPath());
    return 1;
  }

  const cfg = config.save({ ...config.defaults(), roots });
  const enabled = cfg.roots.filter((r) => r.enabled);

  console.log('');
  console.log(fmt.paint(fmt.bold, `found ${roots.length} candidate root(s), ${enabled.length} enabled`));
  console.log(wslLine(wslInfo));
  console.log('');
  console.log(fmt.table(cfg.roots, [
    { title: '', width: 3, get: (r) => (r.enabled ? 'x' : '-') },
    { title: 'LABEL', width: 34, get: (r) => fmt.cut(r.label, 34) },
    { title: 'SCOPE', width: 8, get: (r) => r.scope },
    { title: 'PATH', width: 52, get: (r) => fmt.cut(r.path, 52) }
  ]));
  console.log('');
  console.log(fmt.paint(fmt.dim, `config written to ${config.configPath()}`));
  const off = cfg.roots.filter((r) => !r.enabled);
  if (off.length) {
    console.log(fmt.paint(fmt.dim, `${off.length} root(s) kept disabled - no skills folder found in them yet.`));
    console.log(fmt.paint(fmt.dim, 'enable them later in `skilltidy ui` -> settings, if you add skills there.'));
  }
  console.log('');
  console.log('next:');
  console.log('  skilltidy scan    # see what you have');
  console.log('  skilltidy ui      # open the dashboard');
  console.log('');
  return 0;
};
