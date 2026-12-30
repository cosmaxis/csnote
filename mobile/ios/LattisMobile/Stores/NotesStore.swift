import Foundation

/// In-memory note store for the shell. Local persistence and cloud sync are
/// wired to the same Rust core (`applySyncDownload`, `resolveConflict`,
/// `classifyUploadStatus`) in the next milestone.
@MainActor
final class NotesStore: ObservableObject {
    @Published var notes: [Note] = Note.sample
    @Published var searchQuery = ""
    @Published var errorMessage: String?

    var pinnedNotes: [Note] {
        notes.filter(\.pinned).sorted { $0.updatedAt > $1.updatedAt }
    }

    var visibleNotes: [Note] {
        let query = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else {
            return notes.sorted { $0.updatedAt > $1.updatedAt }
        }
        if let hits = try? LattisCoreBridge.search(notes: notes, query: query), !hits.isEmpty {
            return hits
        }
        return notes
            .filter { $0.displayTitle.localizedCaseInsensitiveContains(query) || $0.content.localizedCaseInsensitiveContains(query) }
            .sorted { $0.updatedAt > $1.updatedAt }
    }

    /// Quick Capture: stores the draft as a new note at the top of the list.
    @discardableResult
    func quickCapture(text: String, title: String? = nil) -> Note {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let firstLine = trimmed.components(separatedBy: .newlines).first ?? ""
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let note = Note(
            id: UUID().uuidString.lowercased(),
            title: title?.isEmpty == false ? title! : String(firstLine.prefix(80)),
            content: trimmed,
            summary: "",
            category: "Uncategorized",
            tags: [],
            pinned: false,
            createdAt: now,
            updatedAt: now,
            deletedAt: nil,
            sortRank: nil,
            syncVersion: nil,
            syncAccountUid: nil,
            syncContentIncomplete: nil,
            aiStatus: "raw",
            security: NoteSecurity(sealed: false, locked: nil, cipherPayload: nil, ivBase64: nil, kemCiphertext: nil, kemKeyId: nil, contentDigest: nil, merkleBatchId: nil, sealedAt: nil)
        )
        notes.insert(note, at: 0)
        return note
    }

    func toggleSeal(for note: Note) {
        do {
            if note.security.sealed {
                let plaintext = try LattisCoreBridge.unseal(note: note)
                guard let index = notes.firstIndex(where: { $0.id == note.id }) else { return }
                notes[index].title = plaintext.title
                notes[index].content = plaintext.content
                notes[index].summary = plaintext.summary
                notes[index].category = plaintext.category
                notes[index].tags = plaintext.tags
                notes[index].security = NoteSecurity(sealed: false, locked: nil, cipherPayload: nil, ivBase64: nil, kemCiphertext: nil, kemKeyId: nil, contentDigest: nil, merkleBatchId: nil, sealedAt: nil)
            } else {
                let sealed = try LattisCoreBridge.seal(note: note)
                guard let index = notes.firstIndex(where: { $0.id == note.id }) else { return }
                notes[index] = sealed
            }
            errorMessage = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
