// The Zswap state the page writes from a coin's Merkle path, against the ledger's own: the bytes `filter` gives, and a
// spend built from it that the full state accepts. And midnight-js's provider, which gives the state to the call that
// spends the coin, and an empty one to every other.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContractState } from '@midnight-ntwrk/midnight-js-protocol/v9';
import * as ledger from '@midnightntwrk/ledger-v9';

import { umbradbPublicDataProvider } from '../../vendor/umbradb-provider/index.ts';
import { merklePath, ledgerTreeHash } from '../../src/umbradb-sync.ts';
import { zswapStateBytes, zswapStateOf, type CoinPath } from '../../src/zswap-state.ts';

const OURS = '11'.repeat(32);
const OTHER = '22'.repeat(32);
const TOKEN = '00'.repeat(32);
const bytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, 'hex'));

/** A state with `count` coins, the one at `ours` owned by OURS, and that coin's path as the page computes it. */
function chain(count: number, ours: number) {
  const coins = Array.from({ length: count }, (_, i) => ledger.createShieldedCoinInfo(TOKEN, BigInt(i + 1)));
  let state = new ledger.ZswapChainState();
  const record = new Uint8Array(256 * 32);
  coins.forEach((coin, i) => {
    const output = ledger.ZswapOutput.newContractOwned(coin, 0, i === ours ? OURS : OTHER);
    record.set(bytes(output.commitment), i * 32);
    [state] = state.tryApply(ledger.ZswapOffer.fromOutput(output, TOKEN, coin.value));
  });
  state = state.postBlockUpdate(new Date(1_700_000_000_000), 3600n);
  return { state, coin: coins[ours]!, path: pathOf(record, count, ours) };
}

function pathOf(record: Uint8Array, size: number, position: number): CoinPath {
  const hash = ledgerTreeHash(ledger as never);
  // One group, still filling: its root is not known here, so it is taken from the record itself.
  const group = levels(hash, record, size);
  const path = merklePath(hash, { size, closedRoots: new Uint8Array(0), openRoot: group }, position, record);
  const nodes: Uint8Array[] = [];
  let at = path.leaf;
  path.siblings.forEach((s, l) => {
    at = path.goesLeft[l] ? hash.node(at, s) : hash.node(s, at);
    nodes.push(at);
  });
  return { position, commitment: record.slice(position * 32, position * 32 + 32), contract: bytes(OURS), siblings: path.siblings, nodes };
}

function levels(hash: ReturnType<typeof ledgerTreeHash>, record: Uint8Array, size: number): Uint8Array {
  let row = Array.from({ length: 256 }, (_, i) => (i < size ? hash.leaf(record.subarray(i * 32, i * 32 + 32)) : new Uint8Array(32)));
  for (let width = 2; row.length > 1; width *= 2) {
    row = Array.from({ length: row.length / 2 }, (_, i) => (i * width >= size ? new Uint8Array(32) : hash.node(row[2 * i]!, row[2 * i + 1]!)));
  }
  return row[0]!;
}

test('the state is byte for byte the ledger\'s own filtered state', () => {
  // Counts whose right-hand coins fill whole subtrees: the ledger collapses each into one node, as the page does.
  for (const [count, ours] of [[1, 0], [2, 0], [2, 1], [4, 1], [8, 2], [16, 15], [32, 8], [3, 2]] as const) {
    const { state, path } = chain(count, ours);
    assert.equal(Buffer.from(zswapStateBytes(path)).toString('hex'), Buffer.from(state.filter(OURS).serialize()).toString('hex'), `${count} coins, the contract's at ${ours}`);
  }
});

test('a spend built from the state is accepted by the full state', () => {
  for (const [count, ours] of [[5, 2], [7, 0], [37, 20]] as const) {
    const { state, coin, path } = chain(count, ours);
    const built = ledger.ZswapChainState.deserialize(zswapStateOf(path));
    const input = ledger.ZswapInput.newContractOwned({ ...coin, mt_index: BigInt(ours) }, 0, OURS, built);
    const [after] = state.tryApply(ledger.ZswapOffer.fromInput(input, TOKEN, coin.value));
    assert.match(after.toString(true), new RegExp(input.nullifier), 'the full state holds the spend\'s nullifier');
  }
});

test('a path of another tree is refused by the full state', () => {
  const { state, coin, path } = chain(5, 2);
  const siblings = path.siblings.map((s, i) => (i === 0 ? path.siblings[1]! : s));
  const hash = ledgerTreeHash(ledger as never);
  let at = hash.leaf(path.commitment);
  const nodes = siblings.map((s, l) => (at = Math.floor(path.position / 2 ** l) % 2 === 0 ? hash.node(at, s) : hash.node(s, at)));
  const built = ledger.ZswapChainState.deserialize(zswapStateOf({ ...path, siblings, nodes }));
  const input = ledger.ZswapInput.newContractOwned({ ...coin, mt_index: 2n }, 0, OURS, built);
  assert.throws(() => state.tryApply(ledger.ZswapOffer.fromInput(input, TOKEN, coin.value)));
});

test('midnight-js gets the state of the contract whose coin is spent, and an empty one for another', async () => {
  const written = zswapStateOf(chain(5, 2).path);
  const era = 2_001_100;
  const block = { height: '7', hash: `0x${'07'.repeat(32)}`, blockTime: '2026-12-26T00:00:00Z', protocolVersion: era };
  const state = new ContractState().serialize();
  const provider = umbradbPublicDataProvider({
    url: 'https://umbradb.invalid',
    zswapChainState: (address) => (address === OURS ? written : undefined),
    fetch: async (url: string) => {
      const { pathname } = new URL(url);
      if (pathname === '/contracts/state') {
        const at = Object.fromEntries(['Block', 'State'].flatMap((which) => [
          [`X-Umbra-${which}-Height`, block.height], [`X-Umbra-${which}-Hash`, block.hash],
          [`X-Umbra-${which}-Time`, block.blockTime], [`X-Umbra-${which}-Version`, String(era)],
        ]));
        return new Response(new Uint8Array(state), { headers: { 'content-type': 'application/octet-stream', ...at } });
      }
      if (pathname === '/chain/parameters') {
        return Response.json({ ...block, parameters: `0x${Buffer.from(ledger.LedgerParameters.initialParameters().serialize()).toString('hex')}` });
      }
      return Response.json(block);
    },
  });
  const read = async (address: string) => Buffer.from((await provider.queryZSwapAndContractState(address as never))!.zswapChainState.serialize());
  assert.deepEqual(await read(OURS), Buffer.from(written));
  assert.deepEqual(await read(OTHER), Buffer.from(new ledger.ZswapChainState().serialize()));
});

test('over a TEE\'s attested channel, which passes back no header but Content-Type, midnight-js still reads a contract\'s state', async () => {
  const era = 2_001_100;
  const block = { height: '7', hash: `0x${'07'.repeat(32)}`, protocolVersion: era };
  const state = new ContractState().serialize();
  const parameters = `0x${Buffer.from(ledger.LedgerParameters.initialParameters().serialize()).toString('hex')}`;
  const asked: string[] = [];
  // UmbraDB 0.20's state route: the bytes, with both blocks in headers, unless asked `format=json`.
  const umbradb = async (url: string): Promise<Response> => {
    const { pathname, searchParams } = new URL(url);
    if (pathname === '/contracts/state') {
      asked.push(searchParams.toString());
      if (searchParams.get('format') === 'json') {
        return Response.json({ block, state: { ...block, bytes: `0x${Buffer.from(state).toString('hex')}` }, parameters });
      }
      const at = Object.fromEntries(['Block', 'State'].flatMap((w) => [[`X-Umbra-${w}-Height`, block.height], [`X-Umbra-${w}-Hash`, block.hash], [`X-Umbra-${w}-Version`, String(era)]]));
      return new Response(new Uint8Array(state), { headers: { 'content-type': 'application/octet-stream', ...at } });
    }
    if (pathname === '/chain/parameters') return Response.json({ ...block, parameters });
    return Response.json(block);
  };
  const channel = async (url: string): Promise<Response> => {
    const r = await umbradb(url);
    return new Response(await r.arrayBuffer(), { status: r.status, headers: { 'content-type': r.headers.get('content-type') ?? 'application/octet-stream' } });
  };
  const provider = umbradbPublicDataProvider({ url: 'https://umbradb.invalid', fetch: channel });
  const read = await provider.queryContractState(OURS as never);
  assert.ok(read, 'the state is read');
  assert.equal(read.contractState.era, 'v9');
  assert.deepEqual(Buffer.from(read.contractState.serialize()), Buffer.from(state), 'the state\'s bytes');
  assert.equal(read.protocolVersion, era, 'the block, from the JSON body');
  assert.ok(asked.length > 0 && asked.every((q) => new URLSearchParams(q).get('format') === 'json'), `every state read asks format=json: ${asked.join(' | ')}`);
});
