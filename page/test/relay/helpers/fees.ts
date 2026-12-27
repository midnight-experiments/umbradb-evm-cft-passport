// What a finalized transaction's DUST spends declare as their fee, and its fee at given prices.

import * as ledger from '@midnightntwrk/ledger-v9';

const read = (bytes: Uint8Array) => ledger.Transaction.deserialize('signature', 'proof', 'binding', bytes);

/** The hash and the declared fee (the sum of the `vFee` of its DUST spends) of a finalized transaction. */
export function declaredIn(bytes: Uint8Array): { hash: string; specks: bigint; spends: number } {
  const tx = read(bytes);
  let specks = 0n;
  let spends = 0;
  for (const intent of tx.intents?.values() ?? []) {
    for (const spend of intent.dustActions?.spends ?? []) {
      specks += spend.vFee;
      spends++;
    }
  }
  return { hash: String(tx.transactionHash()), specks, spends };
}

/** The fee of a finalized transaction with its proofs erased, at the given ledger parameters (hex): how the wallet SDK prices one. */
export function feeAt(bytes: Uint8Array, parametersHex: string): bigint {
  return read(bytes).eraseProofs().fees(ledger.LedgerParameters.deserialize(Buffer.from(parametersHex, 'hex')));
}
