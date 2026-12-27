// The page's host: serves the built page and the circuit files of the Passport account and of the UmbraCft token contract,
// and forwards the page's reads to UmbraDB. Loopback only, no runtime dependency, no secret.
//
//   GET  /, /assets/…                   the built page (dist/)
//   GET  /zk/account/keys/<id>.prover   circuit files for midnight-js's FetchZkConfigProvider; also
//        /zk/account/keys/<id>.verifier, /zk/account/zkir/<id>.bzkir and the integrity manifest
//        /zk/account/compiler/contract-manifest.json, /zk/account/compiler/contract-info.json
//   GET  /zk/cft/…                      the same files of the UmbraCft build (CFT_DIR); 404 without one
//   GET  /umbradb/holdings/sources, POST /umbradb/holdings/sessions/open, /umbradb/holdings (the holdings read,
//        no trailing slash), /umbradb/holdings/sessions/close, POST /umbradb/evm-rpc/bind, /umbradb/evm-rpc/tokens
//                                       -> the same paths under PAGE_HOST_UMBRADB_URL; 404 without one. The bodies carry
//                                       credentials and session tokens: they are forwarded, never logged. The wallet
//                                       calls UmbraDB's JSON-RPC (/evm-rpc/rpc/<token>) itself, not through this host
//   GET  /umbradb/contracts/deploy, /state, /states, /umbradb/chain/head, /block, /blocks, /transaction, /parameters
//        (the page's and midnight-js's chain reads)
//                                       -> the same paths and query under PAGE_HOST_UMBRADB_URL; the query is not logged
//   GET  /umbradb/shielded/manifest, /umbradb/shielded/<height>/file/paths, …/masks/paths/<table>/<block>,
//   POST /umbradb/shielded/<height>/query/paths (a private read: the bytes do not say what is read)
//                                       -> the same paths under PAGE_HOST_UMBRADB_URL, or beside an attested UmbraDB
//                                       under PAGE_HOST_UMBRADB_PATHS_URL: the Merkle path of a coin to withdraw
//   GET  /tee/attestation/attestation.json, /tee/attestation/tee_attestation/enclave-key,
//   POST /tee/attestation/tee_attestation/session, …/session/complete, …/proxy
//                                       -> the same paths on PAGE_HOST_TEE_ATTESTATION_URL; 404 without one
//   POST /tee/warden/dapps/verify_attestation -> the same path on PAGE_HOST_TEE_WARDEN_URL
//                                       The page verifies the attestation itself and the channel is end-to-end
//                                       encrypted to the attested enclave key: the host relays bytes it cannot read
//                                       or forge, as those hosts answer no browser origin. Only route and status are
//                                       logged.
//   GET  /host/status                   request counts, and the attested UmbraDB's settings (umbradbTee)
//   GET  /host/config                   the site's values for the page's settings (PAGE_HOST_PROOF_SERVER,
//                                       PAGE_HOST_RELAY, PAGE_HOST_NETWORK): a JSON object of those set, `{}` for none
//
// The UmbraDB routes answer only same-origin browser requests (an Origin header, when present, must be the host's own);
// the Host header must name the host (no DNS rebinding). Behind a TLS reverse proxy, PAGE_HOST_PUBLIC_ORIGIN names the
// public origin: its Host and Origin are the host's own too.

import { createReadStream, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, sep } from 'node:path';
import type { HostConfig } from './config.ts';

export interface HostCounts {
  umbradb: number;
  umbradbFailed: number;
  tee: number;
  teeFailed: number;
  zkFiles: number;
  zkBytes: number;
  pageFiles: number;
  refused: number;
}

export interface PageHost {
  server: Server;
  counts: HostCounts;
  /** `http://<address>:<port>` once listening. */
  origin(): string;
  close(): Promise<void>;
}

const MAX_BODY = 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 60_000;
/** UmbraDB's six forwarded routes, by area: the holdings read is the area's root, `/holdings`. The RPC route is not one. */
const UMBRADB_ROUTE = /^\/umbradb(\/(?:holdings(?:\/(?:sources|sessions\/open|sessions\/close))?|evm-rpc\/(?:bind|tokens)))$/;
/** UmbraDB's public chain routes the page and midnight-js's provider read (GET, with a query). */
const UMBRADB_CHAIN_ROUTE = /^\/umbradb(\/(?:contracts\/(?:deploy|states?)|chain\/(?:head|blocks?|transaction|parameters)))$/;
/** UmbraDB's routes for the Merkle paths of the coin commitment tree: public files (GET), and the private read (POST). */
const UMBRADB_PATHS_ROUTE = /^\/umbradb(\/shielded\/(?:manifest|\d{1,15}\/(?:file\/paths|masks\/paths\/\d{1,6}\/\d{1,6}|(query)\/paths)))$/;
/** The headers of a request UmbraDB is given, and those of its answer the page is given, besides the content type. */
const REQUEST_HEADERS = ['accept', 'range', 'if-match'] as const;
const ANSWER_HEADERS = [
  'etag', 'content-range', 'retry-after',
  'x-umbra-block-height', 'x-umbra-block-hash', 'x-umbra-block-version',
  'x-umbra-state-height', 'x-umbra-state-hash', 'x-umbra-state-version',
] as const;
const MAX_QUERY = 2048;
/** The relayed TEE routes: which upstream, the path on it, and its method. */
const TEE_ROUTES: Record<string, { upstream: 'attestationUrl' | 'wardenUrl'; path: string; method: 'GET' | 'POST' }> = {
  '/tee/attestation/attestation.json': { upstream: 'attestationUrl', path: '/attestation.json', method: 'GET' },
  '/tee/attestation/tee_attestation/enclave-key': { upstream: 'attestationUrl', path: '/tee_attestation/enclave-key', method: 'GET' },
  '/tee/attestation/tee_attestation/session': { upstream: 'attestationUrl', path: '/tee_attestation/session', method: 'POST' },
  '/tee/attestation/tee_attestation/session/complete': { upstream: 'attestationUrl', path: '/tee_attestation/session/complete', method: 'POST' },
  '/tee/attestation/tee_attestation/proxy': { upstream: 'attestationUrl', path: '/tee_attestation/proxy', method: 'POST' },
  '/tee/warden/dapps/verify_attestation': { upstream: 'wardenUrl', path: '/dapps/verify_attestation', method: 'POST' },
};
const CIRCUIT_FILE = /^\/zk\/(account|cft)\/(keys\/[A-Za-z0-9_]+\.(?:prover|verifier)|zkir\/[A-Za-z0-9_]+\.bzkir|compiler\/contract-(?:manifest|info)\.json)$/;
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
};
const COMMON_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
};

export type HostLog = (line: string) => void;

export function createPageHost(config: HostConfig, log: HostLog = (l) => console.log(l)): PageHost {
  const counts: HostCounts = { umbradb: 0, umbradbFailed: 0, tee: 0, teeFailed: 0, zkFiles: 0, zkBytes: 0, pageFiles: 0, refused: 0 };
  const startedAt = new Date().toISOString();

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) answer(res, 500, 'internal error');
      else res.destroy();
    });
  });

  function port(): number {
    return (server.address() as AddressInfo).port;
  }

  function origin(): string {
    const a = config.address.includes(':') ? `[${config.address}]` : config.address;
    return `http://${a}:${port()}`;
  }

  /** The Host header names this host: by its address, as localhost, or as its public name behind the proxy. */
  function hostAllowed(req: IncomingMessage): boolean {
    const host = req.headers.host;
    if (!host) return false;
    const p = port();
    const a = config.address.includes(':') ? `[${config.address}]` : config.address;
    return host === `${a}:${p}` || host === `localhost:${p}` || host === config.publicOrigin?.host;
  }

  /**
   * No Origin header (not a browser page), or the host's own origin: `http://` with its loopback Host, or the public
   * origin with the public Host.
   */
  function originAllowed(req: IncomingMessage): boolean {
    const o = req.headers.origin;
    if (o === undefined) return true;
    if (config.publicOrigin && req.headers.host === config.publicOrigin.host) return o === config.publicOrigin.origin;
    return o === `http://${req.headers.host}`;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!hostAllowed(req)) return refuse(res, 421, 'unknown host');
    const url = new URL(req.url ?? '/', 'http://host.invalid');
    if (url.pathname.startsWith('/umbradb/')) return forwardUmbradb(req, res, url);
    if (url.pathname.startsWith('/tee/')) return relayTee(req, res, url);
    if (url.pathname === '/host/status') {
      return answer(res, 200, JSON.stringify({
        startedAt,
        umbradbUpstream: config.umbradbUrl ? config.umbradbUrl.origin + config.umbradbUrl.pathname : null,
        umbradbTee: config.tee
          ? {
            attestationUrl: config.tee.attestationUrl.origin,
            wardenUrl: config.tee.wardenUrl.href.replace(/\/$/, ''),
            applicationId: config.tee.applicationId,
            registrationId: config.tee.registrationId,
            registryKey: config.tee.registryKey,
          }
          : null,
        counts,
      }), 'application/json');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return refuse(res, 405, 'method not allowed');
    if (url.pathname === '/host/config') return answer(res, 200, JSON.stringify(config.pageSettings), 'application/json');
    if (url.pathname.startsWith('/zk/')) {
      const m = CIRCUIT_FILE.exec(url.pathname);
      const dir = m?.[1] === 'cft' ? config.cftCircuitDir : config.circuitDir;
      if (!m || !dir) return refuse(res, 404, 'not found');
      const sent = sendFile(req, res, join(dir, m[2]!), 'application/octet-stream', 'public, max-age=3600');
      if (sent >= 0) {
        counts.zkFiles++;
        counts.zkBytes += sent;
      }
      return;
    }
    let path: string;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      return refuse(res, 400, 'bad path');
    }
    if (path.includes('\0') || path.split('/').includes('..')) return refuse(res, 400, 'bad path');
    if (path === '/') path = '/index.html';
    const file = normalize(join(config.distDir, path));
    if (!file.startsWith(config.distDir + sep)) return refuse(res, 400, 'bad path');
    const type = TYPES[extname(file)] ?? 'application/octet-stream';
    if (sendFile(req, res, file, type, path === '/index.html' ? 'no-cache' : 'public, max-age=300') >= 0) counts.pageFiles++;
  }

  /** Streams a regular file; returns its size, or -1 after answering 404. */
  function sendFile(req: IncomingMessage, res: ServerResponse, file: string, type: string, cache: string): number {
    let size: number;
    try {
      const st = statSync(file);
      if (!st.isFile()) throw new Error('not a file');
      size = st.size;
    } catch {
      refuse(res, 404, 'not found');
      return -1;
    }
    res.writeHead(200, { ...COMMON_HEADERS, 'content-type': type, 'content-length': size, 'cache-control': cache });
    if (req.method === 'HEAD') {
      res.end();
    } else {
      createReadStream(file).on('error', () => res.destroy()).pipe(res);
    }
    return size;
  }

  /**
   * One of UmbraDB's holdings routes, forwarded with its JSON body; one of its chain routes, forwarded with its query;
   * or one of its Merkle path routes, with its query and the private read's bytes. Only the method, route and status are
   * logged.
   */
  async function forwardUmbradb(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const chain = UMBRADB_CHAIN_ROUTE.exec(url.pathname);
    const paths = UMBRADB_PATHS_ROUTE.exec(url.pathname);
    const m = chain ?? paths ?? UMBRADB_ROUTE.exec(url.pathname);
    const base = paths ? config.umbradbPathsUrl : config.umbradbUrl;
    if (!m || !base) return refuse(res, 404, base ? 'not found' : 'no UmbraDB is set on this host (PAGE_HOST_UMBRADB_URL)');
    if (!originAllowed(req)) return refuse(res, 403, 'cross-origin UmbraDB requests are refused');
    const route = m[1]!;
    const isPrivateRead = paths?.[2] !== undefined;
    const method = isPrivateRead || !(chain || paths || route.endsWith('/sources')) ? 'POST' : 'GET';
    if (req.method !== method) return refuse(res, 405, 'method not allowed');
    if (url.search.length > MAX_QUERY) return refuse(res, 414, 'query too long');
    const type = isPrivateRead ? 'application/octet-stream' : 'application/json';
    let body: Buffer | undefined;
    if (method === 'POST') {
      if ((req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase() !== type) return refuse(res, 415, `UmbraDB takes ${type} here`);
      body = await readBody(req);
      if (!body) return refuse(res, 413, 'request too large');
    }
    counts.umbradb++;
    const started = Date.now();
    let upstream: Response;
    let bytes: Buffer;
    try {
      upstream = await fetch(`${base.href.replace(/\/$/, '')}${route}${chain || paths ? url.search : ''}`, {
        method,
        headers: { accept: '*/*', ...picked(REQUEST_HEADERS, (name) => req.headers[name]), ...(body ? { 'content-type': type } : {}) },
        body: body === undefined ? undefined : new Uint8Array(body),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        redirect: 'error',
      });
      bytes = Buffer.from(await upstream.arrayBuffer());
    } catch {
      counts.umbradbFailed++;
      log(`umbradb ${method} ${route} failed after ${Date.now() - started} ms`);
      return answer(res, 502, JSON.stringify({ error: { code: 'upstream', message: 'UmbraDB did not answer' } }), 'application/json');
    }
    if (!upstream.ok) counts.umbradbFailed++;
    log(`umbradb ${method} ${route} ${upstream.status} ${Date.now() - started} ms`);
    answer(res, upstream.status, bytes, upstream.headers.get('content-type') ?? 'application/json', picked(ANSWER_HEADERS, (name) => upstream.headers.get(name)));
  }

  /** One of the attested UmbraDB's routes, relayed as it is; only the route and status are logged. */
  async function relayTee(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const route = TEE_ROUTES[url.pathname];
    if (!route || !config.tee) return refuse(res, 404, config.tee ? 'not found' : 'no attested UmbraDB is set on this host (PAGE_HOST_TEE_*)');
    if (!originAllowed(req)) return refuse(res, 403, 'cross-origin TEE requests are refused');
    if (req.method !== route.method) return refuse(res, 405, 'method not allowed');
    if (url.search) return refuse(res, 400, 'no query is relayed');
    let body: Buffer | undefined;
    if (route.method === 'POST') {
      if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return refuse(res, 415, 'the TEE routes take application/json');
      body = await readBody(req);
      if (!body) return refuse(res, 413, 'request too large');
    }
    counts.tee++;
    const started = Date.now();
    const target = `${config.tee[route.upstream].href.replace(/\/$/, '')}${route.path}`;
    let upstream: Response;
    try {
      upstream = await fetch(target, {
        method: route.method,
        headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body === undefined ? undefined : new Uint8Array(body),
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        redirect: 'error',
      });
    } catch {
      counts.teeFailed++;
      log(`tee ${route.method} ${url.pathname} failed after ${Date.now() - started} ms`);
      return answer(res, 502, JSON.stringify({ error: 'the upstream did not answer' }), 'application/json');
    }
    if (!upstream.ok) counts.teeFailed++;
    log(`tee ${route.method} ${url.pathname} ${upstream.status} ${Date.now() - started} ms`);
    answer(res, upstream.status, Buffer.from(await upstream.arrayBuffer()), upstream.headers.get('content-type') ?? 'application/json');
  }

  function refuse(res: ServerResponse, status: number, message: string): void {
    counts.refused++;
    answer(res, status, message);
  }

  return {
    server,
    counts,
    origin,
    close: () => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

/** The headers of `names` that have a value. */
function picked(names: readonly string[], value: (name: string) => string | string[] | null | undefined): Record<string, string> {
  return Object.fromEntries(names.flatMap((name) => {
    const v = value(name);
    return typeof v === 'string' ? [[name, v]] : [];
  }));
}

function answer(res: ServerResponse, status: number, body: string | Buffer, type = 'text/plain; charset=utf-8', headers: Record<string, string> = {}): void {
  res.writeHead(status, { ...headers, ...COMMON_HEADERS, 'content-type': type, 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        resolve(undefined);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function listen(host: PageHost, config: HostConfig): Promise<void> {
  return new Promise((resolve, reject) => {
    host.server.once('error', reject);
    host.server.listen(config.port, config.address, () => {
      host.server.removeListener('error', reject);
      resolve();
    });
  });
}
