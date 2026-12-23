#!/usr/bin/env bash
# M1: one real rescue on testnet, end to end, from a clean clone.
#
# Needs: the `stellar` CLI (v30+) on PATH, Rust with the wasm32v1-none target,
# Node 22+, and this workspace's deps installed (`pnpm install` in lookout/).
#
# What it does, in order (see docs/SPEC.md for why):
#   1. Generate and fund payer, owner and keeper testnet accounts.
#   2. Build and deploy the payee vault, then have the owner approve the keeper.
#   3. Build the real upstream `one-way-channel` contract (commit 25dea1b) and
#      deploy it with `to` set to the vault.
#   4. Sign a commitment for part of the deposit, offline, as the payer.
#   5. Payer calls close_start. Keeper calls the vault's rescue, before the
#      waiting period ends. Payer waits it out, then calls refund.
#
# Every contract ID and transaction hash this run produces is printed, and
# also appended to docs/PROOF.md so the run is on the record.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_ID="rescue-$(date +%s)"
UPSTREAM_COMMIT="25dea1b"
UPSTREAM_DIR="$(mktemp -d)"
trap 'rm -rf "$UPSTREAM_DIR"' EXIT

DEPOSIT=500000000      # 50 XLM
COMMIT_AMOUNT=300000000 # 30 XLM: what the payer actually owes the payee
WAITING_PERIOD=60       # ledgers, ~5 minutes on testnet
FEE_BPS=500             # 5% keeper fee

log() { printf '\n== %s ==\n' "$1"; }

# Like `stellar contract invoke`, but prints what it captured before exiting
# on failure, so a broken run leaves a diagnosable log instead of a silent
# `set -e` exit with nothing to go on.
invoke() {
  local out
  if ! out=$(stellar contract invoke "$@" 2>&1); then
    echo "$out" >&2
    echo "ERROR: stellar contract invoke $* failed" >&2
    exit 1
  fi
  printf '%s' "$out"
}

log "Generating testnet identities ($RUN_ID)"
for role in payer owner keeper; do
  stellar keys generate --network testnet --fund --overwrite "$RUN_ID-$role" >/dev/null
done
stellar keys generate --overwrite "$RUN_ID-commitment" >/dev/null # not a funded account

PAYER_ADDR=$(stellar keys address "$RUN_ID-payer")
OWNER_ADDR=$(stellar keys address "$RUN_ID-owner")
KEEPER_ADDR=$(stellar keys address "$RUN_ID-keeper")
COMMITMENT_PUB=$(stellar keys address "$RUN_ID-commitment")
COMMITMENT_SEED=$(stellar keys show "$RUN_ID-commitment")
COMMITMENT_PUB_HEX=$(node --input-type=module -e "
import { StrKey } from '@stellar/stellar-sdk';
process.stdout.write(Buffer.from(StrKey.decodeEd25519PublicKey('$COMMITMENT_PUB')).toString('hex'));
")
echo "payer=$PAYER_ADDR owner=$OWNER_ADDR keeper=$KEEPER_ADDR commitment_key=$COMMITMENT_PUB"

log "Building the payee vault"
(cd "$ROOT" && stellar contract build >/dev/null)
VAULT_WASM="$ROOT/target/wasm32v1-none/release/payee_vault.wasm"

log "Deploying the payee vault (owner=$OWNER_ADDR, fee_bps=$FEE_BPS)"
VAULT_ID=$(stellar contract deploy --wasm "$VAULT_WASM" --source-account "$RUN_ID-owner" --network testnet \
  -- --owner "$OWNER_ADDR" --fee_bps "$FEE_BPS")
echo "vault=$VAULT_ID"

log "Owner approves the keeper"
SET_KEEPER_OUT=$(invoke --id "$VAULT_ID" --source-account "$RUN_ID-owner" --network testnet \
  -- set_keeper --keeper "$KEEPER_ADDR" --allowed true)
SET_KEEPER_TX=$(echo "$SET_KEEPER_OUT" | grep -oE 'Signing transaction: [0-9a-f]+' | awk '{print $3}')

log "Fetching upstream one-way-channel at $UPSTREAM_COMMIT"
git clone --quiet https://github.com/stellar-experimental/one-way-channel.git "$UPSTREAM_DIR"
(cd "$UPSTREAM_DIR" && git checkout --quiet "$UPSTREAM_COMMIT" && stellar contract build --package channel >/dev/null)
CHANNEL_WASM="$UPSTREAM_DIR/target/wasm32v1-none/release/channel.wasm"

TOKEN=$(stellar contract id asset --asset native --network testnet)

log "Deploying the channel (to=$VAULT_ID, deposit=$DEPOSIT, waiting_period=$WAITING_PERIOD)"
CHANNEL_ID=$(stellar contract deploy --wasm "$CHANNEL_WASM" --source-account "$RUN_ID-payer" --network testnet \
  -- --token "$TOKEN" --from "$PAYER_ADDR" --commitment_key "$COMMITMENT_PUB_HEX" \
     --to "$VAULT_ID" --amount "$DEPOSIT" --refund_waiting_period "$WAITING_PERIOD")
echo "channel=$CHANNEL_ID"

log "Payer signs a commitment for $COMMIT_AMOUNT stroops, offline"
COMMITMENT_BYTES=$(invoke --id "$CHANNEL_ID" --source-account "$RUN_ID-payer" --network testnet \
  --send=no -- prepare_commitment --amount "$COMMIT_AMOUNT" | tr -d '"')
SIGNATURE=$(node "$ROOT/scripts/sign-commitment.mjs" "$COMMITMENT_SEED" "$COMMITMENT_BYTES")
echo "signature=$SIGNATURE"

log "Payer calls close_start"
CLOSE_START_OUT=$(invoke --id "$CHANNEL_ID" --source-account "$RUN_ID-payer" --network testnet \
  -- close_start)
CLOSE_START_TX=$(echo "$CLOSE_START_OUT" | grep -oE 'Signing transaction: [0-9a-f]+' | awk '{print $3}')
EFFECTIVE_LEDGER=$(echo "$CLOSE_START_OUT" | grep -oE 'effective_at_ledger: [0-9]+' | awk '{print $2}')
echo "close_start tx=$CLOSE_START_TX effective_at_ledger=$EFFECTIVE_LEDGER"

log "Keeper rescues, before the waiting period ends"
RESCUE_OUT=$(invoke --id "$VAULT_ID" --source-account "$RUN_ID-keeper" --network testnet \
  -- rescue --keeper "$KEEPER_ADDR" --channel "$CHANNEL_ID" --amount "$COMMIT_AMOUNT" --sig "$SIGNATURE")
RESCUE_TX=$(echo "$RESCUE_OUT" | grep -oE 'Signing transaction: [0-9a-f]+' | awk '{print $3}')
TO_OWNER=$(echo "$RESCUE_OUT" | grep -oE 'to_owner: "[0-9]+"' | grep -oE '[0-9]+')
KEEPER_FEE=$(echo "$RESCUE_OUT" | grep -oE 'keeper_fee: "[0-9]+"' | grep -oE '[0-9]+')
echo "rescue tx=$RESCUE_TX to_owner=$TO_OWNER keeper_fee=$KEEPER_FEE"

log "Waiting for ledger $EFFECTIVE_LEDGER so the payer can refund the rest"
while true; do
  CURRENT=$(curl -s -m 10 -X POST https://soroban-testnet.stellar.org/ \
    -H "Content-Type: application/json" \
    -d '{"jsonrpc":"2.0","id":1,"method":"getLatestLedger"}' 2>/dev/null \
    | grep -oE '"sequence":[0-9]+' | grep -oE '[0-9]+' || true)
  [ -n "$CURRENT" ] && [ "$CURRENT" -ge "$EFFECTIVE_LEDGER" ] && break
  sleep 10
done

log "Payer calls refund for the uncommitted remainder"
REFUND_OUT=$(invoke --id "$CHANNEL_ID" --source-account "$RUN_ID-payer" --network testnet \
  -- refund)
REFUND_TX=$(echo "$REFUND_OUT" | grep -oE 'Signing transaction: [0-9a-f]+' | awk '{print $3}')
REFUND_AMOUNT=$(echo "$REFUND_OUT" | grep -oE 'amount: "[0-9]+"' | grep -oE '[0-9]+')
echo "refund tx=$REFUND_TX amount=$REFUND_AMOUNT"

EXPECTED_REFUND=$((DEPOSIT - COMMIT_AMOUNT))
if [ "$REFUND_AMOUNT" != "$EXPECTED_REFUND" ]; then
  echo "MISMATCH: expected refund $EXPECTED_REFUND, got $REFUND_AMOUNT" >&2
  exit 1
fi

log "Done — appending to docs/PROOF.md"
{
  echo ""
  echo "## Reproduction run: $RUN_ID ($(date -u +%Y-%m-%dT%H:%M:%SZ))"
  echo ""
  echo "Via \`scripts/testnet-rescue.sh\`."
  echo ""
  echo "| Field | Value |"
  echo "| --- | --- |"
  echo "| Vault | \`$VAULT_ID\` |"
  echo "| Channel | \`$CHANNEL_ID\` |"
  echo "| set_keeper tx | \`$SET_KEEPER_TX\` |"
  echo "| close_start tx | \`$CLOSE_START_TX\` |"
  echo "| rescue tx | \`$RESCUE_TX\` (to_owner=$TO_OWNER, keeper_fee=$KEEPER_FEE) |"
  echo "| refund tx | \`$REFUND_TX\` (amount=$REFUND_AMOUNT) |"
} >> "$ROOT/docs/PROOF.md"

echo ""
echo "All checks passed: owner got $TO_OWNER, keeper got $KEEPER_FEE, payer got back $REFUND_AMOUNT."
