// The chain as UmbraDB tells it: a transaction's outcome, block and hash by its identifier, and the ledger parameters
// in force before a block. UmbraDB keeps no transaction's bytes and no paid fee: the suites take the bytes from the
// relay's answer, after checking that the included transaction has their hash.

import { setTimeout as delay } from 'node:timers/promises';

export interface StoredTx {
  /** Hex without `0x`. */
  hash: string;
  outcome: 'success' | 'partial' | 'failure';
  height: number;
  /** RFC 3339, in UTC. */
  blockTime: string;
}

const bare = (h: string) => h.replace(/^0x/, '');

async function getJson<T>(umbradbUrl: string, path: string): Promise<T> {
  const res = await fetch(`${umbradbUrl}${path}`);
  const body = (await res.json()) as T & { error?: unknown };
  if (!res.ok) throw new Error(`UmbraDB answered ${res.status} on ${path}: ${JSON.stringify(body.error ?? body)}`);
  return body;
}

/** Waits until UmbraDB stores the transaction with this identifier (the relay's `txId`), and returns it. */
export async function storedTx(umbradbUrl: string, identifier: string, timeoutMs = 180_000): Promise<StoredTx> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { transactions } = await getJson<{ transactions: Record<string, any>[] }>(umbradbUrl, `/chain/transaction?identifier=0x${bare(identifier)}`);
    const t = transactions[0];
    if (t) return { hash: bare(t.hash), outcome: t.outcome, height: Number(t.height), blockTime: String(t.blockTime) };
    if (Date.now() > deadline) throw new Error(`UmbraDB stored no transaction ${identifier} within ${timeoutMs} ms`);
    await delay(1_000);
  }
}

/** The ledger parameters in force after the block before `height`, hex without `0x`: the prices a transaction of it pays. */
export async function parametersBefore(umbradbUrl: string, height: number): Promise<string> {
  return bare((await getJson<{ parameters: string }>(umbradbUrl, `/chain/parameters?height=${height - 1}`)).parameters);
}

export const dust = (specks: bigint | string | number): number => Number(BigInt(specks)) / 1e15;
