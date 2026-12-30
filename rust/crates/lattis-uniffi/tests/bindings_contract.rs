//! Contract tests for the generated Swift and Kotlin bindings.
//!
//! `uniffi-bindgen generate` runs from the crate's Rust sources (no native
//! Swift/Kotlin toolchain needed) and the output is checked two ways:
//! 1. every exported Rust symbol appears in the generated Swift and Kotlin
//!    surfaces, so a Rust API change cannot silently ship stale bindings;
//! 2. the committed bindings under `mobile/` are exactly what the generator
//!    produces for the current sources; regenerate with
//!    `rust/crates/lattis-uniffi/scripts/generate-bindings.sh` when this fails.
//!
//! Native compilation of the generated bindings is done in CI (`mobile-bindings`
//! job on macOS with Xcode; the Kotlin/Android compile gate needs the Android
//! SDK and is documented in `mobile/android/README.md`).

use std::path::{Path, PathBuf};
use std::process::Command;

fn repo_root() -> PathBuf {
    // CARGO_MANIFEST_DIR = <repo>/rust/crates/lattis-uniffi
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(3)
        .expect("crate lives under <repo>/rust/crates/lattis-uniffi")
        .to_path_buf()
}

fn generate(out_dir: &Path) {
    // `cargo test -p lattis-uniffi` builds the `uniffi-bindgen` binary of this
    // crate because `cli` is a default feature; no extra toolchain is needed.
    let status = Command::new(env!("CARGO_BIN_EXE_uniffi-bindgen"))
        .args([
            "generate",
            "src:lattis-uniffi",
            "--language",
            "swift",
            "--language",
            "kotlin",
            "--out-dir",
            out_dir.to_str().unwrap(),
            "--no-format",
        ])
        .current_dir(repo_root().join("rust"))
        .status()
        .unwrap_or_else(|error| panic!("run {}: {error}", env!("CARGO_BIN_EXE_uniffi-bindgen")));
    assert!(
        status.success(),
        "uniffi-bindgen generate failed (source: {} -> {})",
        repo_root().join("rust/crates/lattis-uniffi").display(),
        out_dir.display()
    );
}

/// Exported Rust functions and the camelCase names UniFFI gives them in
/// Swift/Kotlin. Keep in sync with `src/lib.rs` (checked by the test below).
const EXPORTED_FUNCTIONS: &[&str] = &[
    "generateVaultKeypair",
    "isFips203KeyPair",
    "keyFingerprint",
    "kem768Encapsulate",
    "kem768Decapsulate",
    "sealNote",
    "unsealNote",
    "exportBackup",
    "importBackup",
    "isTombstoneExpired",
    "classifyUploadStatus",
    "applySyncDownload",
    "normalizeSyncPage",
    "resolveConflict",
    "nowMillis",
    "sha256Hex",
    "computeNoteDigest",
    "tombstoneRetentionDays",
    "tombstoneRetentionMs",
    "trashRetentionDays",
    "conflictStatus",
    "goneStatus",
];

const EXPORTED_TYPES: &[&str] = &[
    "SearchEngine",
    "CrdtDoc",
    "TombstoneRegistry",
    "KemEncapsulation",
    "SealedPlaintext",
    "BackupContents",
    "SyncVersion",
    "ExpectedVersion",
    "SyncConflict",
    "Tombstone",
    "SyncPageResult",
    "SyncNote",
    "SyncDownloadPage",
    "TombstoneEntry",
    "SyncUploadOutcome",
];

#[test]
fn generated_swift_and_kotlin_cover_every_exported_symbol() {
    let out = tempdir("swift-kotlin");
    generate(&out);

    let swift = std::fs::read_to_string(out.join("LattisUniffi.swift")).expect("Swift bindings");
    let kotlin_path = out.join("com/cosmaxis/lattis/uniffi/lattis_uniffi.kt");
    let kotlin = std::fs::read_to_string(&kotlin_path).expect("Kotlin bindings");
    let header = std::fs::read_to_string(out.join("lattis_uniffiFFI.h")).expect("C header");
    let modulemap =
        std::fs::read_to_string(out.join("lattis_uniffiFFI.modulemap")).expect("modulemap");
    assert!(modulemap.contains("lattis_uniffiFFI"));
    assert!(header.contains("uniffi_lattis_uniffi_fn_func_seal_note"));

    for function in EXPORTED_FUNCTIONS {
        assert!(
            swift.contains(&format!("public func {function}(")),
            "Swift bindings missing function {function}"
        );
        assert!(
            kotlin.contains(&format!("fun `{function}`(")),
            "Kotlin bindings missing function {function}"
        );
    }
    for type_name in EXPORTED_TYPES {
        assert!(
            swift.contains(&format!("class {type_name}"))
                || swift.contains(&format!("enum {type_name}"))
                || swift.contains(&format!("struct {type_name}")),
            "Swift bindings missing type {type_name}"
        );
        assert!(
            kotlin.contains(&format!("class {type_name}"))
                || kotlin.contains(&format!("enum class {type_name}")),
            "Kotlin bindings missing type {type_name}"
        );
    }

    // UniFFI maps the exported error enum to `LattisError` in Swift and
    // `LattisException` in Kotlin.
    assert!(swift.contains("enum LattisError"), "Swift bindings missing LattisError");
    assert!(kotlin.contains("class LattisException"), "Kotlin bindings missing LattisException");

    // Object methods are part of the surface too.
    for method in ["seal_note", "unseal_note", "export_backup", "import_backup", "apply_sync_download", "normalize_sync_page"] {
        assert!(
            header.contains(&format!("uniffi_lattis_uniffi_fn_func_{method}")),
            "C header missing FFI symbol for {method}"
        );
    }
    // Kotlin binds the native library by its cdylib name from uniffi.toml.
    assert!(kotlin.contains("lattis_uniffi"), "Kotlin bindings must load liblattis_uniffi");
    assert!(kotlin.contains("package com.cosmaxis.lattis.uniffi"));
}

#[test]
fn committed_mobile_bindings_match_the_generator() {
    let out = tempdir("committed");
    generate(&out);
    let root = repo_root();

    let pairs = [
        (
            out.join("LattisUniffi.swift"),
            root.join("mobile/ios/LattisMobile/Generated/LattisUniffi.swift"),
        ),
        (
            out.join("lattis_uniffiFFI.h"),
            root.join("mobile/ios/LattisMobile/Generated/lattis_uniffiFFI.h"),
        ),
        (
            out.join("lattis_uniffiFFI.modulemap"),
            root.join("mobile/ios/LattisMobile/Generated/lattis_uniffiFFI.modulemap"),
        ),
        (
            out.join("com/cosmaxis/lattis/uniffi/lattis_uniffi.kt"),
            root.join("mobile/android/app/src/main/java/com/cosmaxis/lattis/uniffi/lattis_uniffi.kt"),
        ),
    ];
    for (generated, committed) in pairs {
        let fresh = std::fs::read_to_string(&generated).expect("generated binding");
        let installed = std::fs::read_to_string(&committed)
            .unwrap_or_else(|error| panic!("missing committed binding {}: {error}", committed.display()));
        assert_eq!(
            installed, fresh,
            "{} is stale; run rust/crates/lattis-uniffi/scripts/generate-bindings.sh",
            committed.display()
        );
    }
}

fn tempdir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "lattis-uniffi-contract-{name}-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}
