#!/usr/bin/env node
'use strict';

/**
 * Turn a TAP run into GitHub annotations, one per failing test, carrying the
 * assertion message.
 *
 * This exists because of one specific problem: a suite that is green on the
 * machine it was written on and red on a runner you cannot open a shell on.
 * GitHub's job log needs a token to read through the API, and the annotation
 * endpoint does not - so the failure has to be printed as a workflow command,
 * and it has to include the message, not just the test name.
 *
 * Usage: node tools/ci-tap-failures.js < tap.txt
 * Exit code is always 0: this reports, the test step decides.
 */

const CHUNK = [];
process.stdin.on('data', (c) => CHUNK.push(c));
process.stdin.on('end', () => {
  const text = Buffer.concat(CHUNK).toString('utf8');
  let name = null;
  let message = [];

  const flush = () => {
    if (!name) return;
    const body = message.join(' ').replace(/\s+/g, ' ').trim().slice(0, 400) || '(no message)';
    const title = name.replace(/[,\r\n]/g, ' ').slice(0, 120);
    console.log(`::error title=${title}::${body}`);
    name = null;
    message = [];
  };

  for (const line of text.split(/\r?\n/)) {
    const failed = /^not ok \d+ - (.*)$/.exec(line);
    if (failed) {
      flush();
      name = failed[1];
      continue;
    }
    if (!name) continue;
    if (line.startsWith('  ...') || /^  (code|name|expected|actual|operator|stack):/.test(line)) {
      flush();
      continue;
    }
    // The message lines sit four spaces in; `at ...` lines are the stack.
    if (/^ {4}\S/.test(line) && !/^ {4}at /.test(line)) message.push(line.trim());
  }
  flush();
});
