import CryptoKit
import Foundation

struct SponsorBlockSegment: Sendable, Hashable {
    let start: TimeInterval
    let end: TimeInterval
    let videoDuration: TimeInterval
    let category: String

    /// Ensures the segment matches the actual stream length (same check as ytm-rs).
    func fits(streamDuration: TimeInterval) -> Bool {
        videoDuration <= 0 || abs(videoDuration - streamDuration) < 3.0
    }
}

actor SponsorBlockService {
    static let shared = SponsorBlockService()
    static let enabledKey = "sponsorBlockEnabled"

    private struct APIVideo: Decodable {
        let videoID: String
        let segments: [APISegment]
    }

    private struct APISegment: Decodable {
        let segment: [Double]
        let actionType: String
        let category: String
        let videoDuration: Double?
    }

    private var cache: [String: [SponsorBlockSegment]] = [:]
    private let session: URLSession

    private init(session: URLSession = .shared) {
        self.session = session
    }

    /// Fetches skip segments using privacy-preserving 4-hex SHA-256 prefix (same as ytm-rs).
    func segments(for videoID: String) async -> [SponsorBlockSegment] {
        if let cached = cache[videoID] {
            return cached
        }

        let digest = SHA256.hash(data: Data(videoID.utf8))
        let prefix = digest.prefix(2).map { String(format: "%02x", $0) }.joined()

        var components = URLComponents(string: "https://sponsor.ajay.app/api/skipSegments/\(prefix)")
        components?.queryItems = [
            URLQueryItem(name: "categories", value: #"["music_offtopic","sponsor","selfpromo","interaction"]"#),
            URLQueryItem(name: "actionType", value: "skip")
        ]

        guard let url = components?.url else { return [] }

        var request = URLRequest(url: url)
        request.timeoutInterval = 8

        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else { return [] }
            if http.statusCode == 404 {
                cache[videoID] = []
                return []
            }
            guard (200...299).contains(http.statusCode) else { return [] }

            let videos = try JSONDecoder().decode([APIVideo].self, from: data)
            let matched = videos
                .filter { $0.videoID == videoID }
                .flatMap(\.segments)
                .compactMap { raw -> SponsorBlockSegment? in
                    guard raw.actionType == "skip",
                          raw.segment.count >= 2,
                          raw.segment[1] > raw.segment[0] + 0.5 else {
                        return nil
                    }
                    return SponsorBlockSegment(
                        start: raw.segment[0],
                        end: raw.segment[1],
                        videoDuration: raw.videoDuration ?? 0,
                        category: raw.category
                    )
                }
                .sorted { $0.start < $1.start }

            cache[videoID] = matched
            return matched
        } catch {
            return []
        }
    }

    func clearCache() {
        cache.removeAll()
    }
}
