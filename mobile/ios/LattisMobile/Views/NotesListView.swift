import SwiftUI

/// Main "Notes" tab: search via the Rust BM25F/trigram engine, pinned section,
/// and the note list.
struct NotesListView: View {
    @ObservedObject var store: NotesStore
    @Binding var path: [Note]
    @State private var showingCapture = false

    var body: some View {
        NavigationStack(path: $path) {
            List {
                if !store.pinnedNotes.isEmpty && store.searchQuery.isEmpty {
                    Section("Pinned") {
                        ForEach(store.pinnedNotes) { note in
                            NavigationLink(value: note) {
                                NoteRow(note: note)
                            }
                        }
                    }
                }
                Section {
                    ForEach(store.visibleNotes) { note in
                        NavigationLink(value: note) {
                            NoteRow(note: note)
                        }
                    }
                } header: {
                    Text(store.searchQuery.isEmpty ? "Notes" : "Results")
                }
            }
            .searchable(text: $store.searchQuery, prompt: "Search notes, cat:, tag:, is:pinned")
            .navigationTitle("Lattis")
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        showingCapture = true
                    } label: {
                        Label("Quick Capture", systemImage: "plus.circle.fill")
                    }
                }
            }
            .sheet(isPresented: $showingCapture) {
                QuickCaptureView(store: store)
            }
            .navigationDestination(for: Note.self) { note in
                NoteDetailView(note: note, store: store)
            }
        }
    }
}

struct NoteRow: View {
    let note: Note

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Text(note.displayTitle).font(.headline).lineLimit(1)
                if note.security.sealed {
                    Image(systemName: "lock.shield").font(.caption).foregroundStyle(.purple)
                }
                if note.pinned {
                    Image(systemName: "pin.fill").font(.caption).foregroundStyle(.orange)
                }
            }
            if !note.summary.isEmpty {
                Text(note.summary).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
            }
            Text(note.updatedAt.relativeLabel).font(.caption).foregroundStyle(.tertiary)
        }
    }
}

extension Int64 {
    /// "2 hours ago"-style label for note timestamps (milliseconds).
    var relativeLabel: String {
        let date = Date(timeIntervalSince1970: Double(self) / 1000)
        return date.formatted(.relative(presentation: .named))
    }
}
