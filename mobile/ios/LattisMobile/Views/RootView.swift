import SwiftUI

/// App shell: biometric unlock gate, then the Notes / Smart View / Vault tabs.
struct RootView: View {
    @StateObject private var store = NotesStore()
    @StateObject private var unlock = BiometricVaultUnlock()
    @State private var path: [Note] = []
    @State private var showingBackup = false
    @State private var backupPassphrase = ""
    @State private var backupEnvelope = ""
    @State private var importEnvelope = ""
    @State private var backupStatus = ""
    @State private var backupError = ""
    @State private var keyFingerprint = ""

    var body: some View {
        Group {
            if unlock.isUnlocked {
                TabView {
                    NotesListView(store: store, path: $path)
                        .tabItem { Label("Notes", systemImage: "note.text") }
                    SmartViewScreen(store: store)
                        .tabItem { Label("Smart View", systemImage: "list.bullet.rectangle") }
                    vaultTab
                        .tabItem { Label("Vault", systemImage: "lock.shield") }
                }
                .onAppear {
                    if keyFingerprint.isEmpty,
                       let keyPairJSON = try? LattisCoreBridge.loadOrCreateKeyPair() {
                        keyFingerprint = (try? keyFingerprint(keyPairJson: keyPairJSON)) ?? ""
                    }
                }
            } else {
                LockScreenView(unlock: unlock)
            }
        }
    }

    private var vaultTab: some View {
        NavigationStack {
            Form {
                Section("Post-quantum vault") {
                    LabeledContent("Algorithm", value: "ML-KEM-768 + SLH-DSA")
                    LabeledContent("Key storage", value: "iOS Keychain (device only)")
                    if !keyFingerprint.isEmpty {
                        LabeledContent("Key fingerprint") {
                            Text(keyFingerprint.prefix(16) + "…").font(.system(.footnote, design: .monospaced))
                        }
                    }
                    Button("Lock vault") { unlock.lock() }
                }
                Section("Encrypted backup") {
                    SecureField("Backup passphrase (min 8 chars)", text: $backupPassphrase)
                    Button("Export encrypted backup") {
                        do {
                            backupEnvelope = try LattisCoreBridge.exportBackup(passphrase: backupPassphrase, notes: store.notes)
                            backupStatus = "Backup exported (\(backupEnvelope.count) bytes)"
                            backupError = ""
                        } catch {
                            backupError = error.localizedDescription
                        }
                    }
                    .disabled(backupPassphrase.count < 8)
                    if !backupEnvelope.isEmpty {
                        Text("Copy this envelope somewhere safe:").font(.caption).foregroundStyle(.secondary)
                        TextEditor(text: $backupEnvelope)
                            .font(.system(.caption, design: .monospaced))
                            .frame(minHeight: 72)
                            .textSelection(.enabled)
                    }
                    // Import from an external envelope (paste the export output
                    // from another device, or the envelope exported above).
                    TextEditor(text: $importEnvelope)
                        .font(.system(.caption, design: .monospaced))
                        .frame(minHeight: 72)
                        .overlay(alignment: .topLeading) {
                            if importEnvelope.isEmpty {
                                Text("Paste a backup envelope to import")
                                    .font(.caption).foregroundStyle(.tertiary)
                                    .padding(.top, 8).padding(.leading, 5)
                                    .allowsHitTesting(false)
                            }
                        }
                    Button("Import backup envelope") {
                        do {
                            let notes = try LattisCoreBridge.importBackup(passphrase: backupPassphrase, envelopeJSON: importEnvelope.trimmingCharacters(in: .whitespacesAndNewlines))
                            store.notes = notes
                            backupStatus = "Imported \(notes.count) notes"
                            backupError = ""
                        } catch {
                            backupError = error.localizedDescription
                        }
                    }
                    .disabled(backupPassphrase.count < 8 || importEnvelope.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    if !backupStatus.isEmpty {
                        Text(backupStatus).font(.caption).foregroundStyle(.secondary)
                    }
                    if !backupError.isEmpty {
                        Text(backupError).font(.caption).foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("Vault")
        }
    }
}

/// Face ID / Touch ID lock screen shown until the vault is unlocked.
struct LockScreenView: View {
    @ObservedObject var unlock: BiometricVaultUnlock

    var body: some View {
        VStack(spacing: 18) {
            Image(systemName: "lock.shield.fill")
                .font(.system(size: 56))
                .foregroundStyle(.purple)
            Text("Lattis is locked").font(.title2).bold()
            Text("Unlock with \(unlock.biometricName) to read your post-quantum vault.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
            Button {
                Task { _ = await unlock.unlock() }
            } label: {
                Label("Unlock with \(unlock.biometricName)", systemImage: "faceid")
                    .padding(.horizontal, 8)
            }
            .buttonStyle(.borderedProminent)
            if let error = unlock.lastError {
                Text(error).font(.caption).foregroundStyle(.red)
            }
        }
        .padding(32)
        .task {
            _ = await unlock.unlock()
        }
    }
}
