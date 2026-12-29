// The Merkle path of a coin the Passport account holds, read from UmbraDB when the coin is about to be spent.
//
// UmbraDB cuts the coin commitment tree into groups of 256 positions (`/shielded`): the roots of all groups are public
// files every client reads alike, and a group's 256 commitments are read privately (IPIR+SP): the request does not
// tell UmbraDB, or the page's host that forwards it, which group was asked for. The path is computed here from both.
//
// Nothing of the answer is trusted: the group must hold the coin's own commitment at its index and hash to the group's
// root, and the path must lead to the tree's root. A root of another chain, or a made-up one, is refused by the
// network when the withdrawal is submitted: a wrong answer can stop a withdrawal, never redirect one.

import * as ledger from '@midnightntwrk/ledger-v9';
import { logCall } from './log.ts';
import {
  blockMasksBytes,
  callLimits,
  compileChecked,
  createMeter,
  defaultTiming,
  GROUP_SIZE,
  HttpClient,
  instantiateIpirClient,
  IPIR_SP_1,
  isHeightBusy,
  isHeightLost,
  ledgerTreeHash,
  masksAt,
  merklePath,
  NODE_BYTES,
  parseManifest,
  PassReads,
  readFileRange,
  readFileTail,
  readRecords,
  type AreaClient,
  type Manifest,
  type PrivateClientContext,
} from './umbradb-sync.ts';
import type { CoinPath } from './zswap-state.ts';

/** Where paths are read from. */
export interface PathSource {
  /** UmbraDB's base URL, without a trailing slash; `/shielded` is under it. */
  baseUrl: string;
  /** The hash of the chain's block 0, hex without `0x`: a tree of another chain is refused. */
  genesis: string;
  /** The bytes of the package's private-read client (`ipir-sp-client.wasm`); their SHA-256 is checked. */
  wasm(): Promise<Uint8Array>;
  fetch?: typeof fetch;
}

/** The coin whose path is read: hex, no prefix. */
export interface OwnedCoin {
  position: number;
  commitment: string;
  contract: string;
}

/** A path is read within a second or two; a server that has not reached the coin's block is asked again until then. */
const TIMEOUT_MS = 90_000;
/** Newer heights taken when UmbraDB lets go of one while it is read, or has no room to prepare it again. */
const TRIES = 3;
const MANIFEST_BYTES = 4 * 1024 * 1024;

const fromHex = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const equal = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** UmbraDB's `/shielded` routes, as the package's reads call them. */
function shieldedArea(http: HttpClient, genesis: string): AreaClient {
  const manifest = async (path: string, signal?: AbortSignal): Promise<Manifest> => {
    const { body } = await http.send({ path, tells: 'nothing', maxBytes: MANIFEST_BYTES, signal });
    return parseManifest('mod-shielded', new TextDecoder().decode(body));
  };
  const file = (name: string, height: number, signal?: AbortSignal) => ({ path: `/shielded/${height}/file/${name}`, signal });
  const tells = 'a private pass was made, and its height';
  return {
    area: 'shielded',
    latestManifest: (o) => manifest('/shielded/manifest', o?.signal),
    manifestAt: (height, o) => manifest(`/shielded/${height}/manifest`, o?.signal),
    fileTail: (name, height, from, o) => readFileTail(http, file(name, height, o?.signal), height, from),
    fileRange: (name, height, start, end, etag, o) => readFileRange(http, file(name, height, o?.signal), start, end, etag),
    async masks(name, height, table, block, o) {
      const size = blockMasksBytes(IPIR_SP_1);
      const { body } = await http.send({ path: `/shielded/${height}/masks/${name}/${table}/${block}`, query: { genesis }, tells, maxBytes: size, signal: o?.signal });
      if (body.length !== size) throw new Error(`UmbraDB's masks of ${name} have ${body.length} bytes, not ${size}`);
      return body;
    },
    async query(name, height, body, counts, o) {
      const answer = await http.send({
        path: `/shielded/${height}/query/${name}`,
        query: { genesis, ...(counts === undefined ? {} : { counts }) },
        headers: { 'content-type': 'application/octet-stream' },
        body: new Uint8Array(body),
        tells,
        maxBytes: callLimits(IPIR_SP_1).maxAnswerBytes,
        signal: o?.signal,
      });
      return answer.body;
    },
  };
}

/** The path of `coin` in the newest tree UmbraDB serves that holds it. */
export async function readCoinPath(source: PathSource, coin: OwnedCoin): Promise<CoinPath> {
  const entry = logCall('umbra', "Read the coin's Merkle path from UmbraDB (private read)", { contract: coin.contract });
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const meter = createMeter();
  try {
    const fetchFn: typeof fetch = source.fetch ?? ((input, init) => globalThis.fetch(input, init));
    const monotonic = () => performance.now();
    const http = new HttpClient({ server: 'umbradb', baseUrl: source.baseUrl, fetch: fetchFn, timing: defaultTiming, monotonic, meter, closed: signal });
    // The reads take from their context the clock, the waits, the chain and the requests of a call; the rest is the
    // package's wallet's. A wallet pads its calls, which ask for a varying number of records; the page always asks for
    // one, so one request tells no more.
    const context = { platform: { monotonic }, timing: defaultTiming, genesis: source.genesis, requestsPerTable: 1 } as unknown as PrivateClientContext;
    const reads = new PassReads(context, shieldedArea(http, source.genesis), signal);
    const ipir = await instantiateIpirClient(await compileChecked('ipir-sp-client.wasm', Uint8Array.from(await source.wasm())), { sha256: false });

    for (let tries = 1; ; tries++) {
      const manifest = await reads.manifestAbove(-1, undefined, (m) => treeSize(m) > coin.position);
      entry.progress(`tree of height ${manifest.height}`);
      try {
        const path = await pathAt(reads, ipir, manifest, coin);
        const { requests, bytesUp, bytesDown } = meter.totals();
        entry.done(`${requests} requests`, { height: manifest.height, bytesUp, bytesDown });
        return path;
      } catch (e) {
        if (!(isHeightLost(e) || isHeightBusy(e)) || tries === TRIES) throw e;
      }
    }
  } catch (e) {
    const why = signal.aborted ? `UmbraDB did not give the coin's Merkle path within ${TIMEOUT_MS / 1000} s` : e instanceof Error ? e.message : String(e);
    entry.fail(why);
    throw signal.aborted ? new Error(why) : e;
  }
}

/** The positions the tree has filled at the manifest's height. */
const treeSize = (m: Manifest): number => (m.names as Record<string, { entries: number }>).commitments!.entries;

async function pathAt(reads: PassReads, ipir: Awaited<ReturnType<typeof instantiateIpirClient>>, manifest: Manifest, coin: OwnedCoin): Promise<CoinPath> {
  const group = Math.floor(coin.position / GROUP_SIZE);
  const [closedRoots, masks] = await Promise.all([reads.file(manifest, 'paths', new Uint8Array()), masksAt(reads, undefined, manifest, ['paths'])]);
  const record = (await readRecords(reads, ipir, manifest, masks, 'paths', [group])).get(group);
  if (record === undefined) throw new Error('UmbraDB gave no answer for the coin\'s group');

  const slot = (coin.position % GROUP_SIZE) * NODE_BYTES;
  const commitment = record.slice(slot, slot + NODE_BYTES);
  if (!equal(commitment, fromHex(coin.commitment))) throw new Error('UmbraDB\'s tree holds another coin at this coin\'s index. Refresh the account and try again');

  const paths = (manifest.names as Record<string, { root?: string; openRoot?: string }>).paths!;
  const hash = ledgerTreeHash(ledger as never);
  const roots = { size: treeSize(manifest), closedRoots, openRoot: fromHex(paths.openRoot!) };
  const { siblings, goesLeft, leaf } = merklePath(hash, roots, coin.position, record.subarray(0, GROUP_SIZE * NODE_BYTES), { expectedRoot: fromHex(paths.root!) });
  let at = leaf;
  const nodes = siblings.map((s, l) => (at = goesLeft[l] ? hash.node(at, s) : hash.node(s, at)));
  return { position: coin.position, commitment, contract: fromHex(coin.contract), siblings, nodes };
}
