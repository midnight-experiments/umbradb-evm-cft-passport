// Bundles the deposit script against the page's own packages, or type-checks it.
//
//   PASSPORT_DIR=<passport build> node test/deposit/build.mjs <out dir>   writes <out dir>/deposit-shielded.mjs
//   PASSPORT_DIR=<passport build> node test/deposit/build.mjs --check     type-checks deposit-shielded.ts
//
// The compiled account contract comes from the Passport build. The bundle's directory gets a node_modules link to the
// page's packages, so the script, the page's Passport client and the UmbraDB provider share one copy of every package
// (two copies of the onchain runtime refuse each other's objects), midnight-js with the page's patches.

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PAGE = resolve(HERE, '..', '..');

const passportDir = process.env.PASSPORT_DIR?.trim();
if (!passportDir) throw new Error('set PASSPORT_DIR to the Passport build');
const managed = resolve(passportDir, 'contract', 'contracts', 'managed');
if (!existsSync(join(managed, 'account', 'contract', 'index.js'))) throw new Error(`${managed} has no compiled account contract: build Passport first`);
const nodeModules = join(PAGE, 'node_modules');
if (!existsSync(join(nodeModules, '@midnightntwrk', 'wallet-sdk-facade'))) throw new Error(`${nodeModules} has no wallet SDK: run npm ci in ${PAGE} first`);

/** Points `link` at `target`, replacing an earlier link (lstat: the link itself, never what it points to). */
function relink(link, target) {
  if (lstatSync(link, { throwIfNoEntry: false })) unlinkSync(link);
  symlinkSync(target, link);
}

const out = process.argv[2];
if (!out) throw new Error('usage: build.mjs <out dir> | --check');
if (out === '--check') {
  relink(join(PAGE, '.passport-managed'), managed);
  execFileSync(join(nodeModules, '.bin', 'tsc'), ['-p', join(HERE, 'tsconfig.check.json')], { stdio: 'inherit' });
} else {
  mkdirSync(out, { recursive: true });
  relink(join(out, 'node_modules'), nodeModules);
  const file = join(out, 'deposit-shielded.mjs');
  execFileSync(
    join(nodeModules, '.bin', 'esbuild'),
    [
      join(HERE, 'deposit-shielded.ts'),
      '--bundle',
      '--platform=node',
      '--format=esm',
      '--target=node22',
      '--packages=external',
      '--log-level=warning',
      `--alias:passport-managed=${managed}`,
      `--outfile=${file}`,
    ],
    { stdio: ['ignore', 'inherit', 'inherit'] },
  );
  process.stdout.write(`${file}\n`);
}
