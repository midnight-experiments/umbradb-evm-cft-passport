// The UmbraDB check's comparison: the page's amounts against UmbraDB's holdings, per Passport token type and per
// confidential token part, and the rows when UmbraDB refused a credential. And one credential's read: the routes it
// calls, in order, over a transport that records them.

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { compare, hostTransport, readCredential, readRetry, umbraFetch, umbraGet, umbraPost, useUmbraTransport, type Credential, type CredentialRead, type UmbraHolding, type UmbraReply } from '../../src/umbradb-check.ts';

const A = 'aa'.repeat(32);
const B = 'bb'.repeat(32);
const ACCOUNT = '11'.repeat(32);
const TOKEN = '22'.repeat(32);
const name = (c: string) => `T${c.slice(2, 4)}`;

const holding = (h: Partial<UmbraHolding>): UmbraHolding => ({
  source: 'passport', asset: `shielded:0x${A}`, contract: `0x${ACCOUNT}`, kind: 'shielded', amount: '0', confidence: 'exact', parts: {}, metadata: null, ...h,
});

test('Passport: every token type either side holds, matched by color with or without 0x, in any case', () => {
  const passport: CredentialRead = { ok: true, height: '10', holdings: [
    holding({ asset: `shielded:0x${A}`, amount: '5' }),
    holding({ asset: `shielded:0x${B.toUpperCase()}`, amount: '7' }),
    holding({ asset: `unshielded:0x${A}`, kind: 'unshielded', amount: '3', confidence: 'lower-bound' }),
  ] };
  const rows = compare({ passport: { contract: ACCOUNT, colors: [{ colorHex: A, amount: 5n }] }, tokens: [] }, { passport, tokens: new Map() }, name);
  assert.deepEqual(rows.map((r) => [r.what, r.page, r.umbradb, r.result]), [
    ['Taa', '5', '5', 'match'],
    ['Tbb', '0', '7', 'differs'],
    ['Taa (unshielded)', 'not read by the page', '3', 'unread'],
  ]);
});

test('Passport: a refused credential leaves every row unread, with UmbraDB\'s reason', () => {
  const passport: CredentialRead = { ok: false, error: '404 wrong-key: the key is not the enc_key' };
  const rows = compare({ passport: { contract: ACCOUNT, colors: [{ colorHex: A, amount: 2n }] }, tokens: [] }, { passport, tokens: new Map() }, name);
  assert.deepEqual(rows.map((r) => [r.page, r.umbradb, r.result, r.note]), [['2', 'not read', 'unread', '404 wrong-key: the key is not the enc_key']]);
  const empty = compare({ passport: { contract: ACCOUNT, colors: [] }, tokens: [] }, { passport, tokens: new Map() }, name);
  assert.equal(empty.length, 1);
  assert.equal(empty[0]!.result, 'unread');
});

test('confidential token: spendable and incoming against UmbraDB\'s parts; an unreadable side is not compared', () => {
  const read: CredentialRead = { ok: true, height: '10', holdings: [holding({
    source: 'oz-cft', asset: `oz-cft:0x${TOKEN}`, contract: `0x${TOKEN}`, kind: 'confidential', amount: '100', parts: { spendable: '90', pending: '10' },
  })] };
  const page = { tokens: [{ contract: TOKEN, label: 'UCA', spendable: 90n, pending: 11n }] };
  const rows = compare(page, { tokens: new Map([[`0x${TOKEN}`, read]]) }, name);
  assert.deepEqual(rows.map((r) => [r.what, r.page, r.umbradb, r.result]), [['UCA spendable', '90', '90', 'match'], ['UCA incoming', '11', '10', 'differs']]);
  const unreadable = compare({ tokens: [{ contract: TOKEN, label: 'UCA', spendable: undefined, pending: 10n }] }, { tokens: new Map([[`0x${TOKEN}`, read]]) }, name);
  assert.deepEqual(unreadable.map((r) => r.result), ['unread', 'match']);
});

test('Passport: UmbraDB\'s asset ids name the color after shielded: or unshielded:; any other is not a token type', () => {
  const passport: CredentialRead = { ok: true, height: '10', holdings: [
    holding({ asset: `shielded:0x${A}`, amount: '4' }),
    holding({ asset: `native:0x${B}`, amount: '9' }),
    holding({ asset: 'unshielded:night', kind: 'unshielded', amount: '1', confidence: 'lower-bound' }),
  ] };
  const rows = compare({ passport: { contract: ACCOUNT, colors: [{ colorHex: A, amount: 4n }] }, tokens: [] }, { passport, tokens: new Map() }, name);
  assert.deepEqual(rows.map((r) => [r.what, r.umbradb, r.result]), [
    ['Taa', '4', 'match'],
    ['unshielded:night (unshielded)', '1', 'unread'],
  ]);
});

const CREDENTIAL: Credential = { source: 'passport', contract: ACCOUNT, key: 'cc'.repeat(32) };
const reply = (status: number, body: unknown): UmbraReply => new Response(JSON.stringify(body), { status });
/** UmbraDB's answer to a path it does not serve. */
const NOT_FOUND = reply(404, { error: { code: 'not-found', message: 'no module API route answers this method and path' } });

/** A transport that records each call and answers with `routes`; any other path gets UmbraDB's 404. */
function recording(routes: Record<string, UmbraReply>) {
  const calls: { path: string; body: unknown }[] = [];
  useUmbraTransport(async (req) => {
    assert.equal(req.method, 'POST');
    if (req.method !== 'POST') return NOT_FOUND.clone();
    calls.push({ path: req.path, body: JSON.parse(req.body) });
    return (routes[req.path] ?? NOT_FOUND).clone();
  });
  return calls;
}

afterEach(() => useUmbraTransport(hostTransport));

test('one credential\'s read: open, the holdings read at the area\'s root, close', async () => {
  const held = holding({ amount: '5' });
  const calls = recording({
    '/holdings/sessions/open': reply(200, { token: 'session-1' }),
    '/holdings': reply(200, { height: '42', hash: `0x${'ef'.repeat(32)}`, holdings: [held] }),
    '/holdings/sessions/close': reply(200, { closed: true }),
  });
  assert.deepEqual(await readCredential(CREDENTIAL), { ok: true, height: '42', holdings: [held] });
  assert.deepEqual(calls, [
    { path: '/holdings/sessions/open', body: { credentials: [{ source: 'passport', credential: { contract: `0x${ACCOUNT}`, key: `0x${CREDENTIAL.key}` } }] } },
    { path: '/holdings', body: { token: 'session-1' } },
    { path: '/holdings/sessions/close', body: { token: 'session-1' } },
  ]);
});

test('a failed holdings read still closes the session; a refused open sends nothing more', async () => {
  // The read fails while the session stays open at UmbraDB, so the close is what ends it.
  const calls = recording({
    '/holdings/sessions/open': reply(200, { token: 'session-2' }),
    '/holdings': reply(502, { error: { code: 'upstream', message: 'UmbraDB did not answer' } }),
    '/holdings/sessions/close': reply(200, { closed: true }),
  });
  assert.deepEqual(await readCredential(CREDENTIAL), { ok: false, error: '502 upstream: UmbraDB did not answer' });
  assert.deepEqual(calls.map((c) => c.path), ['/holdings/sessions/open', '/holdings', '/holdings/sessions/close']);
  assert.deepEqual(calls.at(-1)!.body, { token: 'session-2' });

  const refused = recording({});
  assert.deepEqual(await readCredential(CREDENTIAL), { ok: false, error: '404 not-found: no module API route answers this method and path' });
  assert.deepEqual(refused.map((c) => c.path), ['/holdings/sessions/open']);
});

test('midnight-js\'s reads go through the transport in use, whatever host their URL names; the answer is passed on as it is', async () => {
  const calls: unknown[] = [];
  useUmbraTransport(async (req) => {
    calls.push(req);
    return new Response(new Uint8Array([0, 255]), { status: 200, headers: { 'content-type': 'application/octet-stream', 'x-umbra-block-height': '7' } });
  });
  const url = `https://umbradb.invalid/contracts/state?address=0x${ACCOUNT}`;
  for (let i = 0; i < 2; i++) {
    const res = await umbraFetch(url);
    assert.equal(res.headers.get('x-umbra-block-height'), '7');
    assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [0, 255]);
  }
  const read = { method: 'GET', path: '/contracts/state', query: [['address', `0x${ACCOUNT}`]] };
  assert.deepEqual(calls, [read, read], 'a poll is sent each time');

  useUmbraTransport(async () => Response.json({ error: { code: 'contract-not-found' } }, { status: 404 }));
  assert.equal((await umbraFetch(url)).status, 404, 'a refusal is the provider\'s to read');
});

test('a read is sent again after a proxy\'s 502, a busy server or no answer; a refusal, and a POST, are not', async () => {
  const delays = readRetry.delaysMs;
  readRetry.delaysMs = [1, 1, 1];
  try {
    const answering = (...answers: (() => Response)[]) => {
      let n = 0;
      useUmbraTransport(async () => answers[Math.min(n++, answers.length - 1)]!());
      return () => n;
    };
    const head = () => Response.json({ height: '7' });
    const badGateway = () => new Response('<html>502 Bad Gateway</html>', { status: 502 });
    const busy = () => Response.json({ error: { code: 'server-busy' } }, { status: 503 });
    const noAnswer = () => { throw new TypeError('Failed to fetch'); };

    let sent = answering(badGateway, busy, noAnswer, head);
    assert.deepEqual(await umbraGet('/chain/head', {}), { height: '7' });
    assert.equal(sent(), 4);
    sent = answering(badGateway, head);
    assert.equal((await umbraFetch('https://umbradb.invalid/chain/head')).status, 200);
    assert.equal(sent(), 2);

    // After the last wait, the answer is the caller's to read.
    sent = answering(badGateway);
    await assert.rejects(umbraGet('/chain/head', {}), /502/);
    assert.equal(sent(), 4);

    for (const final of [
      () => Response.json({ error: { code: 'no-committed-height' } }, { status: 503 }),
      () => Response.json({ error: { code: 'contract-not-found' } }, { status: 404 }),
      () => { throw new Error('the attestation was refused'); },
    ]) {
      sent = answering(final);
      await assert.rejects(umbraGet('/chain/head', {}));
      assert.equal(sent(), 1);
    }
    sent = answering(busy);
    await assert.rejects(umbraPost('/holdings', {}, {}), /server-busy/);
    assert.equal(sent(), 1);
  } finally {
    readRetry.delaysMs = delays;
  }
});
