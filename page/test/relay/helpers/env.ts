// Where the relay suites run: a running midnight-relay (TEST_RELAY_URL) and the network it is on. The suites start no
// relay and no network; README.md in this folder says how to run both on a localnet. A suite skips itself when
// TEST_RELAY_URL is not set, or when the build it needs is missing.

import { mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

export interface RelayTarget {
  /** The running relay, synced, on `networkId`. */
  relayUrl: string;
  /** Its bearer token, when it requires one (TEST_RELAY_TOKEN_FILE). */
  token?: string;
  networkId: string;
  /** An UmbraDB of the same network, with mod-chain, core-tx-identifiers and mod-contracts. */
  umbradbUrl: string;
  /** The user's proof server: it proves every contract circuit. */
  userProofServer: string;
  /** Passport PR 188 built with passport-port/ (Compact 0.36.1), with its proving keys. */
  passportDir?: string;
  /** cft-client's build. */
  cftClientDir?: string;
  /** Where the suites write their bundles, logs and results. */
  workDir: string;
}

function need(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is required when TEST_RELAY_URL is set`);
  return v;
}

export function relayTarget(): RelayTarget | undefined {
  const e = process.env;
  const relayUrl = e.TEST_RELAY_URL?.trim().replace(/\/+$/, '');
  if (!relayUrl) return undefined;
  return {
    relayUrl,
    token: e.TEST_RELAY_TOKEN_FILE ? readFileSync(e.TEST_RELAY_TOKEN_FILE, 'utf8').trim() : undefined,
    networkId: e.TEST_NETWORK_ID?.trim() || 'undeployed',
    umbradbUrl: need('TEST_UMBRADB_URL').replace(/\/+$/, ''),
    userProofServer: need('TEST_USER_PROOF_SERVER'),
    passportDir: e.TEST_PASSPORT_DIR?.trim() || undefined,
    cftClientDir: e.TEST_CFT_CLIENT_DIR?.trim() || undefined,
    workDir: e.TEST_WORK_DIR?.trim() || path.join(tmpdir(), 'umbra-evm-relay-tests'),
  };
}

/** A new directory `<base>/<name>`. */
export function workDir(base: string, name: string): string {
  const d = path.join(base, name);
  mkdirSync(d, { recursive: true });
  return d;
}
