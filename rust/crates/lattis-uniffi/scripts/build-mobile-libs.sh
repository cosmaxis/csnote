#!/usr/bin/env bash
# Cross-compiles lattis-uniffi for the mobile targets and packages the native
# libraries for the iOS and Android app scaffolds.
#
# Usage:
#   rust/crates/lattis-uniffi/scripts/build-mobile-libs.sh [ios|android|all]
#
# Prerequisites (not installed by this script):
#   - Rust targets: rustup target add aarch64-apple-ios aarch64-apple-ios-sim aarch64-linux-android armv7-linux-androideabi x86_64-linux-android
#   - iOS: Xcode command line tools (xcodebuild, lipo) on macOS.
#   - Android: ANDROID_NDK_HOME (NDK r26+) and cargo-ndk
#       cargo install cargo-ndk
#   - Bindings: run generate-bindings.sh once after changing the Rust API.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CRATE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
RUST_DIR="$(cd "$CRATE_DIR/../.." && pwd)"
REPO_DIR="$(cd "$RUST_DIR/.." && pwd)"
TARGET="${1:-all}"
PROFILE="${PROFILE:-release}"

build_ios() {
  if [[ "$(uname -s)" != "Darwin" ]]; then
    echo "iOS libraries (XCFramework) can only be built on macOS with Xcode." >&2
    return 1
  fi
  echo "==> building lattis-uniffi for iOS (aarch64-apple-ios + aarch64-apple-ios-sim)"
  (cd "$RUST_DIR" && cargo build -p lattis-uniffi --target aarch64-apple-ios --"$PROFILE")
  (cd "$RUST_DIR" && cargo build -p lattis-uniffi --target aarch64-apple-ios-sim --"$PROFILE")

  local out="$REPO_DIR/mobile/ios/LattisFFI.xcframework"
  rm -rf "$out"
  mkdir -p "$out/ios-arm64" "$out/ios-simulator-arm64"
  cp "$RUST_DIR/target/aarch64-apple-ios/$PROFILE/liblattis_uniffi.a" "$out/ios-arm64/"
  cp "$RUST_DIR/target/aarch64-apple-ios-sim/$PROFILE/liblattis_uniffi.a" "$out/ios-simulator-arm64/"
  cat > "$out/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundlePackageType</key><string>XFWK</string>
  <key>XCFrameworkFormatVersion</key><string>1.0</string>
  <key>AvailableLibraries</key><array>
    <dict><key>LibraryIdentifier</key><string>ios-arm64</string>
      <key>LibraryPath</key><string>liblattis_uniffi.a</string>
      <key>SupportedArchitectures</key><array><string>arm64</string></array>
      <key>SupportedPlatform</key><string>ios</string></dict>
    <dict><key>LibraryIdentifier</key><string>ios-simulator-arm64</string>
      <key>LibraryPath</key><string>liblattis_uniffi.a</string>
      <key>SupportedArchitectures</key><array><string>arm64</string></array>
      <key>SupportedPlatform</key><string>ios</string>
      <key>SupportedPlatformVariant</key><string>simulator</string></dict>
  </array>
</dict></plist>
PLIST
  echo "XCFramework: $out"
}

build_android() {
  if [[ -z "${ANDROID_NDK_HOME:-}" ]]; then
    echo "ANDROID_NDK_HOME is not set; install the Android NDK (r26+) and cargo-ndk." >&2
    return 1
  fi
  if ! command -v cargo-ndk >/dev/null 2>&1; then
    echo "cargo-ndk is not installed: cargo install cargo-ndk" >&2
    return 1
  fi
  echo "==> building lattis-uniffi for Android (arm64-v8a, armeabi-v7a, x86_64)"
  (cd "$RUST_DIR" && cargo ndk -t arm64-v8a -t armeabi-v7a -t x86_64 \
    -o "$REPO_DIR/mobile/android/app/src/main/jniLibs" \
    build -p lattis-uniffi --"$PROFILE")
  echo "JNI libs: $REPO_DIR/mobile/android/app/src/main/jniLibs"
}

case "$TARGET" in
  ios) build_ios ;;
  android) build_android ;;
  all) build_ios; build_android ;;
  *) echo "usage: $0 [ios|android|all]" >&2; exit 2 ;;
esac
