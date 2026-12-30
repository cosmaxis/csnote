#!/usr/bin/env bash
# Generates the UniFFI Swift and Kotlin bindings for lattis-uniffi from the
# Rust sources and installs them into the mobile app scaffolds.
#
#   rust/crates/lattis-uniffi/scripts/generate-bindings.sh
#
# Requirements: Rust toolchain (cargo). The generated files are committed under
# mobile/ios/LattisMobile/Generated and
# mobile/android/app/src/main/java/com/cosmaxis/lattis/uniffi so the app
# projects build without running UniFFI themselves.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CRATE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
RUST_DIR="$(cd "$CRATE_DIR/../.." && pwd)"
REPO_DIR="$(cd "$RUST_DIR/.." && pwd)"

OUT_DIR="${1:-$(mktemp -d)}"
mkdir -p "$OUT_DIR"

echo "==> building uniffi-bindgen (lattis-uniffi --features cli)"
(cd "$RUST_DIR" && cargo run --quiet -p lattis-uniffi --bin uniffi-bindgen -- \
  generate src:lattis-uniffi \
  --language swift --language kotlin \
  --out-dir "$OUT_DIR" --no-format)

IOS_DIR="$REPO_DIR/mobile/ios/LattisMobile/Generated"
ANDROID_DIR="$REPO_DIR/mobile/android/app/src/main/java/com/cosmaxis/lattis/uniffi"
mkdir -p "$IOS_DIR" "$ANDROID_DIR"

echo "==> installing Swift bindings into $IOS_DIR"
cp "$OUT_DIR/LattisUniffi.swift" "$OUT_DIR/lattis_uniffiFFI.h" "$OUT_DIR/lattis_uniffiFFI.modulemap" "$IOS_DIR/"

echo "==> installing Kotlin bindings into $ANDROID_DIR"
cp "$OUT_DIR/com/cosmaxis/lattis/uniffi/lattis_uniffi.kt" "$ANDROID_DIR/"

echo "Done. Swift: $IOS_DIR/LattisUniffi.swift  Kotlin: $ANDROID_DIR/lattis_uniffi.kt"
