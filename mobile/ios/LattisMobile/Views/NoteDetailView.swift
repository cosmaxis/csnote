import SwiftUI

/// Note detail with the post-quantum seal/unseal toggle and Smart View preview.
struct NoteDetailView: View {
    let note: Note
    @ObservedObject var store: NotesStore

    private var current: Note {
        store.notes.first(where: { $0.id == note.id }) ?? note
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if current.security.sealed {
                    Label("Sealed with ML-KEM-768 + AES-256-GCM", systemImage: "lock.shield.fill")
                        .font(.caption).foregroundStyle(.purple)
                    if let ciphertext = current.security.cipherPayload {
                        Text("Ciphertext \(ciphertext.prefix(48))…")
                            .font(.system(.caption, design: .monospaced))
                            .foregroundStyle(.secondary)
                    }
                    Button {
                        store.toggleSeal(for: current)
                    } label: {
                        Label("Unseal note", systemImage: "lock.open")
                    }
                    .buttonStyle(.borderedProminent)
                } else {
                    SmartViewDocumentView(document: SmartViewDocument.parse(current.content))
                    Button {
                        store.toggleSeal(for: current)
                    } label: {
                        Label("Seal note with PQ vault", systemImage: "lock.shield")
                    }
                    .buttonStyle(.bordered)
                }
            }
            .padding()
        }
        .navigationTitle(current.displayTitle)
        .navigationBarTitleDisplayMode(.inline)
    }
}
