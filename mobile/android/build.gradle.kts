// Top-level Gradle build for the Lattis Android shell.
// Requires Android Studio / Android SDK (compileSdk 35) and the Android NDK for
// the native library: rust/crates/lattis-uniffi/scripts/build-mobile-libs.sh android
plugins {
    id("com.android.application") version "8.7.3" apply false
    id("org.jetbrains.kotlin.android") version "2.1.20" apply false
    id("org.jetbrains.kotlin.plugin.compose") version "2.1.20" apply false
}
