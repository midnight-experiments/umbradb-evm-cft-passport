// A CftToken deploy and register from cft-client (midnight-js 6.0.0, ledger-v9 1.0.2, Compact 0.37.0, the user's proof
// server), balanced and submitted by a running relay: both are accepted, each included transaction is the one the
// relay balanced, and its DUST spends declare at least its fee at the prices of its block. The relay's fee policy itself is
// midnight-relay's to test. Needs TEST_RELAY_URL and the rest of helpers/env.ts, and cft-client's build in
// TEST_CFT_CLIENT_DIR (README.md in this folder).

import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { bundleDriver, runDriver } from './helpers/driver.ts';
import { relayTarget, workDir } from './helpers/env.ts';
import { declaredIn, feeAt } from './helpers/fees.ts';
import { dust, parametersBefore, storedTx } from './helpers/umbradb.ts';

const env = relayTarget();
const cftClientDir = env?.cftClientDir ?? '';
const built = cftClientDir !== '' && existsSync(path.join(cftClientDir, 'contract', 'managed', 'keys', 'register.prover'));
const skip = env === undefined ? 'no TEST_RELAY_URL' : !built ? `no cft-client build in TEST_CFT_CLIENT_DIR (${cftClientDir || 'unset'})` : false;

interface DriverResult {
  address: string;
  account: string;
  userProofServer: string;
  deploy: { ms: number; txId: string; status: string };
  register: { ms: number; txId?: string; status?: string; refused?: string; cause?: string; balanced?: { txHash: string } | null };
  transactions: {
    index: number;
    unboundBytes: number;
    balanceMs: number;
    ttlLeftAfterBalanceMs: number;
    /** The relay's answer, base64. */
    finalized: string;
    submitMs: number;
    txId: string;
    txHash: string;
  }[];
}

describe('a cft-client (midnight-js 6.0.0, ledger-v9 1.0.2) contract through the relay', { skip }, () => {
  let run: string;
  let driver: string;
  const results: Record<string, unknown> = { startedAt: new Date().toISOString() };

  before(async () => {
    run = workDir(env!.workDir, `cft-${new Date().toISOString().replace(/[:.]/g, '')}`);
    driver = bundleDriver({
      entry: 'cft/deploy-token.ts',
      outDir: path.join(run, 'bundle'),
      // cft-client's configuration takes the network ids' names from the wallet SDK's umbrella package, which the page
      // does not have: they come from this one.
      alias: { '@cft': cftClientDir, '@midnightntwrk/wallet-sdk': '@midnightntwrk/wallet-sdk-abstractions' },
    });
  });

  after(() => {
    if (run) writeFileSync(path.join(run, 'results.json'), JSON.stringify(results, null, 2));
  });

  it('a CftToken deploy and its register call land through the relay', async () => {
    const r = await runDriver<DriverResult>(
      driver,
      {
        relayUrl: env!.relayUrl,
        token: env!.token,
        umbradbUrl: env!.umbradbUrl,
        userProofServer: env!.userProofServer,
        cftClientDir,
        networkId: env!.networkId,
      },
      path.join(run, 'driver.log'),
    );
    results.driver = { ...r, transactions: undefined };
    assert.match(r.deploy.status, /SucceedEntirely/);
    assert.equal(r.register.refused, undefined, `the register call was refused: ${r.register.cause ?? r.register.refused}`);
    assert.match(r.register.status ?? '', /SucceedEntirely/);
    assert.equal(r.transactions.length, 2);
    const indexed = [];
    for (const t of r.transactions) {
      const { finalized, ...record } = t;
      const bytes = new Uint8Array(Buffer.from(finalized, 'base64'));
      const x = await storedTx(env!.umbradbUrl, t.txId);
      const declared = declaredIn(bytes);
      assert.equal(x.outcome, 'success');
      assert.equal(x.hash, declared.hash, 'the transaction balanced is the one included');
      assert.equal(t.txHash, declared.hash, 'the relay names the transaction it answers');
      assert.ok(declared.specks > 0n, 'the relay added a DUST spend');
      const fee = feeAt(bytes, await parametersBefore(env!.umbradbUrl, x.height));
      assert.ok(fee <= declared.specks, 'the fee at the block\'s prices is at most the fee declared');
      indexed.push({ ...record, finalizedBytes: bytes.length, feeDust: dust(fee), declaredFeeDust: dust(declared.specks), height: x.height });
    }
    results.indexed = indexed;
  });
});
