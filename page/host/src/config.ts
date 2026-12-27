// The page host's settings, from the environment; none is a secret. The page's settings (PAGE_HOST_PROOF_SERVER,
// PAGE_HOST_RELAY, PAGE_HOST_NETWORK) are the site's values for the page, which it uses unless the user changes them.
// PAGE_HOST_UMBRADB_URL is the UmbraDB the host forwards the page's reads to: all the page knows of the chain comes
// from it. PAGE_HOST_TEE_* name an UmbraDB in a Veritee TEE instead: the page verifies its attestation and reaches it
// over the attested channel, and the host only relays (those hosts answer no browser origin). The two are exclusive, so
// the page never falls back from the attested UmbraDB to an unattested one. One of them is required.
// The attested channel does not carry the routes of the coin commitment tree (`/shielded`), which a withdrawal reads
// its coin's Merkle path from: PAGE_HOST_UMBRADB_PATHS_URL names a plain UmbraDB of the same network for those alone.
// They are public data, the page checks what they answer, and no key goes to them.

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

export interface HostConfig {
  /** A loopback address: 127.0.0.0/8 or ::1. */
  address: string;
  /**
   * The public origin a TLS reverse proxy serves the page at (`https://<name>`), whose `Host` and `Origin` the host
   * accepts besides its own loopback ones; unset when the page is reached on loopback only.
   */
  publicOrigin: URL | undefined;
  /** 0 picks a free port. */
  port: number;
  /** The built page (Vite's `dist/`). */
  distDir: string;
  /** `<passport build>/contract/contracts/managed/account`: keys, zkir, compiler. */
  circuitDir: string;
  /** `<UmbraCft build>/contract/managed`: keys, zkir, compiler; unset when the host serves no token build. */
  cftCircuitDir: string | undefined;
  /** UmbraDB's base URL (its `/holdings` and `/evm-rpc` routes are under it), without a trailing slash; unset when none is forwarded to. */
  umbradbUrl: URL | undefined;
  /** The UmbraDB whose `/shielded` routes are forwarded: `umbradbUrl`, or the one named beside an UmbraDB in a TEE. */
  umbradbPathsUrl: URL;
  /** An UmbraDB in a Veritee TEE, reached over its attested channel; unset when none is set. */
  tee: TeeConfig | undefined;
  /** The site's values for the page's settings, as `GET /host/config` gives them: only those set. */
  pageSettings: PageSettings;
}

/**
 * An attested UmbraDB: where its attestation server and its Warden are, and the registration the Warden checks the
 * attestation against (which must belong to the application id). The Warden reads the registry; the host reads none.
 */
export interface TeeConfig {
  /** `https://attestation.<domain>`: serves `/attestation.json` and the AKX channel under `/tee_attestation`. */
  attestationUrl: URL;
  /** The Warden the deployment is registered with; the page asks its `/dapps/verify_attestation`. */
  wardenUrl: URL;
  /** 64 hex: SHA-256 of the deployment's temenos_app_key. */
  applicationId: string;
  /** 64 hex: the deployment's registration (the Warden's `dapp_id`); each deployment has its own. */
  registrationId: string;
  /**
   * The registration as the public registry's explorer (veritee.io) keys it: `staging:<id>` for a registration in the
   * staging registry, the bare id for one in production. PAGE_HOST_TEE_REGISTRATION_ID gives it in this form.
   */
  registryKey: string;
}

/** The site's values for the page's settings: only those set. */
export interface PageSettings {
  proofServer?: string;
  relayUrl?: string;
  networkId?: string;
}

type Env = Record<string, string | undefined>;

const PAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export function isLoopback(address: string): boolean {
  return address === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(address);
}

function upstreamUrl(name: string, value: string, protocols: string[]): URL {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new ConfigError(`${name} is not a URL`);
  }
  if (!protocols.includes(u.protocol)) throw new ConfigError(`${name} must be a ${protocols.join(' or ')} URL`);
  if (u.username || u.password || u.hash) throw new ConfigError(`${name} must not carry credentials or a fragment`);
  return u;
}

/** An http or https URL with no credentials, query or fragment, without trailing slashes (as the page saves it). */
function pageUrl(name: string, value: string): string {
  const v = value.replace(/\/+$/, '');
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new ConfigError(`${name} is not a URL`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ConfigError(`${name} must be an http or https URL`);
  if (u.username || u.password || u.search || u.hash) throw new ConfigError(`${name} must not carry credentials, a query or a fragment`);
  return v;
}

const NO_INDEXER = 'the page reads the chain from UmbraDB alone';
/** Settings of earlier versions: their new name, or why there is none. */
const OLD_SETTINGS: Record<string, { now: string } | { gone: string }> = {
  PAGE_HOST_TEST_PROOF_SERVER: { now: 'PAGE_HOST_PROOF_SERVER' },
  PAGE_HOST_TEST_RELAY: { now: 'PAGE_HOST_RELAY' },
  PAGE_HOST_TEST_NETWORK: { now: 'PAGE_HOST_NETWORK' },
  PAGE_HOST_TEST_UMBRA: { gone: 'the page has no mock UmbraDB' },
  PAGE_HOST_INDEXER_HTTP: { gone: NO_INDEXER },
  PAGE_HOST_INDEXER_WS: { gone: NO_INDEXER },
  PAGE_HOST_BLOCKFROST_PROJECT_ID: { gone: NO_INDEXER },
  PAGE_HOST_SECRETS_ENV_FILE: { gone: 'the host has no secret to read' },
};

/** Stops a host started with a setting that would do nothing. */
function refuseOldSettings(env: Env): void {
  for (const [name, old] of Object.entries(OLD_SETTINGS)) {
    if (env[name]?.trim()) throw new ConfigError('now' in old ? `${name} is now ${old.now}` : `${name} is no longer used: ${old.gone}`);
  }
}

/** PAGE_HOST_PROOF_SERVER, PAGE_HOST_RELAY, PAGE_HOST_NETWORK: each optional; a bad value stops the host with its name. */
function loadPageSettings(env: Env): PageSettings {
  const values: PageSettings = {};
  const urls = [['PAGE_HOST_PROOF_SERVER', 'proofServer'], ['PAGE_HOST_RELAY', 'relayUrl']] as const;
  for (const [name, key] of urls) {
    const value = env[name]?.trim();
    if (value) values[key] = pageUrl(name, value);
  }
  const network = env.PAGE_HOST_NETWORK?.trim();
  if (network) {
    if (!/^[a-z0-9-]{1,32}$/.test(network)) throw new ConfigError('PAGE_HOST_NETWORK must be 1 to 32 lower-case letters, digits or "-"');
    values.networkId = network;
  }
  return values;
}

const TEE_URLS = [
  ['PAGE_HOST_TEE_ATTESTATION_URL', 'attestationUrl'],
  ['PAGE_HOST_TEE_WARDEN_URL', 'wardenUrl'],
] as const;
const TEE_NAMES = [...TEE_URLS.map(([n]) => n), 'PAGE_HOST_TEE_APPLICATION_ID', 'PAGE_HOST_TEE_REGISTRATION_ID'];

/** 64 hex, lower case, from a value that may start with 0x. */
const hex64 = (name: string, value: string): string => {
  const v = value.replace(/^0x/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(v)) throw new ConfigError(`${name} must be 64 hex digits`);
  return v;
};

/**
 * PAGE_HOST_TEE_*: none set, or all of them; the URLs https (http on loopback) without a query, the application id 64
 * hex, and the registration id 64 hex, after `staging:` for a registration in the staging registry.
 */
function loadTee(env: Env): TeeConfig | undefined {
  const names = TEE_NAMES;
  const set = names.filter((n) => env[n]?.trim());
  if (set.length === 0) return undefined;
  const missing = names.filter((n) => !set.includes(n));
  if (missing.length > 0) throw new ConfigError(`An attested UmbraDB needs all of ${names.join(', ')}; missing ${missing.join(', ')}`);
  const tee: Partial<Record<string, unknown>> = {};
  for (const [name, key] of TEE_URLS) {
    const u = upstreamUrl(name, env[name]!.trim().replace(/\/+$/, ''), ['https:', 'http:']);
    if (u.protocol === 'http:' && !isLoopback(u.hostname) && u.hostname !== 'localhost') throw new ConfigError(`${name} must be an https URL (http only on loopback, for a local test)`);
    if (u.search) throw new ConfigError(`${name} must not carry a query`);
    tee[key] = u;
  }
  if ((tee.attestationUrl as URL).pathname !== '/') throw new ConfigError('PAGE_HOST_TEE_ATTESTATION_URL must be the attestation host alone, as https://attestation.<domain>');
  tee.applicationId = hex64('PAGE_HOST_TEE_APPLICATION_ID', env.PAGE_HOST_TEE_APPLICATION_ID!.trim());
  const reg = env.PAGE_HOST_TEE_REGISTRATION_ID!.trim();
  const staging = /^staging:/i.test(reg);
  tee.registrationId = hex64('PAGE_HOST_TEE_REGISTRATION_ID', staging ? reg.slice('staging:'.length) : reg);
  tee.registryKey = `${staging ? 'staging:' : ''}${tee.registrationId}`;
  return tee as unknown as TeeConfig;
}

/** PAGE_HOST_PUBLIC_ORIGIN: an https origin (http only on loopback, for a local test), with no path, query or credentials. */
function loadPublicOrigin(env: Env): URL | undefined {
  const text = env.PAGE_HOST_PUBLIC_ORIGIN?.trim().replace(/\/+$/, '');
  if (!text) return undefined;
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    throw new ConfigError('PAGE_HOST_PUBLIC_ORIGIN is not a URL');
  }
  const local = isLoopback(u.hostname) || u.hostname === 'localhost';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) {
    throw new ConfigError('PAGE_HOST_PUBLIC_ORIGIN must be an https origin (http only on loopback, for a local test)');
  }
  if (u.pathname !== '/' || u.search || u.hash || u.username || u.password) {
    throw new ConfigError('PAGE_HOST_PUBLIC_ORIGIN must be an origin alone, as https://<name>, with no path, query or credentials');
  }
  return u;
}

/** An UmbraDB's base URL, without a trailing slash or a query; undefined when `name` is not set. */
function loadUmbradbUrl(env: Env, name: string): URL | undefined {
  const text = env[name]?.trim();
  if (!text) return undefined;
  const u = upstreamUrl(name, text.replace(/\/+$/, ''), ['http:', 'https:']);
  if (u.search) throw new ConfigError(`${name} must not carry a query`);
  return u;
}

export function loadConfig(env: Env = process.env): HostConfig {
  refuseOldSettings(env);
  const address = env.PAGE_HOST_ADDRESS?.trim() || '127.0.0.1';
  if (!isLoopback(address)) throw new ConfigError('PAGE_HOST_ADDRESS must be a loopback address (127.x.x.x or ::1)');
  const publicOrigin = loadPublicOrigin(env);

  const portText = env.PAGE_HOST_PORT?.trim() || '8080';
  if (!/^\d+$/.test(portText) || Number(portText) > 65535) throw new ConfigError('PAGE_HOST_PORT must be a port number');

  const passportDir = env.PASSPORT_DIR?.trim();
  if (!passportDir) throw new ConfigError('PASSPORT_DIR is required: the Passport build whose circuit files the page uses');
  const circuitDir = join(resolve(passportDir), 'contract', 'contracts', 'managed', 'account');
  const cftDir = env.CFT_DIR?.trim();
  const cftCircuitDir = cftDir ? join(resolve(cftDir), 'contract', 'managed') : undefined;

  const umbradbUrl = loadUmbradbUrl(env, 'PAGE_HOST_UMBRADB_URL');
  const pathsUrl = loadUmbradbUrl(env, 'PAGE_HOST_UMBRADB_PATHS_URL');
  const tee = loadTee(env);
  if (tee && umbradbUrl) throw new ConfigError('Set PAGE_HOST_UMBRADB_URL or PAGE_HOST_TEE_*, not both: the page reaches one UmbraDB');
  if (!tee && !umbradbUrl) {
    throw new ConfigError('An UmbraDB is required: set PAGE_HOST_UMBRADB_URL, or PAGE_HOST_TEE_* for one in a TEE. The page reads the chain from it');
  }
  if (umbradbUrl && pathsUrl) throw new ConfigError('PAGE_HOST_UMBRADB_PATHS_URL goes with PAGE_HOST_TEE_* only: PAGE_HOST_UMBRADB_URL serves the Merkle paths too');
  const umbradbPathsUrl = umbradbUrl ?? pathsUrl;
  if (!umbradbPathsUrl) {
    throw new ConfigError('With PAGE_HOST_TEE_*, set PAGE_HOST_UMBRADB_PATHS_URL too: a plain UmbraDB of the same network, for the Merkle path of a coin to withdraw, which the attested channel does not carry');
  }

  return {
    address,
    publicOrigin,
    port: Number(portText),
    distDir: resolve(env.PAGE_HOST_DIST?.trim() || join(PAGE_DIR, 'dist')),
    circuitDir,
    cftCircuitDir,
    umbradbUrl,
    umbradbPathsUrl,
    tee,
    pageSettings: loadPageSettings(env),
  };
}
