#!/usr/bin/env bash
# Declare and deploy the Lattis Starknet contracts via sncast.
#
# Credentials come exclusively from the environment and from the local sncast
# account store — never hardcode private keys here or anywhere in the repo.
#
# Required env vars:
#   STARKNET_RPC_URL   RPC endpoint (Sepolia or Mainnet)
#   SNCAST_ACCOUNT     account name in the sncast accounts file
#                      (create one first: `sncast account create --name deployer --url $STARKNET_RPC_URL`)
#   OWNER_ADDRESS      admin/owner address for LattisAIComputeBilling
#
# Optional env vars:
#   STRK_TOKEN_ADDRESS defaults to canonical STRK (same on Mainnet and Sepolia)
#   SNCAST_ACCOUNTS_FILE  overrides the default accounts file location
#
# Usage:  source .env && ./scripts/deploy.sh
set -euo pipefail

cd "$(dirname "$0")/.."

: "${STARKNET_RPC_URL:?set STARKNET_RPC_URL}"
: "${SNCAST_ACCOUNT:?set SNCAST_ACCOUNT}"
: "${OWNER_ADDRESS:?set OWNER_ADDRESS}"

STRK_TOKEN_ADDRESS="${STRK_TOKEN_ADDRESS:-0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d}"

ACCOUNT_ARGS=(--account "$SNCAST_ACCOUNT")
if [[ -n "${SNCAST_ACCOUNTS_FILE:-}" ]]; then
    ACCOUNT_ARGS+=(--accounts-file "$SNCAST_ACCOUNTS_FILE")
fi

echo "==> scarb build"
scarb build

declare_contract() {
    local name="$1"
    echo "==> declaring $name"
    sncast "${ACCOUNT_ARGS[@]}" declare \
        --contract-name "$name" \
        --url "$STARKNET_RPC_URL"
}

echo "==> LattisIntegrityRegistry"
REGISTRY_DECLARE_OUT="$(declare_contract LattisIntegrityRegistry)"
echo "$REGISTRY_DECLARE_OUT"
REGISTRY_CLASS_HASH="$(echo "$REGISTRY_DECLARE_OUT" | grep -i 'class_hash' | tail -1 | awk '{print $NF}')"
: "${REGISTRY_CLASS_HASH:?could not parse registry class hash}"

echo "==> deploying LattisIntegrityRegistry (no constructor args)"
sncast "${ACCOUNT_ARGS[@]}" deploy \
    --class-hash "$REGISTRY_CLASS_HASH" \
    --url "$STARKNET_RPC_URL"

echo "==> LattisAIComputeBilling"
BILLING_DECLARE_OUT="$(declare_contract LattisAIComputeBilling)"
echo "$BILLING_DECLARE_OUT"
BILLING_CLASS_HASH="$(echo "$BILLING_DECLARE_OUT" | grep -i 'class_hash' | tail -1 | awk '{print $NF}')"
: "${BILLING_CLASS_HASH:?could not parse billing class hash}"

echo "==> deploying LattisAIComputeBilling (owner=$OWNER_ADDRESS token=$STRK_TOKEN_ADDRESS)"
sncast "${ACCOUNT_ARGS[@]}" deploy \
    --class-hash "$BILLING_CLASS_HASH" \
    --constructor-calldata "$OWNER_ADDRESS" "$STRK_TOKEN_ADDRESS" \
    --url "$STARKNET_RPC_URL"

echo "==> done. Record the class hashes and contract addresses printed above."
