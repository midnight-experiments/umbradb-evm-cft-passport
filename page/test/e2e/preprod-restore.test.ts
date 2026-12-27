// Read-only, on Preprod: the page restores an existing Passport account through its host and UmbraDB, and keeps it
// across a reload without a new signature. Nothing is proved or submitted.
//
// Runs only with E2E_PREPROD=1 and:
//   E2E_ACCOUNT            the account's contract address (64 hex)
//   E2E_EVM_KEY_FILE       a file holding the hex secp256k1 key of a device of that account (read by the test only)
//   PAGE_HOST_UMBRADB_URL, or PAGE_HOST_TEE_* with PAGE_HOST_UMBRADB_PATHS_URL  the Preprod UmbraDB, passed to the
//                          page's host
//   E2E_SECRETS_ENV_FILE   (optional) mnemonics and project ids that must never appear in what the page sends or stores
//   E2E_EVIDENCE_FILE      (optional) where the request counts are written as JSON

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { after, before, test } from 'node:test';

import { StubWallet } from '../evm-stub.ts';
import {
  dumpStorage,
  fullValue,
  hits,
  liveUmbradb,
  opOutcome,
  openPage,
  records,
  secretNeedles,
  sentText,
  startHost,
  umbradbRequests,
  waitForFullValue,
  type OpenPage,
  type RunningHost,
} from './harness.ts';

const enabled = process.env.E2E_PREPROD === '1';

let host: RunningHost;
before(async () => {
  if (!enabled) return;
  host = await startHost(liveUmbradb());
});
after(async () => {
  if (!enabled) return;
  await host.close();
});

function required(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`set ${name}`);
  return v;
}

const counts = () => umbradbRequests(host);
const since = (a: Record<string, number>) => Object.fromEntries(Object.entries(counts()).map(([k, n]) => [k, n - a[k]!]));

/** The outcome of the operation titled `title`, once it has finished or stopped. */
async function outcomeOf(o: OpenPage, title: string, timeout = 600_000) {
  await o.page.waitForFunction((t) => document.getElementById('opTitle')?.textContent === t, title, { timeout });
  return opOutcome(o.page, timeout);
}

test('restores an existing account read-only on Preprod; a reload asks for no signature', { skip: !enabled && 'set E2E_PREPROD=1' }, async () => {
  const account = required('E2E_ACCOUNT').replace(/^0x/, '').toLowerCase();
  const keyHex = readFileSync(required('E2E_EVM_KEY_FILE'), 'utf8').trim().replace(/^0x/, '');
  const stub = new StubWallet(BigInt(`0x${keyHex}`));
  const started = Date.now();
  const o = await openPage(host.url, stub);
  try {
    // Restore: two signatures, the account read through the host.
    const atRestore = counts();
    await o.page.click('#restoreBox summary');
    await o.page.fill('#restoreAddr', account);
    await o.page.click('#restore');
    const restored = await outcomeOf(o, 'Restoring your Midnight account');
    assert.equal(restored.state, 'done', restored.error);
    const restoreRequests = since(atRestore);
    assert.equal(stub.count('personal_sign'), 2);
    assert.equal(await fullValue(o.page, '#acct'), account);
    const rec = await records(o.page, stub.address);
    assert.equal((rec.account as { address: string }).address, account);
    const inboxReadable = (rec.account as { inboxReadable: boolean }).inboxReadable;

    // A reload: the account comes back from the browser's records with no new signature.
    const atReload = counts();
    await o.page.reload();
    await o.page.waitForSelector('body[data-ready="true"]');
    await waitForFullValue(o.page, 'acct', account, 300_000);
    const reloadRequests = since(atReload);
    assert.equal(stub.count('personal_sign'), 2, 'no new privacy-key signature after the reload');
    assert.equal(stub.count('eth_signTypedData_v4'), 0);
    assert.equal(stub.count('eth_sendTransaction'), 0);

    // Nothing secret reached the browser, its storage, the Activity log or the host's log.
    const needles = [...secretNeedles(), new RegExp(keyHex, 'i')];
    assert.equal(hits(needles, sentText(o)), 0, 'none in what the browser sent');
    assert.equal(hits(needles, await dumpStorage(o.page)), 0, 'none in the browser storage');
    assert.equal(hits(needles, (await o.page.textContent('#entries')) ?? ''), 0, 'none in the Activity log');
    assert.equal(hits(needles, host.log.join('\n')), 0, 'none in the host log');
    assert.deepEqual(o.requests.filter((r) => /\/indexer|project_id/i.test(r.url)).map((r) => r.url), [], 'no indexer request');
    assert.deepEqual(o.consoleErrors, []);

    const evidence = {
      test: 'page restores a Preprod account read-only through its host',
      date: new Date(started).toISOString(),
      seconds: Math.round((Date.now() - started) / 1000),
      inboxReadable,
      signatures: { personal_sign: stub.count('personal_sign'), eth_signTypedData_v4: stub.count('eth_signTypedData_v4') },
      umbradbRequests: { restore: restoreRequests, reload: reloadRequests, total: counts() },
      secretHits: 0,
    };
    if (process.env.E2E_EVIDENCE_FILE) writeFileSync(process.env.E2E_EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`);
  } finally {
    await o.close();
  }
});
