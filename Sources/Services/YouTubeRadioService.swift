import Foundation

final class YouTubeRadioService {
    static let shared = YouTubeRadioService()

    private struct AuthSnapshot: Sendable {
        let isLoggedIn: Bool
        let cookie: String?
        let musicAuth: String?
        let webAuth: String?
    }

    private let session: URLSession
    private let musicNextEndpoint = URL(string: "https://music.youtube.com/youtubei/v1/next?prettyPrint=false")!
    private let webNextEndpoint = URL(string: "https://www.youtube.com/youtubei/v1/next?prettyPrint=false")!

    private let minDurationSeconds: TimeInterval = 45       // Exclude Shorts (< 45s)
    private let maxDurationSeconds: TimeInterval = 15 * 60  // Exclude non-music long videos (> 15m)

    private init(session: URLSession = .shared) {
        self.session = session
    }

    // MARK: - Public API

    /// Fetches smart related songs (YouTube Music Radio `RDAMVM` -> YouTube Web `RD` / Up Next fallback),
    /// filtering out duplicate videoIDs, alternate versions (Lyrics/Remix/Cover/Karaoke) of the seed song,
    /// Shorts (< 45s), and overly long videos (> 15 min).
    @MainActor
    func fetchRelatedTracks(
        for seedTrack: Track,
        excluding existingTracks: [Track] = [],
        limit: Int = 22
    ) async throws -> [Track] {
        let seedVideoID = seedTrack.videoID
        let seedTitle = seedTrack.title
        var excludedIDs = Set(existingTracks.map(\.videoID))
        excludedIDs.insert(seedVideoID)

        var excludedCoreTitles = Set<String>()
        let seedCore = Self.normalizeSongTitle(seedTitle)
        if !seedCore.isEmpty {
            excludedCoreTitles.insert(seedCore)
        }
        for track in existingTracks {
            let core = Self.normalizeSongTitle(track.title)
            if !core.isEmpty {
                excludedCoreTitles.insert(core)
            }
        }

        return try await fetchRelatedTracks(
            seedVideoID: seedVideoID,
            seedCoreTitle: seedCore,
            excludedVideoIDs: excludedIDs,
            excludedCoreTitles: excludedCoreTitles,
            limit: limit
        )
    }

    private func fetchRelatedTracks(
        seedVideoID: String,
        seedCoreTitle: String,
        excludedVideoIDs: Set<String>,
        excludedCoreTitles: Set<String>,
        limit: Int
    ) async throws -> [Track] {
        let auth = await currentAuthSnapshot()

        // Priority 1: YouTube Music Radio (WEB_REMIX + RDAMVM<videoID> + isAudioOnly: true)
        if let musicJSON = try? await postNext(
            endpoint: musicNextEndpoint,
            origin: "https://music.youtube.com",
            clientName: "WEB_REMIX",
            clientVersion: "1.20240826.01.00",
            bodyExtra: [
                "videoId": seedVideoID,
                "playlistId": "RDAMVM\(seedVideoID)",
                "isAudioOnly": true
            ],
            cookie: auth.isLoggedIn ? auth.cookie : nil,
            authorization: auth.isLoggedIn ? auth.musicAuth : nil
        ) {
            let rawTracks = extractTracks(from: musicJSON)
            let filtered = filterCandidates(
                rawTracks,
                seedCoreTitle: seedCoreTitle,
                excludedVideoIDs: excludedVideoIDs,
                excludedCoreTitles: excludedCoreTitles,
                limit: limit
            )
            if !filtered.isEmpty {
                return filtered
            }
        }

        // Fallback: Standard YouTube Radio (WEB + RD<videoID> + secondaryResults)
        let webJSON = try await postNext(
            endpoint: webNextEndpoint,
            origin: "https://www.youtube.com",
            clientName: "WEB",
            clientVersion: "2.20240826.01.00",
            bodyExtra: [
                "videoId": seedVideoID,
                "playlistId": "RD\(seedVideoID)"
            ],
            cookie: auth.isLoggedIn ? auth.cookie : nil,
            authorization: auth.isLoggedIn ? auth.webAuth : nil
        )

        let rawWebTracks = extractTracks(from: webJSON)
        return filterCandidates(
            rawWebTracks,
            seedCoreTitle: seedCoreTitle,
            excludedVideoIDs: excludedVideoIDs,
            excludedCoreTitles: excludedCoreTitles,
            limit: limit
        )
    }

    // MARK: - Title Normalization & Smart Anti-Duplicate Filtering

    /// Normalizes a song title to its core name by lowercasing, removing Vietnamese diacritics,
    /// stripping bracketed tags and common version keywords (Official, MV, Lyrics, Remix, Cover, Karaoke...).
    static func normalizeSongTitle(_ title: String) -> String {
        // 1. Lowercase & fold diacritics (explicitly handle Vietnamese đ/Đ)
        var cleaned = title
            .lowercased()
            .replacingOccurrences(of: "đ", with: "d")
            .folding(options: .diacriticInsensitive, locale: Locale(identifier: "vi_VN"))

        // 2. Remove anything inside (), [], 【】 and after "|"
        let bracketPatterns = [
            #"\([^\)]*\)"#,
            #"\[[^\]]*\]"#,
            #"【[^】]*】"#,
            #"\|.*$"#
        ]
        for pattern in bracketPatterns {
            if let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) {
                let range = NSRange(cleaned.startIndex..<cleaned.endIndex, in: cleaned)
                cleaned = regex.stringByReplacingMatches(in: cleaned, range: range, withTemplate: " ")
            }
        }

        // 3. Remove common version / noise keywords
        let noiseKeywords = [
            "official music video",
            "music video",
            "lyric video",
            "sped up",
            "official",
            "lyrics",
            "lyric",
            "audio",
            "karaoke",
            "beat",
            "cover",
            "remix",
            "live",
            "slowed",
            "reverb",
            "lofi",
            "lo-fi",
            "mv",
            "m/v",
            "hd",
            "4k",
            "full",
            "acoustic",
            "instrumental",
            "mashup",
            "version",
            "ver"
        ]
        for keyword in noiseKeywords {
            let escaped = NSRegularExpression.escapedPattern(for: keyword)
            let pattern = #"\b"# + escaped + #"\b"#
            if let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) {
                let range = NSRange(cleaned.startIndex..<cleaned.endIndex, in: cleaned)
                cleaned = regex.stringByReplacingMatches(in: cleaned, range: range, withTemplate: " ")
            }
        }

        // 4. Keep only alphanumeric & spaces, collapse whitespace
        let allowed = CharacterSet.alphanumerics.union(.whitespaces)
        cleaned = String(cleaned.unicodeScalars.map { allowed.contains($0) ? Character($0) : " " })
        let tokens = cleaned.split(whereSeparator: \.isWhitespace)
        return tokens.joined(separator: " ")
    }

    private func filterCandidates(
        _ candidates: [Track],
        seedCoreTitle: String,
        excludedVideoIDs: Set<String>,
        excludedCoreTitles: Set<String>,
        limit: Int
    ) -> [Track] {
        var accepted: [Track] = []
        var seenVideoIDs = excludedVideoIDs
        var seenCoreTitles = excludedCoreTitles

        for track in candidates {
            guard accepted.count < limit else { break }

            // 1. Exclude duplicate videoID
            guard !seenVideoIDs.contains(track.videoID) else { continue }

            // 2. Exclude Shorts (< 45s) and overly long non-music videos (> 15 min)
            if track.duration > 0 {
                if track.duration < minDurationSeconds || track.duration > maxDurationSeconds {
                    continue
                }
            }

            // 3. Exclude alternate versions (Lyrics / Remix / Cover / Karaoke...) of seed or already queued songs
            let candidateCore = Self.normalizeSongTitle(track.title)
            if !candidateCore.isEmpty {
                if isDuplicateCoreTitle(candidateCore, against: seedCoreTitle) {
                    continue
                }
                if seenCoreTitles.contains(where: { isDuplicateCoreTitle(candidateCore, against: $0) }) {
                    continue
                }
                seenCoreTitles.insert(candidateCore)
            }

            seenVideoIDs.insert(track.videoID)
            accepted.append(track)
        }

        return accepted
    }

    private func isDuplicateCoreTitle(_ candidate: String, against reference: String) -> Bool {
        guard !candidate.isEmpty, !reference.isEmpty else { return false }
        if candidate == reference {
            return true
        }
        // Only apply substring containment when the core title is meaningful (>= 4 chars)
        if reference.count >= 4 && candidate.contains(reference) {
            return true
        }
        if candidate.count >= 4 && reference.contains(candidate) {
            return true
        }
        return false
    }

    // MARK: - Network Request

    private func currentAuthSnapshot() async -> AuthSnapshot {
        await MainActor.run {
            let manager = YouTubeAuthManager.shared
            guard manager.isLoggedIn else {
                return AuthSnapshot(isLoggedIn: false, cookie: nil, musicAuth: nil, webAuth: nil)
            }
            return AuthSnapshot(
                isLoggedIn: true,
                cookie: manager.cookieHeader,
                musicAuth: manager.makeAuthorizationHeader(origin: "https://music.youtube.com"),
                webAuth: manager.makeAuthorizationHeader(origin: "https://www.youtube.com")
            )
        }
    }

    private func postNext(
        endpoint: URL,
        origin: String,
        clientName: String,
        clientVersion: String,
        bodyExtra: [String: Any],
        cookie: String?,
        authorization: String?
    ) async throws -> [String: Any] {
        var request = URLRequest(url: endpoint)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
            forHTTPHeaderField: "User-Agent"
        )
        request.setValue(origin, forHTTPHeaderField: "Origin")
        request.setValue(origin, forHTTPHeaderField: "X-Origin")
        request.setValue("\(origin)/", forHTTPHeaderField: "Referer")
        request.timeoutInterval = 12

        if let cookie, !cookie.isEmpty, let authorization, !authorization.isEmpty {
            request.setValue(cookie, forHTTPHeaderField: "Cookie")
            request.setValue(authorization, forHTTPHeaderField: "Authorization")
            request.setValue("0", forHTTPHeaderField: "X-Goog-AuthUser")
        }

        var body: [String: Any] = [
            "context": [
                "client": [
                    "clientName": clientName,
                    "clientVersion": clientVersion,
                    "hl": "vi",
                    "gl": "VN"
                ]
            ]
        ]
        for (key, value) in bodyExtra {
            body[key] = value
        }
        request.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (data, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
            throw YouTubeHomeError.httpError(http.statusCode)
        }

        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw YouTubeHomeError.invalidResponse
        }
        return json
    }

    // MARK: - JSON Parsing (playlistPanelVideoRenderer, compactVideoRenderer, lockupViewModel)

    private func extractTracks(from json: [String: Any]) -> [Track] {
        var panelTracks: [Track] = []
        var secondaryTracks: [Track] = []
        var seen = Set<String>()

        collectRadioItems(from: json, panelTracks: &panelTracks, secondaryTracks: &secondaryTracks, seen: &seen)
        return panelTracks + secondaryTracks
    }

    private func collectRadioItems(
        from node: Any,
        panelTracks: inout [Track],
        secondaryTracks: inout [Track],
        seen: inout Set<String>
    ) {
        if let dict = node as? [String: Any] {
            if dict["adSlotRenderer"] != nil ||
                dict["promotedSparklesWebRenderer"] != nil ||
                dict["reelItemRenderer"] != nil ||
                dict["shortsLockupViewModel"] != nil {
                return
            }

            if let panel = dict["playlistPanelVideoRenderer"] as? [String: Any],
               let track = parsePanelOrCompactRenderer(panel),
               seen.insert(track.videoID).inserted {
                panelTracks.append(track)
                return
            }

            if let compact = dict["compactVideoRenderer"] as? [String: Any],
               let track = parsePanelOrCompactRenderer(compact),
               seen.insert(track.videoID).inserted {
                secondaryTracks.append(track)
                return
            }

            if let lockup = dict["lockupViewModel"] as? [String: Any],
               let track = parseLockupVideo(lockup),
               seen.insert(track.videoID).inserted {
                secondaryTracks.append(track)
                return
            }

            for value in dict.values {
                collectRadioItems(from: value, panelTracks: &panelTracks, secondaryTracks: &secondaryTracks, seen: &seen)
            }
        } else if let array = node as? [Any] {
            for element in array {
                collectRadioItems(from: element, panelTracks: &panelTracks, secondaryTracks: &secondaryTracks, seen: &seen)
            }
        }
    }

    private func parsePanelOrCompactRenderer(_ renderer: [String: Any]) -> Track? {
        guard let videoID = validateVideoID(renderer["videoId"] as? String) else {
            return nil
        }

        let title = extractText(from: renderer["title"]) ?? "Không có tiêu đề"
        let artist = extractText(from: renderer["shortBylineText"])
            ?? extractText(from: renderer["longBylineText"])
            ?? "YouTube"
        let duration = TimeFormatter.parseYouTubeDuration(extractText(from: renderer["lengthText"]))
        let thumbnail = extractThumbnailURL(from: renderer["thumbnail"])
            ?? "https://i.ytimg.com/vi/\(videoID)/hqdefault.jpg"

        return Track(
            videoID: videoID,
            title: title,
            channelName: artist,
            duration: duration,
            thumbnailURL: thumbnail
        )
    }

    private func parseLockupVideo(_ lockup: [String: Any]) -> Track? {
        let contentType = (lockup["contentType"] as? String ?? "").uppercased()
        guard contentType.contains("VIDEO") else { return nil }

        let command = (((lockup["rendererContext"] as? [String: Any])?["commandContext"] as? [String: Any])?["onTap"] as? [String: Any])?["innertubeCommand"] as? [String: Any]
        let watchEndpoint = command?["watchEndpoint"] as? [String: Any]
        guard let videoID = validateVideoID(watchEndpoint?["videoId"] as? String ?? lockup["contentId"] as? String) else {
            return nil
        }

        let metadata = (lockup["metadata"] as? [String: Any])?["lockupMetadataViewModel"] as? [String: Any]
        let title = ((metadata?["title"] as? [String: Any])?["content"] as? String) ?? "Không có tiêu đề"
        let artist = extractLockupArtist(from: metadata) ?? "YouTube"
        let thumbnail = extractThumbnailURL(from: lockup["contentImage"])
            ?? "https://i.ytimg.com/vi/\(videoID)/hqdefault.jpg"

        return Track(
            videoID: videoID,
            title: title,
            channelName: artist,
            duration: 0,
            thumbnailURL: thumbnail
        )
    }

    private func extractLockupArtist(from metadata: [String: Any]?) -> String? {
        guard let rows = ((metadata?["metadata"] as? [String: Any])?["contentMetadataViewModel"] as? [String: Any])?["metadataRows"] as? [[String: Any]],
              let firstParts = rows.first?["metadataParts"] as? [[String: Any]],
              let text = (firstParts.first?["text"] as? [String: Any])?["content"] as? String,
              !text.isEmpty else {
            return nil
        }
        return text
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

    private func extractThumbnailURL(from object: Any?) -> String? {
        if let dict = object as? [String: Any] {
            if let thumbnails = dict["thumbnails"] as? [[String: Any]],
               let best = thumbnails.last,
               let urlString = best["url"] as? String {
                return urlString.hasPrefix("//") ? "https:\(urlString)" : urlString
            }
            if let sources = dict["sources"] as? [[String: Any]],
               let best = sources.last,
               let urlString = best["url"] as? String {
                return urlString.hasPrefix("//") ? "https:\(urlString)" : urlString
            }
            for value in dict.values {
                if let found = extractThumbnailURL(from: value) {
                    return found
                }
            }
        } else if let array = object as? [Any] {
            for element in array {
                if let found = extractThumbnailURL(from: element) {
                    return found
                }
            }
        }
        return nil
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
