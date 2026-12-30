import Foundation

/// Decoded `Note` JSON shared with the Rust core (`lattis_core::types::Note`)
/// and the desktop client (`types.ts`).
struct Note: Identifiable, Codable, Hashable {
    var id: String
    var title: String
    var content: String
    var summary: String
    var category: String
    var tags: [String]
    var pinned: Bool
    var createdAt: Int64
    var updatedAt: Int64
    var deletedAt: Int64?
    var sortRank: Double?
    var syncVersion: Int64?
    var syncAccountUid: String?
    var syncContentIncomplete: Bool?
    var aiStatus: String
    var security: NoteSecurity

    enum CodingKeys: String, CodingKey {
        case id, title, content, summary, category, tags, pinned
        case createdAt, updatedAt, deletedAt, sortRank
        case syncVersion, syncAccountUid, syncContentIncomplete
        case aiStatus, security
    }

    static let sample: [Note] = [
        Note(
            id: "welcome",
            title: "Welcome to Lattis",
            content: "This note lives in your encrypted local vault.\n\nUse Quick Capture to add a thought, Smart View to read it with structure, and seal it with the post-quantum vault to protect it.",
            summary: "Local-first notes with a post-quantum vault",
            category: "Ideas",
            tags: ["intro"],
            pinned: true,
            createdAt: 1_735_689_600_000,
            updatedAt: 1_735_689_600_000,
            deletedAt: nil,
            sortRank: nil,
            syncVersion: nil,
            syncAccountUid: nil,
            syncContentIncomplete: nil,
            aiStatus: "raw",
            security: NoteSecurity(sealed: false, locked: nil, cipherPayload: nil, ivBase64: nil, kemCiphertext: nil, kemKeyId: nil, contentDigest: nil, merkleBatchId: nil, sealedAt: nil)
        )
    ]
}

/// Mirrors `NoteSecurityMeta`.
struct NoteSecurity: Codable, Hashable {
    var sealed: Bool
    var locked: Bool?
    var cipherPayload: String?
    var ivBase64: String?
    var kemCiphertext: String?
    var kemKeyId: String?
    var contentDigest: String?
    var merkleBatchId: String?
    var sealedAt: Int64?

    enum CodingKeys: String, CodingKey {
        case sealed, locked, cipherPayload, ivBase64, kemCiphertext, kemKeyId, contentDigest, merkleBatchId, sealedAt
    }
}

extension Note {
    /// The title Smart View and the list show: the plaintext title for open
    /// notes, or a placeholder for sealed notes (whose plaintext is only
    /// available after unsealing).
    var displayTitle: String {
        if security.sealed && title.isEmpty {
            return "Sealed note"
        }
        return title.isEmpty ? "Untitled" : title
    }
}

extension Array where Element == Note {
    func encodedJSON() throws -> String {
        let data = try JSONEncoder().encode(self)
        return String(decoding: data, as: UTF8.self)
    }

    static func decoded(from json: String) throws -> [Note] {
        try JSONDecoder().decode([Note].self, from: Data(json.utf8))
    }
}
