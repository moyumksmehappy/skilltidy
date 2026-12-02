'use strict';

const os = require('os');
const config = require('../config');
const { createServer } = require('../server');
const { openUrl } = require('../adapters');
const fmt = require('../format');
const args = require('../args');

const isLoopbackHost = (h) => h === '127.0.0.1' || h === 'localhost' || h === '::1';

/** IPv4 addresses a phone on the same network could actually reach. */
function lanIps() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const net of list || []) {
      if (net.family === 'IPv4' && !net.internal) out.push({ name, address: net.address });
    }
  }
  return out;
}

module.exports = async function uiCmd(argv) {
  const { flags } = args.parse(argv);
  const cfg = config.load();

  if (!cfg.roots.length) {
    console.error('no scan roots configured yet.');
    console.error('run `skilltidy init` first (or edit ' + config.configPath() + ')');
    return 1;
  }

  const host = String(args.flag(flags, 'host', process.env.SKILLTIDY_HOST || '127.0.0.1'));
  // A non-loopback bind, or an explicit --token, means other devices can reach
  // this page. It can rename manifests and edit files, so it gets a code.
  const needToken = args.bool(flags, 'token') || !isLoopbackHost(host);
  const token = needToken ? config.accessToken(args.bool(flags, 'reset-token')) : null;

  const port = Number(args.flag(flags, 'port', process.env.PORT || cfg.port || 7788));
  const app = createServer({ token });

  try {
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(port, host, resolve);
    });
  } catch (e) {
    if (e.code === 'EADDRINUSE') {
      console.error(`port ${port} is already in use. try: skilltidy ui --port ${port + 1}`);
      return 1;
    }
    throw e;
  }

  const localHost = host === '0.0.0.0' || isLoopbackHost(host) ? '127.0.0.1' : host;
  const base = `http://${localHost}:${port}`;
  const localUrl = token ? `${base}/?k=${token}` : base;

  console.log('');
  console.log('  ' + fmt.paint(fmt.bold, 'SkillTidy') + '  ' + fmt.paint(fmt.cyan, base));
  if (token) {
    console.log('  ' + fmt.paint(fmt.dim, 'access code: ' + token));
    console.log('  ' + fmt.paint(fmt.dim, 'local link:  ' + localUrl));
    for (const net of lanIps()) {
      console.log('  ' + fmt.paint(fmt.cyan, `LAN  ${net.name.padEnd(12)} http://${net.address}:${port}/?k=${token}`));
    }
    console.log('  ' + fmt.paint(fmt.dim, 'for a phone on another network: skilltidy ui --token + a tunnel to this port'));
  }
  console.log('  ' + fmt.paint(fmt.dim, 'config: ' + config.configPath()));
  console.log('  ' + fmt.paint(fmt.dim, 'ctrl+c to stop'));
  console.log('');

  if (!args.bool(flags, 'no-open') && cfg.openOnStart !== false) openUrl(localUrl);

  if (!app.cache.scannedAt) {
    console.log('  ' + fmt.paint(fmt.dim, 'first scan, this can take a while...'));
    const res = await app.scan();
    console.log('  ' + fmt.paint(fmt.dim, `${res.skills.length} skills in ${(res.durationMs / 1000).toFixed(1)}s`));
    console.log('');
  } else {
    console.log('  ' + fmt.paint(fmt.dim, `${app.cache.skills.length} skills cached (${app.cache.scannedAt})`));
    console.log('');
  }

  return 0;
};
