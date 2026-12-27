#!/usr/bin/env bash
# Story 2's deposit: the deposit wallet deposits a shielded token into a Passport account, as a depositor's own
# wallet would (page/test/deposit/deposit-shielded.ts). It uses the deposit wallet (DEPOSIT_MNEMONIC_VAR in the secrets
# file), the stack's UmbraDB (UMBRADB_URL, or UMBRADB_PATHS_URL beside one in a TEE), NODE_WS and the stack's proof
# server, and pays its own fee from the wallet's DUST: the relay plays no part. Run it while the stack runs and the page
# is not in an operation.
#
#   scripts/stack-deposit.sh <config file> balance
#   scripts/stack-deposit.sh <config file> deposit <account address> <account encryption key> <token type> <amount>
#
# `balance` prints the wallet's shielded address and balances. `deposit` deposits and waits until the wallet has
# applied its own spend. Each prints one line `RESULT {json}` (the transaction id is `txId`); progress goes to stderr.
# The first run bundles the script into <STACK_DIR>/deposit against the page's packages, and syncs the wallet from its
# keys. The synced wallet is kept in <STACK_DIR>/deposit-wallet.bin (mode 600: it holds the wallet's coins).
set -euo pipefail

. "$(cd "$(dirname "$0")" && pwd)/stack-lib.sh"
read_config "${1:-}"
shift
[ $# -ge 1 ] || die "usage: scripts/stack-deposit.sh <config file> balance | deposit <account address> <account encryption key> <token type> <amount>"

grep -q '^container .*-user-proof ' "$STARTED" 2>/dev/null ||
  die "the stack is not running: start it with scripts/stack-start.sh $CONF"
[ -n "$NODE_WS" ] || die "$CONF does not set NODE_WS, which the deposit submits through"
[ -n "$SECRETS_FILE" ] || die "$CONF does not set SECRETS_FILE, which holds the deposit wallet's mnemonic"
[ -f "$SECRETS_FILE" ] || die "SECRETS_FILE: no file at $SECRETS_FILE"
node -e 'process.exit(require("fs").statSync(process.argv[1]).mode & 0o077 ? 1 : 0)' "$SECRETS_FILE" ||
  die "SECRETS_FILE can be read by other users; run: chmod 600 $SECRETS_FILE"
UMBRADB=${UMBRADB_URL:-$UMBRADB_PATHS_URL}
[ -n "$UMBRADB" ] || die "$CONF sets neither UMBRADB_URL nor UMBRADB_PATHS_URL, which the deposit wallet syncs from"

BUNDLE="$STACK_DIR/deposit"
if [ ! -f "$BUNDLE/deposit-shielded.mjs" ]; then
  say "bundling the deposit script into $BUNDLE" >&2
  (cd "$REPO/page" && PASSPORT_DIR="$PASSPORT_DIR" node test/deposit/build.mjs "$BUNDLE") >&2
fi

umask 077
exec env -i PATH="$PATH" HOME="$HOME" TMPDIR="${TMPDIR:-/tmp}" \
  DEPOSIT_ENV_FILE="$SECRETS_FILE" DEPOSIT_MNEMONIC_VAR="$DEPOSIT_MNEMONIC_VAR" \
  DEPOSIT_NETWORK="$NETWORK_ID" DEPOSIT_UMBRADB_URL="$UMBRADB" DEPOSIT_NODE_WS="$NODE_WS" \
  DEPOSIT_PROOF_SERVER="http://127.0.0.1:$USER_PROOF_PORT" DEPOSIT_STATE_FILE="$STACK_DIR/deposit-wallet.bin" \
  PASSPORT_ACCOUNT_ZK="$PASSPORT_DIR/contract/contracts/managed/account" \
  node --dns-result-order=ipv4first "$BUNDLE/deposit-shielded.mjs" "$@"
