#!/usr/bin/env bash
# Declare and deploy the Lattis Starknet contracts via sncast (0.65+).
#
# Credentials come exclusively from the environment and from the local sncast
# account store — never hardcode private keys here or anywhere in the repo.
#
# Configuration: copy contracts/.env.example to contracts/.env, fill it in,
# then simply run `./scripts/deploy.sh` — the script loads contracts/.env
# itself (with `set -a`, so the variables reach the sncast child processes).
# When contracts/.env exists, its assignments win over the shell environment.
#
# Required env vars:
#   STARKNET_RPC_URL   RPC endpoint (Sepolia or Mainnet)
#   SNCAST_ACCOUNT     account name in the sncast accounts file
#                      (create one first: `sncast account create --name deployer --url $STARKNET_RPC_URL`)
#   OWNER_ADDRESS      admin/owner address for LattisAIComputeBilling
#
# Optional env vars:
#   STRK_TOKEN_ADDRESS    defaults to canonical STRK (same on Mainnet and Sepolia)
#   SNCAST_ACCOUNTS_FILE  overrides the default accounts file location
#   SNCAST_WAIT_TIMEOUT   seconds before --wait gives up on a transaction
#   LATTIS_DEPLOY_ENV     path of the env file to load (default: contracts/.env)
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR/.."

ENV_FILE="${LATTIS_DEPLOY_ENV:-$PWD/.env}"
if [[ -f "$ENV_FILE" ]]; then
    echo "==> loading env from $ENV_FILE"
    set -a
    # shellcheck disable=SC1090
    source "$ENV_FILE"
    set +a
fi

for cmd in sncast jq scarb; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
        echo "error: '$cmd' not found in PATH — install it first" >&2
        exit 1
    fi
done

: "${STARKNET_RPC_URL:?set STARKNET_RPC_URL (see contracts/.env.example)}"
: "${SNCAST_ACCOUNT:?set SNCAST_ACCOUNT (see contracts/.env.example)}"
: "${OWNER_ADDRESS:?set OWNER_ADDRESS (see contracts/.env.example)}"

STRK_TOKEN_ADDRESS="${STRK_TOKEN_ADDRESS:-0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d}"

# --json makes output machine-readable; --wait blocks until each transaction
# is accepted or rejected, so a dependent step never runs against a pending
# declaration. Both are global sncast options and must precede the subcommand.
SNCAST_GLOBAL_ARGS=(--json --wait --account "$SNCAST_ACCOUNT")
if [[ -n "${SNCAST_ACCOUNTS_FILE:-}" ]]; then
    SNCAST_GLOBAL_ARGS+=(--accounts-file "$SNCAST_ACCOUNTS_FILE")
fi
if [[ -n "${SNCAST_WAIT_TIMEOUT:-}" ]]; then
    SNCAST_GLOBAL_ARGS+=(--wait-timeout "$SNCAST_WAIT_TIMEOUT")
fi

# `sncast deploy --contract-name` builds the artifacts, declares the class
# (waiting for acceptance internally even without --wait, and tolerating an
# already-declared class), and only then deploys — the declare/deploy ordering
# cannot be violated by construction.
deploy_contract() {
    local name="$1"
    shift

    echo "==> declaring and deploying $name"
    local out
    out="$(sncast "${SNCAST_GLOBAL_ARGS[@]}" deploy \
        --contract-name "$name" \
        "$@" \
        --url "$STARKNET_RPC_URL")"
    echo "$out"

    # stdout is a stream of JSON objects (warnings, explorer-link
    # notifications, the command response); select the deploy response.
    local address
    address="$(printf '%s\n' "$out" | jq -r '
        select(.type == "response" and .command == "deploy")
        | .contract_address // empty
    ' | tail -n 1)"
    if [[ ! "$address" =~ ^0x[0-9a-fA-F]+$ ]]; then
        echo "error: could not parse contract address for $name from sncast output" >&2
        exit 1
    fi
    echo "==> $name deployed at $address"
}

deploy_contract LattisIntegrityRegistry

deploy_contract LattisAIComputeBilling \
    --constructor-calldata "$OWNER_ADDRESS" "$STRK_TOKEN_ADDRESS"

echo "==> done. Record the contract addresses printed above."
