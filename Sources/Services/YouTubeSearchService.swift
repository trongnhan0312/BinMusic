import Foundation

enum YouTubeSearchError: LocalizedError {
    case invalidQuery
    case invalidResponse
    case httpError(Int)
    case videoNotFound

    var errorDescription: String? {
        switch self {
        case .invalidQuery:
            return "Từ khóa tìm kiếm không hợp lệ."
        case .invalidResponse:
            return "Không thể đọc dữ liệu trả về từ YouTube."
        case .httpError(let code):
            return "Lỗi kết nối YouTube (HTTP \(code))."
        case .videoNotFound:
            return "Không tìm thấy video từ liên kết đã dán."
        }
    }
}

final class YouTubeSearchService {
    static let shared = YouTubeSearchService()

    private let session: URLSession
    private let searchEndpoint = URL(string: "https://www.youtube.com/youtubei/v1/search?prettyPrint=false")!
    private let playerEndpoint = URL(string: "https://www.youtube.com/youtubei/v1/player?prettyPrint=false")!
    private let nextEndpoint = URL(string: "https://www.youtube.com/youtubei/v1/next?prettyPrint=false")!

    private init(session: URLSession = .shared) {
        self.session = session
    }

    // MARK: - Public API

    /// Searches YouTube via InnerTube API or resolves a pasted YouTube link directly into `[Track]`.
    func search(query: String) async throws -> [Track] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw YouTubeSearchError.invalidQuery }

        if let videoID = extractVideoID(from: trimmed) {
            let track = try await fetchTrackMetadata(videoID: videoID)
            return [track]
        }

        return try await searchInnerTube(query: trimmed)
    }

    /// Fetches related Up-Next / Song Radio tracks via YouTube InnerTube `/next` (used for Autoplay & Song Radio).
    func fetchRelatedTracks(for videoID: String, limit: Int = 15) async throws -> [Track] {
        var request = URLRequest(url: nextEndpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
            forHTTPHeaderField: "User-Agent"
        )
        request.setValue("https://www.youtube.com", forHTTPHeaderField: "Origin")
        request.timeoutInterval = 12

        let body: [String: Any] = [
            "context": [
                "client": [
                    "clientName": "WEB",
                    "clientVersion": "2.20240826.01.00",
                    "hl": "vi",
                    "gl": "VN"
                ]
            ],
            "videoId": videoID,
            "playlistId": "RD\(videoID)"
        ]
        request.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (data, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
            throw YouTubeSearchError.httpError(http.statusCode)
        }

        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw YouTubeSearchError.invalidResponse
        }

        var tracks: [Track] = []
        var seen = Set<String>([videoID])
        collectRadioRenderers(from: json, into: &tracks, seen: &seen, limit: limit)
        return tracks
    }

    /// Extracts an 11-character YouTube video ID from standard watch, short, music, shorts, live, or embed URLs.
    func extractVideoID(from input: String) -> String? {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed),
              let host = url.host?.lowercased() else {
            return nil
        }

        let validHosts = [
            "youtube.com",
            "www.youtube.com",
            "m.youtube.com",
            "music.youtube.com",
            "youtu.be",
            "www.youtu.be"
        ]
        guard validHosts.contains(host) else { return nil }

        // 1. youtu.be/<id>
        if host.contains("youtu.be") {
            let candidate = url.pathComponents.dropFirst().first
            return validateVideoID(candidate)
        }

        // 2. youtube.com/watch?v=<id> or music.youtube.com/watch?v=<id>
        if let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
           let queryItems = components.queryItems,
           let vParam = queryItems.first(where: { $0.name == "v" })?.value {
            if let valid = validateVideoID(vParam) {
                return valid
            }
        }

        // 3. /shorts/<id>, /embed/<id>, /live/<id>, /v/<id>
        let pathParts = url.pathComponents.filter { $0 != "/" }
        if pathParts.count >= 2 {
            let prefix = pathParts[0].lowercased()
            if ["shorts", "embed", "live", "v"].contains(prefix) {
                return validateVideoID(pathParts[1])
            }
        }

        return nil
    }

    // MARK: - InnerTube Search

    private func searchInnerTube(query: String) async throws -> [Track] {
        var request = URLRequest(url: searchEndpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
            forHTTPHeaderField: "User-Agent"
        )
        request.setValue("https://www.youtube.com", forHTTPHeaderField: "Origin")
        request.setValue("https://www.youtube.com/", forHTTPHeaderField: "Referer")
        request.timeoutInterval = 15

        // params "EgIQAQ==" restricts InnerTube search results to videos (filtering out channels & playlists).
        let body: [String: Any] = [
            "context": [
                "client": [
                    "clientName": "WEB",
                    "clientVersion": "2.20240826.01.00",
                    "hl": "vi",
                    "gl": "VN"
                ]
            ],
            "query": query,
            "params": "EgIQAQ=="
        ]
        request.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (data, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
            throw YouTubeSearchError.httpError(http.statusCode)
        }

        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw YouTubeSearchError.invalidResponse
        }

        var tracks: [Track] = []
        var seenVideoIDs = Set<String>()
        collectVideoRenderers(from: json, into: &tracks, seen: &seenVideoIDs)
        return tracks
    }

    /// Recursively walks the InnerTube JSON tree, extracting only organic `videoRenderer` items
    /// and ignoring ads (`adSlotRenderer`, `promotedSparklesWebRenderer`), channels, and playlists.
    private func collectVideoRenderers(
        from node: Any,
        into tracks: inout [Track],
        seen: inout Set<String>
    ) {
        if let dict = node as? [String: Any] {
            // Skip known ad / non-video containers completely
            if dict["adSlotRenderer"] != nil ||
                dict["promotedSparklesWebRenderer"] != nil ||
                dict["promotedVideoRenderer"] != nil ||
                dict["channelRenderer"] != nil ||
                dict["playlistRenderer"] != nil {
                return
            }

            if let videoRenderer = dict["videoRenderer"] as? [String: Any],
               let track = parseVideoRenderer(videoRenderer),
               seen.insert(track.videoID).inserted {
                tracks.append(track)
                return
            }

            for value in dict.values {
                collectVideoRenderers(from: value, into: &tracks, seen: &seen)
            }
        } else if let array = node as? [Any] {
            for element in array {
                collectVideoRenderers(from: element, into: &tracks, seen: &seen)
            }
        }
    }

    private func parseVideoRenderer(_ renderer: [String: Any]) -> Track? {
        guard let videoID = validateVideoID(renderer["videoId"] as? String) else {
            return nil
        }

        // Skip upcoming / live-only badges if there is no lengthText (optional check: allow if lengthText exists)
        let title = extractText(from: renderer["title"]) ?? "Không có tiêu đề"
        let channelName = extractText(from: renderer["ownerText"])
            ?? extractText(from: renderer["longBylineText"])
            ?? extractText(from: renderer["shortBylineText"])
            ?? "YouTube"

        let lengthText = extractText(from: renderer["lengthText"])
        let duration = TimeFormatter.parseYouTubeDuration(lengthText)

        let thumbnailURL = extractBestThumbnailURL(from: renderer["thumbnail"])
            ?? "https://i.ytimg.com/vi/\(videoID)/hqdefault.jpg"

        return Track(
            videoID: videoID,
            title: title,
            channelName: channelName,
            duration: duration,
            thumbnailURL: thumbnailURL
        )
    }

    private func collectRadioRenderers(
        from node: Any,
        into tracks: inout [Track],
        seen: inout Set<String>,
        limit: Int
    ) {
        guard tracks.count < limit else { return }

        if let dict = node as? [String: Any] {
            if let item = dict["playlistPanelVideoRenderer"] as? [String: Any],
               let track = parsePlaylistPanelVideoRenderer(item),
               seen.insert(track.videoID).inserted {
                tracks.append(track)
                return
            }

            if let item = dict["compactVideoRenderer"] as? [String: Any],
               let track = parseVideoRenderer(item),
               seen.insert(track.videoID).inserted {
                tracks.append(track)
                return
            }

            for value in dict.values {
                guard tracks.count < limit else { break }
                collectRadioRenderers(from: value, into: &tracks, seen: &seen, limit: limit)
            }
        } else if let array = node as? [Any] {
            for element in array {
                guard tracks.count < limit else { break }
                collectRadioRenderers(from: element, into: &tracks, seen: &seen, limit: limit)
            }
        }
    }

    private func parsePlaylistPanelVideoRenderer(_ renderer: [String: Any]) -> Track? {
        guard let videoID = validateVideoID(renderer["videoId"] as? String) else {
            return nil
        }
        let title = extractText(from: renderer["title"]) ?? "Không có tiêu đề"
        let channelName = extractText(from: renderer["shortBylineText"])
            ?? extractText(from: renderer["longBylineText"])
            ?? "YouTube"
        let duration = TimeFormatter.parseYouTubeDuration(extractText(from: renderer["lengthText"]))
        let thumbnailURL = extractBestThumbnailURL(from: renderer["thumbnail"])
            ?? "https://i.ytimg.com/vi/\(videoID)/hqdefault.jpg"
        return Track(
            videoID: videoID,
            title: title,
            channelName: channelName,
            duration: duration,
            thumbnailURL: thumbnailURL
        )
    }

    private func extractText(from object: Any?) -> String? {
        guard let dict = object as? [String: Any] else { return nil }
        if let simpleText = dict["simpleText"] as? String, !simpleText.isEmpty {
            return simpleText
        }
        if let runs = dict["runs"] as? [[String: Any]] {
            let joined = runs.compactMap { $0["text"] as? String }.joined()
            return joined.isEmpty ? nil : joined
        }
        return nil
    }

    private func extractBestThumbnailURL(from object: Any?) -> String? {
        guard let dict = object as? [String: Any],
              let thumbnails = dict["thumbnails"] as? [[String: Any]],
              let best = thumbnails.last,
              let urlString = best["url"] as? String else {
            return nil
        }
        if urlString.hasPrefix("//") {
            return "https:\(urlString)"
        }
        return urlString
    }

    // MARK: - Single Video Metadata (for Pasted Links)

    private func fetchTrackMetadata(videoID: String) async throws -> Track {
        // Try InnerTube player metadata first (gives exact duration + channel + title)
        if let track = try? await fetchMetadataViaInnerTube(videoID: videoID) {
            return track
        }

        // Fallback to YouTube oEmbed API
        if let track = try? await fetchMetadataViaOEmbed(videoID: videoID) {
            return track
        }

        // Final fallback with basic track info so the user can still play the pasted link
        return Track(
            videoID: videoID,
            title: "YouTube Video (\(videoID))",
            channelName: "YouTube",
            duration: 0,
            thumbnailURL: "https://i.ytimg.com/vi/\(videoID)/hqdefault.jpg"
        )
    }

    private func fetchMetadataViaInnerTube(videoID: String) async throws -> Track {
        var request = URLRequest(url: playerEndpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 10

        let body: [String: Any] = [
            "context": [
                "client": [
                    "clientName": "WEB",
                    "clientVersion": "2.20240826.01.00",
                    "hl": "vi",
                    "gl": "VN"
                ]
            ],
            "videoId": videoID
        ]
        request.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode),
              let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let details = json["videoDetails"] as? [String: Any],
              let title = details["title"] as? String else {
            throw YouTubeSearchError.videoNotFound
        }

        let author = details["author"] as? String ?? "YouTube"
        let lengthSeconds = Double(details["lengthSeconds"] as? String ?? "0") ?? 0
        let thumb = extractBestThumbnailURL(from: details["thumbnail"])
            ?? "https://i.ytimg.com/vi/\(videoID)/hqdefault.jpg"

        return Track(
            videoID: videoID,
            title: title,
            channelName: author,
            duration: lengthSeconds,
            thumbnailURL: thumb
        )
    }

    private func fetchMetadataViaOEmbed(videoID: String) async throws -> Track {
        guard let url = URL(string: "https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=\(videoID)&format=json") else {
            throw YouTubeSearchError.videoNotFound
        }
        let (data, response) = try await session.data(from: url)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode),
              let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let title = json["title"] as? String else {
            throw YouTubeSearchError.videoNotFound
        }
        let author = json["author_name"] as? String ?? "YouTube"
        let thumbnail = json["thumbnail_url"] as? String ?? "https://i.ytimg.com/vi/\(videoID)/hqdefault.jpg"
        return Track(
            videoID: videoID,
            title: title,
            channelName: author,
            duration: 0,
            thumbnailURL: thumbnail
        )
    }

    private func validateVideoID(_ candidate: String?) -> String? {
        guard let candidate = candidate?.trimmingCharacters(in: .whitespacesAndNewlines),
              candidate.count == 11 else {
            return nil
        }
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_"))
        guard candidate.unicodeScalars.allSatisfy({ allowed.contains($0) }) else {
            return nil
        }
        return candidate
    }
}
