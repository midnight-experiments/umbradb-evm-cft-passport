// One Passport account on Preprod from a fresh software key, every transaction balanced and submitted by a running
// relay, then four checks:
//   1. UmbraDB stores all 15 transactions (14 deploy waves and the activation) as accepted;
//   2. the account holds exactly one device, the key's address, and its maintenance authority is retired;
//   3. the relay wallet's DUST fell by the fees its spends declared (the `vFee` of each DUST spend in the 15 included
//      transactions), allowing for the DUST its NIGHT generated meanwhile;
//   4. a read of the account with the same key, from a fresh process, finds that device and sends nothing.
// Writes `<TEST_WORK_DIR>/results.json` and prints one line per check. Exit 0 only when all four pass.
//
// Not part of any npm script: it spends Preprod DUST. Run it from page/ with Node 24:
//   node --disable-warning=ExperimentalWarning test/relay/preprod/passport-account.ts
// Settings (environment):
//   TEST_RELAY_URL, TEST_RELAY_TOKEN_FILE   the running relay (synced) and its bearer token
//   TEST_UMBRADB_URL                        a Preprod UmbraDB (mod-chain, core-tx-identifiers, mod-contracts)
//   TEST_USER_PROOF_SERVER                  the user's proof server (proves the activation circuit)
//   TEST_PASSPORT_DIR                       Passport built from passport-port/ (Compact 0.36.1), with its keys
//   TEST_WORK_DIR                           a new directory for this run: bundles, logs, results, the key file
//   TEST_NETWORK_ID                         default `preprod`
//   TEST_MAX_LOAD                           optional: each proof waits until the host's five-minute load average is
//                                           below this (a shared host); the waits are in the results
// The software key is written to `<TEST_WORK_DIR>/evm-key.hex` (mode 600) and never printed.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { passportBundle, runDriver } from '../helpers/driver.ts';
import { dust, storedTx } from '../helpers/umbradb.ts';

const e = process.env;
function need(name: string): string {
  const v = e[name]?.trim();
  if (!v) throw new Error(`${name} is required`);
  return v;
}

const relayUrl = need('TEST_RELAY_URL');
const token = e.TEST_RELAY_TOKEN_FILE ? readFileSync(e.TEST_RELAY_TOKEN_FILE, 'utf8').trim() : undefined;
const umbradbUrl = need('TEST_UMBRADB_URL').replace(/\/+$/, '');
const userProofServer = need('TEST_USER_PROOF_SERVER');
const passportDir = need('TEST_PASSPORT_DIR');
const work = need('TEST_WORK_DIR');
const networkId = e.TEST_NETWORK_ID?.trim() || 'preprod';
const maxLoad = e.TEST_MAX_LOAD?.trim() ? Number(e.TEST_MAX_LOAD) : undefined;
if (maxLoad !== undefined && !(maxLoad > 0)) throw new Error('TEST_MAX_LOAD must be a positive number');

// The drivers inherit the token through the environment, never on a command line.
if (token) process.env.RELAY_BEARER_TOKEN = token;

if (existsSync(path.join(work, 'results.json'))) throw new Error(`${work} already holds a run: use a new directory`);
mkdirSync(work, { recursive: true });
const keyFile = path.join(work, 'evm-key.hex');
if (existsSync(keyFile)) throw new Error('the key file exists already: a run starts from a fresh key');

const say = (msg: string) => process.stdout.write(`${new Date().toISOString()} ${msg}\n`);

async function relayStatus(): Promise<Record<string, any>> {
  const res = await fetch(`${relayUrl}/status`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  if (!res.ok) throw new Error(`relay /status answered ${res.status}`);
  return { at: new Date().toISOString(), ...((await res.json()) as Record<string, any>) };
}

/** Waits until the relay has nothing pending (its last DUST spend applied), then returns its status. */
async function relayIdle(timeoutMs = 180_000): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const s = await relayStatus();
    if (s.synced && s.pendingTransactions === 0 && s.coins?.dustPending === 0) return s;
    if (Date.now() > deadline) throw new Error('the relay did not become idle');
    await delay(3_000);
  }
}

const results: Record<string, any> = { networkId, startedAt: new Date().toISOString(), userProofServer, maxLoad: maxLoad ?? null };
const save = () => writeFileSync(path.join(work, 'results.json'), JSON.stringify(results, null, 2));

// Before: two readings 30 s apart tell whether the wallet's DUST sits at its cap or is still growing.
const before0 = await relayIdle(10_000);
await delay(30_000);
const before = await relayIdle(10_000);
const atCap = before.balances.dustSpecks === before0.balances.dustSpecks;
results.relayBefore = { at: before.at, dustSpecks: before.balances.dustSpecks, dustSpecks30sEarlier: before0.balances.dustSpecks, atCap, coins: before.coins, relay: before.relay, feePolicy: before.feePolicy ?? null };
say(`relay before: ${before.balances.dust} DUST (${atCap ? 'at its cap' : 'still growing'}), ${before.coins.dustAvailable} DUST coins`);

// Deploy.
const bundle = path.join(work, 'bundle');
const deployDriver = passportBundle(passportDir, 'passport/deploy-account.ts', bundle);
const readDriver = passportBundle(passportDir, 'passport/read-account.ts', bundle);
const deployLog = path.join(work, 'driver-deploy.log');
say('deploying: 14 waves and the activation, through the relay');
const runStarted = Date.now();
let deploy: any;
try {
  // Three hours: with TEST_MAX_LOAD the run pauses between transactions while the host stays loaded.
  deploy = await runDriver<any>(deployDriver, { relayUrl, umbradbUrl, userProofServer, passportDir, networkId, evmKeyFile: keyFile, maxLoad }, deployLog, 3 * 60 * 60_000);
} catch (err) {
  const line = readFileSync(deployLog, 'utf8').split('\n').find((l) => l.startsWith('PARTIAL '));
  results.partial = line ? JSON.parse(line.slice('PARTIAL '.length)) : null;
  results.error = err instanceof Error ? err.message : String(err);
  results.partialIndexed = [];
  for (const t of results.partial?.transactions ?? []) results.partialIndexed.push({ index: t.index, txId: t.txId, ...(await storedTx(umbradbUrl, t.txId).catch((x) => ({ error: String(x) }))) });
  results.relayAfter = await relayStatus().catch((x) => ({ error: String(x) }));
  save();
  say(`STOPPED in ${results.partial?.step ?? 'an unknown step'} after ${results.partial?.transactions?.length ?? '?'} accepted transactions: ${results.partial?.error ?? results.error}`);
  process.exit(1);
}
const deployWallMs = Date.now() - runStarted;
results.deploy = deploy;
save();
say(`deployed ${deploy.address} in ${(deploy.totalMs / 1000).toFixed(1)} s; ${deploy.transactions.length} transactions, ${deploy.refusals.length} refused attempts`);

// 1. Every transaction accepted.
const indexed: any[] = [];
for (const t of deploy.transactions) {
  const { hash, ...stored } = await storedTx(umbradbUrl, t.txId);
  indexed.push({ ...t, ...stored, includedAsBalanced: hash === t.txHash });
}
results.transactions = indexed.map((t) => ({ ...t, declaredFeeDust: dust(t.declaredFeeSpecks) }));
const lastAccept = indexed.reduce((m, t) => (t.blockTime > m ? t.blockTime : m), '');
results.wallTime = {
  driverMs: deploy.totalMs,
  deployMs: deploy.deployMs,
  activationMs: deploy.activationMs,
  firstBalanceStartedAt: deploy.transactions[0]?.balanceStartedAt,
  lastAcceptedBlockTime: lastAccept,
  runMs: deployWallMs,
};
const check1 = indexed.length === 15 && indexed.every((t) => t.outcome === 'success' && t.includedAsBalanced);
save();

// 2. One device, the key's address; the maintenance authority retired.
const check2 =
  deploy.onChain.deviceCount === '1' && deploy.onChain.deviceEntryAtCounter0 === true && deploy.onChain.authority.committee === 0;

// 3. The relay's DUST fell by the fees its spends declared. A DUST spend pays the fee it declares (`vFee`), which the
// relay sets to max(floor, m × the wallet SDK's estimate). A DUST coin generates linearly from its NIGHT while it is
// below its cap, so the drop at `after` is the declared fees less what was generated meanwhile: since the first spend
// when the wallet sat at its cap, else since the `before` reading. The rate is measured over the next minute, when
// nothing is spent. The tolerance allows 15 s of that rate (a spend is dated at the block of the relay's last Dust
// read, a little before the relay was asked), 1 % of the declared fees and half a DUST.
const declaredSpecks = indexed.reduce((s, t) => s + BigInt(t.declaredFeeSpecks), 0n);
const after = await relayIdle();
await delay(60_000);
const later = await relayStatus();
const tFirstSpend = Date.parse(deploy.transactions[0].balanceStartedAt);
const tBefore = Date.parse(before.at);
const tAfter = Date.parse(after.at);
const tLater = Date.parse(later.at);
const ratePerSecond = (dust(later.balances.dustSpecks) - dust(after.balances.dustSpecks)) / ((tLater - tAfter) / 1000);
const drop = dust(before.balances.dustSpecks) - dust(after.balances.dustSpecks);
const generatingFrom = atCap ? tFirstSpend : tBefore;
const regenerated = ratePerSecond * ((tAfter - generatingFrom) / 1000);
const implied = drop + regenerated;
const tolerance = 0.5 + 0.01 * dust(declaredSpecks) + ratePerSecond * 15;
results.dust = {
  atCapBefore: atCap,
  generatingFrom: new Date(generatingFrom).toISOString(),
  beforeDust: dust(before.balances.dustSpecks),
  afterDust: dust(after.balances.dustSpecks),
  laterDust: dust(later.balances.dustSpecks),
  after: after.at,
  later: later.at,
  dropDust: drop,
  regenerationRateDustPerSecond: ratePerSecond,
  regeneratedSinceFirstSpendDust: regenerated,
  impliedSpendDust: implied,
  declaredFeesDust: dust(declaredSpecks),
  feePolicy: before.feePolicy ?? null,
  toleranceDust: tolerance,
  relayCountersBefore: before.relay,
  relayCountersAfter: after.relay,
};
const submittedByRelay = after.relay.submitted - before.relay.submitted;
results.dust.submittedByRelay = submittedByRelay;
const check3 =
  Math.abs(implied - dust(declaredSpecks)) <= tolerance && submittedByRelay === 15 && indexed.every((t) => t.dustSpends >= 1);
save();

// 4. A read with the same key, from a fresh process.
const read = await runDriver<any>(readDriver, { umbradbUrl, passportDir, networkId, evmKeyFile: keyFile, address: deploy.address }, path.join(work, 'driver-read.log'));
results.read = read;
const check4 =
  read.restored?.ok === true &&
  read.evmAddress === deploy.evmAddress &&
  read.useCounter === '0' &&
  read.ledger?.deviceCount === '1' &&
  read.authority?.committee === 0;

results.checks = {
  allAccepted: check1,
  oneDeviceNoAuthority: check2,
  relayDustFellByDeclaredFees: check3,
  readWithSameKey: check4,
};
results.finishedAt = new Date().toISOString();
save();
for (const [name, ok] of Object.entries(results.checks)) say(`${ok ? 'PASS' : 'FAIL'} ${name}`);
process.exit(Object.values(results.checks).every(Boolean) ? 0 : 1);
