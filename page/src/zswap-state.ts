// The Zswap state a call that spends a contract's coin is built with. midnight-js hands the ledger a `ZswapChainState`,
// and the ledger reads one thing from it: the coin's Merkle path. An indexer that keeps the ledger's state serves a
// filtered copy of it; UmbraDB serves the path (coin-path.ts), and this file writes the state that holds it: the coin's
// commitment at its index, and the subtrees beside its path as the ledger's collapsed nodes, each a hash alone.
//
// The bytes are the ledger's own serialization, tag `zswap-ledger-state[v5]`: the state's nodes, children before
// parents, each a list of child indexes and its data. Numbers are SCALE compact integers. test/unit/zswap-state.test.ts
// compares them with the bytes `ZswapChainState.filter` gives, so a ledger package that changes the form fails there.

import { ZswapChainState } from '@midnightntwrk/ledger-v9';

/** The levels of the ledger's coin commitment tree. */
export const TREE_DEPTH = 32;

/** A contract's coin in the commitment tree: hashes are field elements, 32 bytes, little-endian. */
export interface CoinPath {
  /** The coin's Merkle index. */
  position: number;
  /** The coin's commitment, 32 bytes. */
  commitment: Uint8Array;
  /** The contract that owns the coin, 32 bytes. */
  contract: Uint8Array;
  /** The roots of the subtrees beside the path, the leaf's neighbour first; zero for one without a coin. */
  siblings: readonly Uint8Array[];
  /** The path's own nodes above the leaf: `nodes[l]` is the one of level `l + 1`, the last one the tree's root. */
  nodes: readonly Uint8Array[];
}

/** A SCALE compact integer from its little-endian bytes. */
function compact(littleEndian: Uint8Array): number[] {
  let length = littleEndian.length;
  while (length > 0 && littleEndian[length - 1] === 0) length--;
  if (length <= 4) {
    let value = 0;
    for (let i = length - 1; i >= 0; i--) value = value * 256 + littleEndian[i]!;
    if (value < 2 ** 6) return [value << 2];
    if (value < 2 ** 14) return [((value << 2) | 1) & 0xff, value >> 6];
    if (value < 2 ** 30) return [((value % 64) << 2) | 2, (value >> 6) & 0xff, (value >> 14) & 0xff, value >> 22];
    length = 4;
  }
  return [((length - 4) << 2) | 3, ...littleEndian.subarray(0, length)];
}

const number = (n: number): number[] => compact(Uint8Array.of(n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, n >>> 24));
const isZero = (b: Uint8Array): boolean => b.every((x) => x === 0);

// The first data byte of each kind of tree node, and that of a present option.
const [LEAF, COLLAPSED, STUB, NODE] = [0, 1, 2, 3];
const SOME = 0;

/** The serialized ledger 9 Zswap state whose commitment tree holds `coin` alone, the rest of the tree as hashes. */
export function zswapStateBytes(coin: CoinPath): Uint8Array {
  if (coin.siblings.length !== TREE_DEPTH || coin.nodes.length !== TREE_DEPTH) throw new RangeError(`a coin's path has ${TREE_DEPTH} levels`);
  const out: number[] = [];
  let count = 0;
  /** Writes a node and gives its index. */
  const node = (children: number[], data: number[]): number => {
    out.push(...number(children.length), ...children.flatMap(number), ...number(data.length), ...data);
    return count++;
  };
  const sibling = (level: number): number => {
    const hash = coin.siblings[level]!;
    return node([], isZero(hash) ? [STUB, level] : [COLLAPSED, ...compact(hash), level]);
  };
  const goesLeft = (level: number): boolean => Math.floor(coin.position / 2 ** level) % 2 === 0;

  /** The path's node at `level` with all below it, in the ledger's order: its hash, its left child, its right child. */
  const branch = (level: number): number[] => {
    const hash = node([], compact(coin.nodes[level - 1]!));
    const left = goesLeft(level - 1) ? pathNode(level - 1) : sibling(level - 1);
    const right = goesLeft(level - 1) ? sibling(level - 1) : pathNode(level - 1);
    return [hash, left, right];
  };
  const pathNode = (level: number): number => {
    if (level === 0) return node([node([], [...coin.contract])], [LEAF, ...coin.commitment, SOME]);
    return node(branch(level), [NODE, SOME, level]);
  };

  // The root node holds the state's other fields too, all empty: the set of commitments, the first free index, the
  // nullifiers and the past roots.
  const root = branch(TREE_DEPTH);
  const empty = node([], [0]);
  node([...root, empty, empty, empty, empty], [NODE, SOME, TREE_DEPTH, 0]);

  const tag = new TextEncoder().encode('midnight:zswap-ledger-state[v5]:');
  return Uint8Array.from([...tag, ...number(count), ...out]);
}

/** {@link zswapStateBytes}, read back by the ledger: bytes it would not take are refused here. */
export function zswapStateOf(coin: CoinPath): Uint8Array {
  const bytes = zswapStateBytes(coin);
  ZswapChainState.deserialize(bytes);
  return bytes;
}
