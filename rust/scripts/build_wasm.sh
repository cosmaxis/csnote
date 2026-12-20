#!/usr/bin/env bash
# Builds the wasm-bindgen package for lattis-core into rust/pkg/ (gitignored)
# and refreshes the committed TypeScript declarations at
# rust/crates/lattis-core/wasm/lattis_core.d.ts.
#
# Requires: rustup target add wasm32-unknown-unknown
#           cargo install wasm-bindgen-cli --version 0.2.130
set -euo pipefail

cd "$(dirname "$0")/.."

cargo build --release --target wasm32-unknown-unknown -p lattis-core --features wasm

mkdir -p pkg
wasm-bindgen \
  --target nodejs \
  --typescript \
  --out-dir pkg \
  --out-name lattis_core \
  target/wasm32-unknown-unknown/release/lattis_core.wasm

# The repository root package.json declares "type": "module"; the wasm-bindgen
# nodejs target emits CommonJS, so the output directory needs its own marker.
printf '{\n  "type": "commonjs"\n}\n' > pkg/package.json

# Keep the committed declarations in sync with the generated output.
cp pkg/lattis_core.d.ts crates/lattis-core/wasm/lattis_core.d.ts

echo "wasm package written to rust/pkg/ (nodejs target)"
echo "declarations refreshed at rust/crates/lattis-core/wasm/lattis_core.d.ts"
