import Foundation
import YouTubeKit

enum AudioStreamResolverError: LocalizedError {
    case noPlayableStreamFound
    case invalidCustomAPIURL
    case customAPIFailed(String)

    var errorDescription: String? {
        switch self {
        case .noPlayableStreamFound:
            return "Không tìm thấy luồng âm thanh tương thích cho bài hát này."
        case .invalidCustomAPIURL:
            return "Địa chỉ Custom API URL không hợp lệ."
        case .customAPIFailed(let reason):
            return "Lỗi Custom API: \(reason)"
        }
    }
}

actor AudioStreamResolver {
    static let shared = AudioStreamResolver()
    static let customApiBaseURLKey = "customApiBaseURL"

    private struct CachedEntry {
        let url: URL
        let expiresAt: Date
    }

    private struct CustomAPIResponse: Decodable {
        let stream_url: String
    }

    private var cache: [String: CachedEntry] = [:]
    private var inFlightTasks: [String: Task<URL, Error>] = [:]
    private let cacheTTL: TimeInterval = 25 * 60 // 25 minutes
    private let earlyEvictionMargin: TimeInterval = 2 * 60 // Evict 2 minutes before YouTube expire=
    private let session: URLSession

    private init(session: URLSession = .shared) {
        self.session = session
    }

    // MARK: - Public API

    /// Resolves a fast, low-latency audio stream URL with RAM caching, `expire=` awareness,
    /// and request deduplication so concurrent prefetch + user tap share one network request.
    func resolveStreamURL(for videoID: String, forceRefresh: Bool = false) async throws -> URL {
        if !forceRefresh, let entry = cache[videoID], entry.expiresAt > Date() {
            return entry.url
        }

        if forceRefresh {
            cache.removeValue(forKey: videoID)
            inFlightTasks[videoID]?.cancel()
            inFlightTasks.removeValue(forKey: videoID)
        } else if let existingTask = inFlightTasks[videoID] {
            return try await existingTask.value
        }

        let task = Task<URL, Error> { [self] in
            try await self.performResolve(for: videoID)
        }
        inFlightTasks[videoID] = task

        defer {
            inFlightTasks.removeValue(forKey: videoID)
        }

        let resolvedURL = try await task.value
        storeInCache(url: resolvedURL, for: videoID)
        return resolvedURL
    }

    /// Prefetches up to 2 tracks at low utility priority without blocking active playback.
    @MainActor
    static func prefetch(tracks: [Track]) {
        let videoIDs = Array(tracks.prefix(2)).map(\.videoID)
        guard !videoIDs.isEmpty else { return }
        Task(priority: .utility) {
            await AudioStreamResolver.shared.prefetch(videoIDs: videoIDs)
        }
    }

    func prefetch(videoIDs: [String]) {
        let targets = Array(videoIDs.prefix(2))
        guard !targets.isEmpty else { return }

        Task(priority: .utility) { [self] in
            for videoID in targets {
                guard !Task.isCancelled else { break }
                if self.hasValidCachedURL(for: videoID) {
                    continue
                }
                _ = try? await self.resolveStreamURL(for: videoID, forceRefresh: false)
            }
        }
    }

    func hasValidCachedURL(for videoID: String) -> Bool {
        if let entry = cache[videoID], entry.expiresAt > Date() {
            return true
        }
        return false
    }

    func invalidateCache(for videoID: String) {
        cache.removeValue(forKey: videoID)
        inFlightTasks[videoID]?.cancel()
        inFlightTasks.removeValue(forKey: videoID)
    }

    func clearCache() {
        cache.removeAll()
        for task in inFlightTasks.values {
            task.cancel()
        }
        inFlightTasks.removeAll()
    }

    func cachedItemCount() -> Int {
        let now = Date()
        cache = cache.filter { $0.value.expiresAt > now }
        return cache.count
    }

    /// Tests connectivity to a user-provided Custom yt-dlp API server.
    func testCustomAPI(baseURLString: String) async throws -> String {
        let trimmed = baseURLString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let baseURL = normalizedBaseURL(from: trimmed) else {
            throw AudioStreamResolverError.invalidCustomAPIURL
        }

        let healthURL = baseURL.appendingPathComponent("health")
        var request = URLRequest(url: healthURL)
        request.timeoutInterval = 8

        do {
            let (_, response) = try await session.data(for: request)
            if let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) {
                return "Kết nối thành công (HTTP \(http.statusCode))."
            }
        } catch {
            // Fall through to /audio check
        }

        let testURL = try await resolveViaCustomAPI(baseURLString: trimmed, videoID: "jfKfPfyJRdk")
        return "Kết nối thành công! Đã tách được stream (\(testURL.host ?? "OK"))."
    }

    // MARK: - Private Resolution Helpers

    private func performResolve(for videoID: String) async throws -> URL {
        // Custom yt-dlp API if configured in UserDefaults
        let customBase = UserDefaults.standard
            .string(forKey: Self.customApiBaseURLKey)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        if !customBase.isEmpty {
            do {
                return try await resolveViaCustomAPI(baseURLString: customBase, videoID: videoID)
            } catch {
                if let fallbackURL = try? await resolveViaYouTubeKit(videoID: videoID) {
                    return fallbackURL
                }
                throw error
            }
        }

        return try await resolveViaYouTubeKit(videoID: videoID)
    }

    private func resolveViaCustomAPI(baseURLString: String, videoID: String) async throws -> URL {
        guard let baseURL = normalizedBaseURL(from: baseURLString),
              var components = URLComponents(url: baseURL.appendingPathComponent("audio"), resolvingAgainstBaseURL: false) else {
            throw AudioStreamResolverError.invalidCustomAPIURL
        }

        components.queryItems = [URLQueryItem(name: "v", value: videoID)]
        guard let requestURL = components.url else {
            throw AudioStreamResolverError.invalidCustomAPIURL
        }

        var request = URLRequest(url: requestURL)
        request.httpMethod = "GET"
        request.timeoutInterval = 20

        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw AudioStreamResolverError.customAPIFailed("Phản hồi không hợp lệ.")
        }
        guard (200...299).contains(http.statusCode) else {
            throw AudioStreamResolverError.customAPIFailed("HTTP \(http.statusCode)")
        }

        let decoded = try JSONDecoder().decode(CustomAPIResponse.self, from: data)
        guard let streamURL = URL(string: decoded.stream_url) else {
            throw AudioStreamResolverError.customAPIFailed("stream_url không hợp lệ.")
        }
        return streamURL
    }

    private func resolveViaYouTubeKit(videoID: String) async throws -> URL {
        let youtube = YouTube(videoID: videoID)
        let streams = try await youtube.streams
        let audioOnlyStreams = streams.filterAudioOnly()

        // Priority 1: HLS audio (.m3u8 / .m3u) for instant segment-based start & seek in AVPlayer
        if let hlsAudio = audioOnlyStreams.first(where: {
            ($0.fileExtension == .m3u8 || $0.fileExtension == .m3u) && $0.isNativelyPlayable
        }) {
            try await hlsAudio.waitUntilAvailable()
            return hlsAudio.url
        }

        // Priority 2: Audio-only .m4a (AAC) — specifically prefer itag 140 (128kbps AAC-LC: fast on 4G/5G & car audio)
        if let itag140 = audioOnlyStreams.stream(withITag: 140), itag140.isNativelyPlayable {
            try await itag140.waitUntilAvailable()
            return itag140.url
        }

        let preferredM4A = audioOnlyStreams
            .filter { ($0.fileExtension == .m4a || $0.fileExtension == .aac) && $0.isNativelyPlayable }
            .highestAudioBitrateStream()

        // Fallback: any natively playable audio-only stream
        let fallbackAudio = audioOnlyStreams
            .filter { $0.isNativelyPlayable }
            .highestAudioBitrateStream()

        // Last resort: natively playable progressive stream
        let fallbackProgressive = streams
            .filter { $0.includesVideoAndAudioTrack && $0.isNativelyPlayable }
            .highestAudioBitrateStream()

        guard let selectedStream = preferredM4A ?? fallbackAudio ?? fallbackProgressive else {
            throw AudioStreamResolverError.noPlayableStreamFound
        }

        try await selectedStream.waitUntilAvailable()
        return selectedStream.url
    }

    private func normalizedBaseURL(from raw: String) -> URL? {
        var cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while cleaned.hasSuffix("/") {
            cleaned.removeLast()
        }
        return URL(string: cleaned)
    }

    private func storeInCache(url: URL, for videoID: String) {
        let defaultExpiry = Date().addingTimeInterval(cacheTTL)
        let computedExpiry: Date

        if let queryExpireDate = extractURLExpiryDate(from: url) {
            let safeQueryExpiry = queryExpireDate.addingTimeInterval(-earlyEvictionMargin)
            computedExpiry = min(defaultExpiry, safeQueryExpiry)
        } else {
            computedExpiry = defaultExpiry
        }

        if computedExpiry > Date() {
            cache[videoID] = CachedEntry(url: url, expiresAt: computedExpiry)
        }
    }

    /// Reads the `expire=` Unix timestamp parameter from YouTube googlevideo URLs.
    private func extractURLExpiryDate(from url: URL) -> Date? {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let expireValue = components.queryItems?.first(where: { $0.name == "expire" })?.value,
              let unixSeconds = TimeInterval(expireValue),
              unixSeconds > 0 else {
            return nil
        }
        return Date(timeIntervalSince1970: unixSeconds)
    }
}
