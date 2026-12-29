// The read of a coin's Merkle path, against UmbraDB's own answers for one coin a contract holds on Preprod
// (fixtures/coin-path.json: a public coin's position, commitment and contract, and the five answers of its read). The
// private read's request is random, and its answer can be opened only by the client that made it, so the recording and
// this test draw the same bytes from a seeded generator.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, beforeEach, test } from 'node:test';

import { readCoinPath, type OwnedCoin } from '../../src/coin-path.ts';
import { zswapStateOf } from '../../src/zswap-state.ts';

interface Call { method: string; path: string; sent?: string; status: number; headers: Record<string, string>; body: string }
const recorded = JSON.parse(readFileSync(new URL('./fixtures/coin-path.json', import.meta.url), 'utf8')) as {
  coin: OwnedCoin; genesis: string; root: string; calls: Call[];
};
const BASE = 'https://page.example/umbradb';
const wasm = async () => new Uint8Array(readFileSync(new URL('../../node_modules/@midnightntwrk/wallet-sdk-umbradb-sync/vendor/universal-client/ipir-sp-client.wasm', import.meta.url)));
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

const random = globalThis.crypto.getRandomValues;
let n = 0;
beforeEach(() => {
  n = 0;
  globalThis.crypto.getRandomValues = ((a: Uint8Array) => {
    const b = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    for (let i = 0; i < b.length; i += 32) b.set(createHash('sha256').update(`coin-path ${n++}`).digest().subarray(0, Math.min(32, b.length - i)), i);
    return a;
  }) as typeof random;
});
after(() => {
  globalThis.crypto.getRandomValues = random;
});

/** UmbraDB as recorded, each answer changed by `change`; `made` collects the requests. */
function umbradb(change: (call: Call, body: Uint8Array) => Uint8Array | Response = (_c, b) => b) {
  const made: { call: string; sent?: Uint8Array }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const path = url.slice(BASE.length);
    const sent = init?.body as Uint8Array | undefined;
    made.push({ call: `${init?.method ?? 'GET'} ${path.split('?')[0]}`, sent });
    const call = recorded.calls.find((c) => c.path === path && c.method === (init?.method ?? 'GET'));
    if (!call) return Response.json({ error: { code: 'not-found' } }, { status: 404 });
    const answer = change(call, new Uint8Array(Buffer.from(call.body, 'base64')));
    return answer instanceof Response ? answer : new Response(new Uint8Array(answer), { status: call.status, headers: call.headers });
  }) as unknown as typeof fetch;
  return { made, fetch: fetchFn };
}

test('reads the path in five requests, one of them private, and it leads to the tree\'s root', async () => {
  const u = umbradb();
  const path = await readCoinPath({ baseUrl: BASE, genesis: recorded.genesis, wasm, fetch: u.fetch }, recorded.coin);
  assert.equal(path.position, recorded.coin.position);
  assert.equal(path.siblings.length, 32);
  assert.equal(Buffer.from(path.nodes.at(-1)!).toString('hex'), recorded.root);
  assert.ok(zswapStateOf(path).length > 1000, 'the state a withdrawal is built with');

  const calls = u.made.map((m) => m.call.replace(/\/\d{5,}\//, '/<height>/')).sort();
  assert.deepEqual(calls, [
    'GET /shielded/<height>/file/paths',
    'GET /shielded/<height>/masks/paths/0/0',
    'GET /shielded/<height>/masks/paths/0/1',
    'GET /shielded/manifest',
    'POST /shielded/<height>/query/paths',
  ]);
  const query = u.made.find((m) => m.call.startsWith('POST'))!;
  assert.equal(sha256(query.sent!), recorded.calls.find((c) => c.method === 'POST')!.sent, 'the recorded request');
});

test('refuses another coin at the index, and roots the group does not lead to', async () => {
  const other = { ...recorded.coin, commitment: 'ab'.repeat(32) };
  await assert.rejects(readCoinPath({ baseUrl: BASE, genesis: recorded.genesis, wasm, fetch: umbradb().fetch }, other), /holds another coin at this coin's index/);

  const wrongRoots = umbradb((call, body) => {
    if (call.path.includes('/file/paths')) body[0]! ^= 1;
    return body;
  });
  await assert.rejects(readCoinPath({ baseUrl: BASE, genesis: recorded.genesis, wasm, fetch: wrongRoots.fetch }, recorded.coin));
});

test('a changed answer to the private read is refused', async () => {
  const changed = umbradb((call, body) => {
    if (call.method === 'POST') body[body.length >> 1]! ^= 0xff;
    return body;
  });
  await assert.rejects(readCoinPath({ baseUrl: BASE, genesis: recorded.genesis, wasm, fetch: changed.fetch }, recorded.coin));
});

/** UmbraDB as recorded, once the first private read was refused with `code`. */
function busyOnce(code: 'server-busy' | 'height-busy') {
  let refused = false;
  return umbradb((call, body) => {
    // A second read draws the recorded one's random bytes again, but for the first, which seeds the client once.
    if (call.path.endsWith('/manifest') && refused) n = 1;
    if (call.method !== 'POST' || refused) return body;
    refused = true;
    return Response.json({ error: { code } }, { status: 503, headers: { 'retry-after': '0' } });
  });
}
const count = (made: { call: string }[], call: RegExp) => made.filter((m) => call.test(m.call)).length;

test('a private read refused as server-busy is sent again as it was', async () => {
  const u = busyOnce('server-busy');
  const path = await readCoinPath({ baseUrl: BASE, genesis: recorded.genesis, wasm, fetch: u.fetch }, recorded.coin);
  assert.equal(Buffer.from(path.nodes.at(-1)!).toString('hex'), recorded.root);
  const [first, second] = u.made.filter((m) => m.call.startsWith('POST'));
  assert.equal(sha256(second!.sent!), sha256(first!.sent!));
  assert.equal(count(u.made, /manifest$/), 1);
});

test('a private read refused as height-busy is made again at the newest height', async () => {
  const u = busyOnce('height-busy');
  const path = await readCoinPath({ baseUrl: BASE, genesis: recorded.genesis, wasm, fetch: u.fetch }, recorded.coin);
  assert.equal(Buffer.from(path.nodes.at(-1)!).toString('hex'), recorded.root);
  assert.equal(count(u.made, /^POST/), 2);
  assert.equal(count(u.made, /manifest$/), 2);
});
