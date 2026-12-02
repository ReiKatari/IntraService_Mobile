import Foundation
import Security

enum KeychainStorage {
    private static let service = "com.lantaservice.intra.auth"
    private static let credsKey = "remembered_credentials"
    private static let sessionKey = "active_session"

    struct RememberedCreds: Codable {
        let login: String
        let password: String
        let rememberMe: Bool
    }

    static func saveRememberedCreds(_ creds: RememberedCreds) {
        saveCodable(creds, account: credsKey)
    }

    static func loadRememberedCreds() -> RememberedCreds? {
        loadCodable(RememberedCreds.self, account: credsKey)
    }

    static func saveSession(_ session: UserSession) {
        saveCodable(session, account: sessionKey)
    }

    static func loadSession() -> UserSession? {
        loadCodable(UserSession.self, account: sessionKey)
    }

    static func clearSession() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: sessionKey
        ]
        SecItemDelete(query as CFDictionary)
    }

    private static func saveCodable<T: Encodable>(_ value: T, account: String) {
        guard let data = try? JSONEncoder().encode(value) else { return }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        SecItemDelete(query as CFDictionary)
        var attrs = query
        attrs[kSecValueData as String] = data
        attrs[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        SecItemAdd(attrs as CFDictionary, nil)
    }

    private static func loadCodable<T: Decodable>(_ type: T.Type, account: String) -> T? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var ref: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &ref)
        guard status == errSecSuccess, let data = ref as? Data else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }
}
