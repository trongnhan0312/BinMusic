import CryptoKit
import Foundation
import Observation
import Security
import WebKit

extension Notification.Name {
    static let youTubeAuthDidChange = Notification.Name("com.binmusic.youTubeAuthDidChange")
}

@MainActor
@Observable
final class YouTubeAuthManager {
    static let shared = YouTubeAuthManager()

    var isLoggedIn: Bool = false
    var cookieHeader: String?
    var sapisid: String?
    /// Incremented whenever auth state changes or user requests a manual Home feed refresh.
    var authRevision: Int = 0

    private let keychainService = "com.binmusic.youtube.auth"
    private let cookieAccount = "youtube_cookie_header"
    private let sapisidAccount = "youtube_sapisid"

    private init() {
        loadFromKeychain()
    }

    // MARK: - Session Management

    func saveSession(cookieHeader: String, sapisid: String) {
        let trimmedCookie = cookieHeader.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedSapisid = sapisid.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedCookie.isEmpty, !trimmedSapisid.isEmpty else { return }

        writeKeychain(value: trimmedCookie, account: cookieAccount)
        writeKeychain(value: trimmedSapisid, account: sapisidAccount)

        self.cookieHeader = trimmedCookie
        self.sapisid = trimmedSapisid
        self.isLoggedIn = true
        self.authRevision += 1

        NotificationCenter.default.post(name: .youTubeAuthDidChange, object: nil)
    }

    /// Parses a manually pasted Cookie header string and saves it if `SAPISID` or `__Secure-3PAPISID` is found.
    @discardableResult
    func saveManualCookie(_ rawCookie: String) -> Bool {
        let cleaned = rawCookie
            .replacingOccurrences(of: "\n", with: "")
            .replacingOccurrences(of: "\r", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)

        guard !cleaned.isEmpty else { return false }

        let pairs = cleaned.split(separator: ";").map { $0.trimmingCharacters(in: .whitespaces) }
        var map: [String: String] = [:]
        for pair in pairs {
            if let eqIndex = pair.firstIndex(of: "=") {
                let key = String(pair[..<eqIndex]).trimmingCharacters(in: .whitespaces)
                let val = String(pair[pair.index(after: eqIndex)...]).trimmingCharacters(in: .whitespaces)
                if !key.isEmpty && !val.isEmpty {
                    map[key] = val
                }
            }
        }

        guard let extractedSapisid = map["SAPISID"] ?? map["__Secure-3PAPISID"], !extractedSapisid.isEmpty else {
            return false
        }

        saveSession(cookieHeader: cleaned, sapisid: extractedSapisid)
        return true
    }

    /// Builds YouTube InnerTube `SAPISIDHASH` Authorization header using `CryptoKit` (`Insecure.SHA1`).
    func makeAuthorizationHeader(origin: String) -> String? {
        guard let sapisid, !sapisid.isEmpty else { return nil }
        let timestamp = Int(Date().timeIntervalSince1970)
        let raw = "\(timestamp) \(sapisid) \(origin)"
        let digest = Insecure.SHA1.hash(data: Data(raw.utf8))
        let hash = digest.map { String(format: "%02x", $0) }.joined()
        return "SAPISIDHASH \(timestamp)_\(hash)"
    }

    func triggerHomeRefresh() {
        authRevision += 1
        NotificationCenter.default.post(name: .youTubeAuthDidChange, object: nil)
    }

    func logout() {
        deleteKeychain(account: cookieAccount)
        deleteKeychain(account: sapisidAccount)

        cookieHeader = nil
        sapisid = nil
        isLoggedIn = false
        authRevision += 1

        let dataStore = WKWebsiteDataStore.default()
        let allTypes = WKWebsiteDataStore.allWebsiteDataTypes()
        dataStore.removeData(ofTypes: allTypes, modifiedSince: .distantPast) {}

        NotificationCenter.default.post(name: .youTubeAuthDidChange, object: nil)
    }

    // MARK: - Keychain Helpers (Security Framework)

    private func loadFromKeychain() {
        let savedCookie = readKeychain(account: cookieAccount)
        let savedSapisid = readKeychain(account: sapisidAccount)
        if let savedCookie, !savedCookie.isEmpty,
           let savedSapisid, !savedSapisid.isEmpty {
            self.cookieHeader = savedCookie
            self.sapisid = savedSapisid
            self.isLoggedIn = true
        } else {
            self.cookieHeader = nil
            self.sapisid = nil
            self.isLoggedIn = false
        }
    }

    private func writeKeychain(value: String, account: String) {
        deleteKeychain(account: account)
        guard let data = value.data(using: .utf8) else { return }

        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: account,
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock
        ]
        SecItemAdd(query as CFDictionary, nil)
    }

    private func readKeychain(account: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess,
              let data = result as? Data,
              let string = String(data: data, encoding: .utf8) else {
            return nil
        }
        return string
    }

    private func deleteKeychain(account: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: account
        ]
        SecItemDelete(query as CFDictionary)
    }
}
