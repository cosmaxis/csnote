import Foundation
import Security

/// Stores the workspace post-quantum key pair (`PqKeyPairMeta` JSON) in the
/// iOS Keychain. The secret key material never touches UserDefaults, files or
/// the shared cloud document: synced notes carry ciphertext only.
struct KeychainPQKeyStore {
    static let service = "com.cosmaxis.lattis.pq-keypair"
    static let account = "workspace-pq-keypair"

    enum StoreError: LocalizedError {
        case unhandled(OSStatus)
        case missing
        case encoding

        var errorDescription: String? {
            switch self {
            case .unhandled(let status): return "Keychain error \(status)"
            case .missing: return "No workspace key found in the Keychain."
            case .encoding: return "Stored key material is not valid UTF-8."
            }
        }
    }

    /// Reads the stored `PqKeyPairMeta` JSON, or `nil` when none exists yet.
    func loadKeyPairJSON() throws -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw StoreError.unhandled(status) }
        guard let data = item as? Data, let json = String(data: data, encoding: .utf8) else {
            throw StoreError.encoding
        }
        return json
    }

    /// Saves (or replaces) the key pair. The item is device-only and becomes
    /// readable only after the first unlock (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`).
    func saveKeyPairJSON(_ json: String) throws {
        guard let data = json.data(using: .utf8) else { throw StoreError.encoding }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        ]
        let status = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            var add = query
            add.merge(attributes) { _, new in new }
            let addStatus = SecItemAdd(add as CFDictionary, nil)
            guard addStatus == errSecSuccess else { throw StoreError.unhandled(addStatus) }
        } else if status != errSecSuccess {
            throw StoreError.unhandled(status)
        }
    }

    /// Removes the stored key pair (used by "Reset vault").
    func deleteKeyPair() throws {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw StoreError.unhandled(status)
        }
    }
}
