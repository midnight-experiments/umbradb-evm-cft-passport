// Reads a deployed Passport account with its device's software key, and sends nothing.
//
// In a process that knows only the account's address and the key: CustodyAccount.connect (midnight-js's
// findDeployedContract, which compares every local verifier key with the one on chain), then restoreEvmK256Device
// derives the device's blind again from the key (the two privacy-key signatures) and keeps it only if the account
// holds a live entry for it, and resolveEvmK256Counter finds that entry's use counter. Also reports the account's
// device count and maintenance authority.
//
// Bundled like deploy-account.ts. Arguments: JSON `{ umbradbUrl, passportDir, networkId, evmKeyFile, address }`. Prints
// one line `RESULT {json}`.

import { readFileSync } from 'node:fs';

import { CompiledContract } from '@midnight-ntwrk/compact-js';

import { CustodyAccount } from '../../../vendor/passport/src/wallet/account.js';
import { Contract } from '../../../vendor/passport/src/wallet/contract.js';
import {
  SoftwareEvmWallet,
  evmK256DeviceFinds,
  resolveEvmK256Counter,
  restoreEvmK256Device,
} from '../../../vendor/passport/src/wallet/signer-evm-k256.js';
import { makeWitnesses } from '../../../vendor/passport/src/wallet/witnesses.js';

import { memoryPrivateStateProvider } from '../helpers/memory-private-state.ts';
import { contractState, passportProviders, stack } from './stack.ts';

const args = JSON.parse(process.argv[2]!) as {
  umbradbUrl: string;
  passportDir: string;
  networkId: string;
  evmKeyFile: string;
  address: string;
};

const accountZk = `${args.passportDir}/contract/contracts/managed/account`;
const providers: any = await passportProviders({
  networkId: args.networkId,
  umbradbUrl: args.umbradbUrl,
  accountZk,
  privateStateProvider: memoryPrivateStateProvider(),
});
const compiledContract = CompiledContract.make('account', Contract).pipe(
  CompiledContract.withWitnesses(makeWitnesses()),
  CompiledContract.withCompiledFileAssets(accountZk),
);

const hex = readFileSync(args.evmKeyFile, 'utf8').trim();
if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('the key file does not hold 32 bytes of lower-case hex');
const wallet = new SoftwareEvmWallet(BigInt(`0x${hex}`));

const t0 = Date.now();
const account = await CustodyAccount.connect(providers, compiledContract, args.address);
const connectMs = Date.now() - t0;
const restored = await restoreEvmK256Device({ wallet, network: args.networkId, accountIndex: 0, finds: evmK256DeviceFinds(account) });
if (restored.ok !== true) {
  process.stdout.write(`RESULT ${JSON.stringify({ address: args.address, connectMs, restored })}\n`);
  process.exit(0);
}
const device = restored.value;
const counter = await resolveEvmK256Counter(account, device);
const l: any = await account.ledgerState();
const state: any = await contractState(providers, args.address);
const authority = state.maintenanceAuthority;

const result = {
  address: args.address,
  networkId: args.networkId,
  stack,
  connectMs,
  totalMs: Date.now() - t0,
  restored: { ok: true, source: restored.source },
  evmAddress: device.checksumAddress,
  useCounter: String(counter),
  ledger: {
    deviceCount: String(l.device_count),
    booted: Boolean(l.booted),
    authNonce: String(l.auth_nonce),
    deviceEpoch: String(l.device_epoch),
  },
  authority: {
    committee: authority.committee.length,
    threshold: Number(authority.threshold),
    counter: String(authority.counter),
  },
  operations: state.operations().length,
};
process.stdout.write(`RESULT ${JSON.stringify(result)}\n`);
process.exit(0);
