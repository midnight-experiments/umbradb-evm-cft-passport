#!/usr/bin/env node
// Marks a contract compiled with Compact 0.36.1 for compact-runtime 0.22.0, the runtime of midnight-js 6.0.0.
//
//   node set-runtime.mjs <compiled contract>        for example contracts/managed/account
//
// Compact 0.37.0 gives 21 of the Passport account's 68 circuits other keys, among them the shielded deposit and
// withdrawal, so a client compiled with it cannot use an account that is already deployed. The 0.36.1 circuits work on
// runtime 0.22.0, but the compiled contract names 0.21.0 and is refused. This changes that version in the three files
// that hold it, and the two files' sizes and hashes in the manifest. The circuits, their keys and the rest stay as compiled.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const COMPILER = '0.36.1';
const FROM = '0.21.0';
const TO = '0.22.0';

function fail(message) {
  console.error(`set-runtime: ${message}`);
  process.exit(1);
}

const dir = process.argv[2] && resolve(process.argv[2]);
if (!dir) fail('usage: set-runtime.mjs <compiled contract>');
const read = (...path) => readFileSync(join(dir, ...path), 'utf8');

const manifestText = read('compiler', 'contract-manifest.json');
const manifest = JSON.parse(manifestText);
if (manifest['compiler-version'] !== COMPILER) fail(`${dir} was compiled with Compact ${manifest['compiler-version']}, not ${COMPILER}`);
if (manifest['runtime-version'] === TO) {
  console.log(`set-runtime: ${dir} already names runtime ${TO}`);
  process.exit(0);
}
if (manifest['runtime-version'] !== FROM) fail(`${dir} names runtime ${manifest['runtime-version']}, not ${FROM}`);

/** The text with its one `from` replaced; anything but exactly one is not the file this script knows. */
function replaceOne(text, from, to, name) {
  if (text.split(from).length !== 2) fail(`${name} does not hold ${from} exactly once`);
  return text.replace(from, to);
}

let nextManifest = replaceOne(manifestText, `"runtime-version": "${FROM}"`, `"runtime-version": "${TO}"`, 'contract-manifest.json');
const outputs = [
  ['contract', 'index.js', `checkRuntimeVersion('${FROM}')`, `checkRuntimeVersion('${TO}')`],
  ['compiler', 'contract-info.json', `"runtime-version": "${FROM}"`, `"runtime-version": "${TO}"`],
].map(([folder, file, from, to]) => {
  const before = read(folder, file);
  const sha256 = (text) => createHash('sha256').update(text).digest('hex');
  const entry = manifest[folder][file];
  if (entry.hash !== sha256(before)) fail(`${folder}/${file} is not the file its manifest names`);
  const after = replaceOne(before, from, to, file);
  if (Buffer.byteLength(after) !== entry.size) fail(`${folder}/${file} would change its size`);
  nextManifest = replaceOne(nextManifest, entry.hash, sha256(after), 'contract-manifest.json');
  return [join(dir, folder, file), after];
});
for (const [path, text] of outputs) writeFileSync(path, text);
writeFileSync(join(dir, 'compiler', 'contract-manifest.json'), nextManifest);
console.log(`set-runtime: ${dir} names runtime ${TO}`);
