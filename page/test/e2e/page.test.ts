// The page in Chromium, proof-free: it loads, and it stops before anything is proved or submitted when the wallet,
// the proof server or the account is not right. The relay, the proof server and UmbraDB are stand-ins that
// record every request; MetaMask is the EIP-1193 stub.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { proofServerCommand } from '../../src/settings.ts';
import { StubWallet } from '../evm-stub.ts';
import {
  closedPort,
  dumpStorage,
  hits,
  opOutcome,
  openPage,
  proofServerStandIn,
  records,
  relayStandIn,
  secretNeedles,
  sentText,
  standIn,
  startHost,
  type RunningHost,
  type StandIn,
} from './harness.ts';

let host: RunningHost;
before(async () => {
  // UmbraDB is the harness's, which knows no contract.
  host = await startHost();
});
after(async () => {
  await host.close();
});

test('loads in Chromium with no console error and no third-party request; the layout and words', async () => {
  const o = await openPage(host.url, StubWallet.random());
  try {
    await o.page.evaluate(() => document.fonts.ready);
    assert.deepEqual(o.consoleErrors, []);
    const origin = new URL(host.url).origin;
    assert.deepEqual(o.requests.filter((r) => new URL(r.url).origin !== origin).map((r) => r.url), []);
    assert.ok(o.requests.some((r) => /\.woff2?$/.test(new URL(r.url).pathname)), 'the fonts come from the host');
    assert.ok(o.requests.some((r) => /\.wasm$/.test(new URL(r.url).pathname)), 'the ledger WASM is loaded');
    assert.equal(await o.page.title(), 'Midnight<>EVM');
    const text = (await o.page.textContent('main'))!;
    for (const words of ['Create your Midnight account', 'Create a Midnight Account with your EVM wallet. Free, no fees.', 'Create account', 'Settings', 'Your proof server', 'Relay', 'Midnight network']) {
      assert.ok(text.includes(words), words);
    }
    assert.ok(!/Bridge/.test(text), 'no Bridge');
    for (const gone of ['UmbraDB JSON-RPC', 'indexer', 'Relay token', 'Use test values']) assert.ok(!text.includes(gone), `no ${gone}`);
    for (const id of ['#start', '#configCard']) assert.equal(await o.page.isVisible(id), true, id);
    for (const id of ['#op', '#balances', '#evmCard']) assert.equal(await o.page.isVisible(id), false, id);
    assert.equal(await o.page.inputValue('#cfgProof'), 'http://localhost:6300');
    assert.equal(await o.page.textContent('#dockerLine'), 'docker run --rm -p 127.0.0.1:6300:6300 midnightntwrk/proof-server:9.0.2');
    // A wallet that has not allowed the page is not asked anything on load.
    assert.equal(o.consoleErrors.length, 0);
  } finally {
    await o.close();
  }
});

test('Settings keeps the values the user changes; the page keeps no relay token', async () => {
  const o = await openPage(host.url, StubWallet.random());
  try {
    await o.page.click('#cfgHead');
    await o.page.fill('#cfgRelay', 'http://127.0.0.1:12345/');
    await o.page.fill('#cfgProof', 'http://localhost:16300');
    await o.page.click('#cfgSave');
    await o.page.waitForFunction(() => document.getElementById('cfgMsg')!.textContent === 'Saved.');
    assert.equal(await o.page.textContent('#dockerLine'), 'docker run --rm -p 127.0.0.1:16300:6300 midnightntwrk/proof-server:9.0.2');
    const kept = JSON.parse(await dumpStorage(o.page));
    assert.deepEqual(JSON.parse(kept.local['umbra-evm:my-settings']), { proofServer: 'http://localhost:16300', relayUrl: 'http://127.0.0.1:12345' });
    assert.deepEqual(Object.keys(kept.session).filter((k) => k.startsWith('umbra-evm:')), [], 'nothing in the tab\'s session');
    await o.page.fill('#cfgProof', 'ftp://x');
    await o.page.click('#cfgSave');
    await o.page.waitForFunction(() => /Proof server/.test(document.getElementById('cfgMsg')!.textContent ?? ''));
  } finally {
    await o.close();
  }
});

test('story 1 scenario 2: a wallet whose two privacy-key signatures differ deploys nothing', async () => {
  const relay = await relayStandIn();
  const prover = await proofServerStandIn();
  const stub = StubWallet.random('hedged');
  const o = await openPage(host.url, stub, { relayUrl: relay.url, proofServer: prover.url });
  try {
    await o.page.click('#create');
    const out = await opOutcome(o.page);
    assert.equal(out.state, 'stopped');
    assert.match(out.error, /signed the privacy-key request twice with different signatures.*cannot control a Passport account\. Nothing was deployed\./);
    assert.equal(stub.count('personal_sign'), 2);
    assert.deepEqual(relay.calls(), ['GET /status']);
    assert.deepEqual(prover.calls(), ['GET /version']);
    const rec = await records(o.page, stub.address);
    for (const k of ['device', 'enc', 'deployment', 'account']) assert.equal(rec[k], undefined, k);
  } finally {
    await o.close();
    await relay.close();
    await prover.close();
  }
});

test('with a proof server that does not answer, the page shows the docker line and signs and submits nothing', async () => {
  const relay = await relayStandIn();
  const port = await closedPort();
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub, { relayUrl: relay.url, proofServer: `http://127.0.0.1:${port}` });
  try {
    await o.page.click('#create');
    const out = await opOutcome(o.page);
    assert.equal(out.state, 'stopped');
    assert.match(out.error, new RegExp(`Your proof server does not answer at http://127\\.0\\.0\\.1:${port}\\. Start it with Docker`));
    assert.equal(out.docker, proofServerCommand(`http://127.0.0.1:${port}`));
    assert.equal(out.docker, `docker run --rm -p 127.0.0.1:${port}:6300 midnightntwrk/proof-server:9.0.2`);
    assert.equal(stub.count('personal_sign'), 0);
    assert.equal(stub.count('eth_signTypedData_v4'), 0);
    assert.deepEqual(relay.calls(), ['GET /status']);
  } finally {
    await o.close();
    await relay.close();
  }
});

test('the chain is read from UmbraDB alone, through the page\'s own origin: no indexer route, no WebSocket', async () => {
  const umbra = host.umbra!;
  const before = umbra.seen.length;
  const o = await openPage(host.url, StubWallet.random());
  try {
    const status = await o.page.evaluate(async () => {
      const read = await fetch('/umbradb/contracts/state?address=' + 'ab'.repeat(32));
      return { read: read.status, indexer: (await fetch('/indexer')).status, query: (await fetch('/indexer', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status };
    });
    assert.deepEqual(status, { read: 404, indexer: 404, query: 405 });
    assert.deepEqual(umbra.seen.slice(before).map((s) => `${s.method} ${s.path.split('?')[0]}`), ['GET /contracts/state']);
    assert.deepEqual(o.wsSent, []);
    const needles = secretNeedles();
    assert.equal(hits(needles, sentText(o)), 0, 'no mnemonic in what the browser sent');
    assert.equal(hits(needles, await dumpStorage(o.page)), 0, 'none in the browser storage');
  } finally {
    await o.close();
  }
});

test('an unknown account is refused before any signature: UmbraDB, asked through the host, knows no deploy of it', async () => {
  const umbra = host.umbra!;
  const before = umbra.seen.length;
  const stub = StubWallet.random();
  const o = await openPage(host.url, stub);
  try {
    await o.page.click('#restoreBox summary');
    await o.page.fill('#restoreAddr', 'ab'.repeat(32));
    await o.page.click('#restore');
    const out = await opOutcome(o.page);
    assert.equal(out.state, 'stopped');
    assert.match(out.error, /There is no contract at that address on preprod\. Nothing was signed\./);
    assert.deepEqual(umbra.seen.slice(before).map((s) => `${s.method} ${s.path}`), [`GET /contracts/deploy?address=0x${'ab'.repeat(32)}`]);
    assert.ok(o.requests.some((r) => new URL(r.url).pathname === '/umbradb/contracts/deploy'), 'the browser used the same-origin path');
    assert.equal(stub.count('personal_sign'), 0, 'no signature before the account is found');
  } finally {
    await o.close();
  }
});
