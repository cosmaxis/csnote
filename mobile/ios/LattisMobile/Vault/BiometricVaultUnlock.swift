import Foundation
import LocalAuthentication

/// Face ID / Touch ID gate in front of the vault key. The key itself lives in
/// the Keychain; this only decides whether the UI may read it at launch.
@MainActor
final class BiometricVaultUnlock: ObservableObject {
    enum Availability: Equatable {
        case faceID
        case touchID
        case none
    }

    @Published private(set) var isUnlocked = false
    @Published var lastError: String?

    let availability: Availability

    init() {
        let context = LAContext()
        var error: NSError?
        if context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error) {
            switch context.biometryType {
            case .faceID: availability = .faceID
            case .touchID: availability = .touchID
            default: availability = .none
            }
        } else {
            availability = .none
        }
    }

    var biometricName: String {
        switch availability {
        case .faceID: return "Face ID"
        case .touchID: return "Touch ID"
        case .none: return "device passcode"
        }
    }

    /// Prompts for Face ID / Touch ID (falling back to the device passcode when
    /// biometrics are unavailable) and marks the vault unlocked on success.
    func unlock() async -> Bool {
        let context = LAContext()
        context.localizedReason = "Unlock your Lattis vault"
        let policy: LAPolicy = availability == .none
            ? .deviceOwnerAuthentication
            : .deviceOwnerAuthenticationWithBiometrics
        do {
            let success = try await context.evaluatePolicy(
                policy,
                localizedReason: "Unlock your Lattis vault"
            )
            if success {
                isUnlocked = true
                lastError = nil
            }
            return success
        } catch {
            lastError = error.localizedDescription
            return false
        }
    }

    func lock() {
        isUnlocked = false
    }
}
