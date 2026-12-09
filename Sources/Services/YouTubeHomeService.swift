import Foundation

enum YouTubeHomeError: LocalizedError {
    case invalidResponse
    case httpError(Int)
    case emptyFeed
    case playlistEmpty

    var errorDescription: String? {
        switch self {
        case .invalidResponse:
            return "Không thể đọc dữ liệu Trang chủ từ YouTube."
        case .httpError(let code):
            return "Lỗi tải Trang chủ YouTube (HTTP \(code))."
        case .emptyFeed:
            return "Không có nội dung đề xuất nào vào lúc này."
        case .playlistEmpty:
            return "Không thể tải danh sách bài hát trong mục này."
        }
    }
}

final class YouTubeHomeService {
    static let shared = YouTubeHomeService()

    private struct AuthSnapshot: Sendable {
        let isLoggedIn: Bool
        let cookie: String?
        let musicAuth: String?
        let webAuth: String?
    }

    private let session: URLSession
    private let musicBrowseEndpoint = URL(string: "https://music.youtube.com/youtubei/v1/browse?prettyPrint=false")!
    private let musicNextEndpoint = URL(string: "https://music.youtube.com/youtubei/v1/next?prettyPrint=false")!
    private let webBrowseEndpoint = URL(string: "https://www.youtube.com/youtubei/v1/browse?prettyPrint=false")!
    private let webNextEndpoint = URL(string: "https://www.youtube.com/youtubei/v1/next?prettyPrint=false")!

    private init(session: URLSession = .shared) {
        self.session = session
    }

    // MARK: - Public Home Feed API

    /// Loads up to 3 sequential pages (page 1 + 2 continuations) and merges sections
    /// so the Home screen immediately displays 8–12 rich shelves (Quick Picks, Mixes, Playlists, etc.).
    func fetchInitialHome(mode: HomeFeedMode) async throws -> HomeFeedPage {
        let auth = await currentAuthSnapshot()

        var mergedSections: [HomeSection] = []
        var nextToken: String? = nil

        // Page 1 + up to 2 continuation pages
        for pageIndex in 0..<3 {
            let page: HomeFeedPage
            do {
                page = try await fetchHomePage(mode: mode, continuation: pageIndex == 0 ? nil : nextToken, auth: auth)
            } catch {
                if pageIndex == 0 {
                    // Continue to guest fallback if page 1 fails
                    break
                } else {
                    break
                }
            }

            mergedSections = mergeSections(existing: mergedSections, incoming: page.sections)
            nextToken = page.continuationToken

            if nextToken == nil || mergedSections.count >= 10 {
                break
            }
        }

        // Guest Mode / sparse feed enrichment when fewer than 3 sections were returned
        if mergedSections.count < 3 {
            let extra = await fetchSupplementSections(mode: mode, auth: auth)
            mergedSections = mergeSections(existing: mergedSections, incoming: extra)
        }

        return HomeFeedPage(sections: mergedSections, continuationToken: nextToken)
    }

    /// Fetches a single Home page (initial browseId or continuation token for infinite scroll).
    func fetchHomePage(mode: HomeFeedMode, continuation: String?) async throws -> HomeFeedPage {
        let auth = await currentAuthSnapshot()
        return try await fetchHomePage(mode: mode, continuation: continuation, auth: auth)
    }

    private func fetchHomePage(mode: HomeFeedMode, continuation: String?, auth: AuthSnapshot) async throws -> HomeFeedPage {
        switch mode {
        case .music:
            let json = try await postInnerTube(
                endpoint: musicBrowseEndpoint,
                origin: "https://music.youtube.com",
                clientName: "WEB_REMIX",
                clientVersion: "1.20240826.01.00",
                extraBody: continuation != nil
                    ? ["continuation": continuation!]
                    : ["browseId": "FEmusic_home"],
                cookie: auth.isLoggedIn ? auth.cookie : nil,
                authorization: auth.isLoggedIn ? auth.musicAuth : nil
            )
            let sections = parseMusicSections(from: json)
            let token = extractContinuationToken(from: json)
            return HomeFeedPage(sections: sections, continuationToken: token)

        case .video:
            let json = try await postInnerTube(
                endpoint: webBrowseEndpoint,
                origin: "https://www.youtube.com",
                clientName: "WEB",
                clientVersion: "2.20240826.01.00",
                extraBody: continuation != nil
                    ? ["continuation": continuation!]
                    : ["browseId": "FEwhat_to_watch"],
                cookie: auth.isLoggedIn ? auth.cookie : nil,
                authorization: auth.isLoggedIn ? auth.webAuth : nil
            )
            let defaultTitle = continuation != nil
                ? "Khám phá thêm"
                : (auth.isLoggedIn ? "Đề xuất cho bạn" : "Video thịnh hành")
            let sections = parseVideoSections(from: json, defaultTitle: defaultTitle)
            let token = extractContinuationToken(from: json)
            return HomeFeedPage(sections: sections, continuationToken: token)
        }
    }

    // MARK: - Remote Playlist / Mix Track Loading

    /// Resolves all playable tracks inside a YouTube Playlist, Album, or Mix/Radio.
    func fetchRemotePlaylistTracks(playlist: RemotePlaylist) async throws -> [Track] {
        let auth = await currentAuthSnapshot()

        let isRadioMix = playlist.isMix || (playlist.playlistId?.hasPrefix("RD") == true)

        // 1. Standard Playlist / Album with browseId (e.g. VL..., MPREb_...)
        if !isRadioMix, let browseId = playlist.browseId, !browseId.isEmpty {
            if let musicTracks = try? await fetchPlaylistViaBrowse(
                browseId: browseId,
                useMusicClient: true,
                auth: auth
            ), !musicTracks.isEmpty {
                return musicTracks
            }

            if let webTracks = try? await fetchPlaylistViaBrowse(
                browseId: browseId,
                useMusicClient: false,
                auth: auth
            ), !webTracks.isEmpty {
                return webTracks
            }
        }

        // 2. Mix / Radio or playlistId fallback via /youtubei/v1/next
        let resolvedPlaylistId = playlist.playlistId ?? stripVLPrefix(from: playlist.browseId)
        if let playlistId = resolvedPlaylistId, !playlistId.isEmpty {
            if let musicNext = try? await fetchPlaylistViaNext(
                playlistId: playlistId,
                seedVideoId: playlist.seedVideoId,
                useMusicClient: true,
                auth: auth
            ), !musicNext.isEmpty {
                return musicNext
            }

            if let webNext = try? await fetchPlaylistViaNext(
                playlistId: playlistId,
                seedVideoId: playlist.seedVideoId,
                useMusicClient: false,
                auth: auth
            ), !webNext.isEmpty {
                return webNext
            }
        }

        // 3. Final fallback: browse with VL + playlistId if not yet tried
        if let playlistId = resolvedPlaylistId, !playlistId.isEmpty {
            let vlBrowseId = playlistId.hasPrefix("VL") ? playlistId : "VL\(playlistId)"
            if let fallback = try? await fetchPlaylistViaBrowse(
                browseId: vlBrowseId,
                useMusicClient: false,
                auth: auth
            ), !fallback.isEmpty {
                return fallback
            }
        }

        // 4. Last resort for a Mix with seedVideoId
        if let seed = playlist.seedVideoId, !seed.isEmpty,
           let related = try? await YouTubeSearchService.shared.fetchRelatedTracks(for: seed, limit: 20),
           !related.isEmpty {
            return related
        }

        throw YouTubeHomeError.playlistEmpty
    }

    private func fetchPlaylistViaBrowse(
        browseId: String,
        useMusicClient: Bool,
        auth: AuthSnapshot
    ) async throws -> [Track] {
        let json = try await postInnerTube(
            endpoint: useMusicClient ? musicBrowseEndpoint : webBrowseEndpoint,
            origin: useMusicClient ? "https://music.youtube.com" : "https://www.youtube.com",
            clientName: useMusicClient ? "WEB_REMIX" : "WEB",
            clientVersion: useMusicClient ? "1.20240826.01.00" : "2.20240826.01.00",
            extraBody: ["browseId": browseId],
            cookie: auth.isLoggedIn ? auth.cookie : nil,
            authorization: auth.isLoggedIn ? (useMusicClient ? auth.musicAuth : auth.webAuth) : nil
        )

        var tracks: [Track] = []
        var seen = Set<String>()
        collectPlaylistTracksFromBrowse(from: json, into: &tracks, seen: &seen)
        return tracks
    }

    private func fetchPlaylistViaNext(
        playlistId: String,
        seedVideoId: String?,
        useMusicClient: Bool,
        auth: AuthSnapshot
    ) async throws -> [Track] {
        var extra: [String: Any] = ["playlistId": playlistId]
        if let seedVideoId, !seedVideoId.isEmpty {
            extra["videoId"] = seedVideoId
        }

        let json = try await postInnerTube(
            endpoint: useMusicClient ? musicNextEndpoint : webNextEndpoint,
            origin: useMusicClient ? "https://music.youtube.com" : "https://www.youtube.com",
            clientName: useMusicClient ? "WEB_REMIX" : "WEB",
            clientVersion: useMusicClient ? "1.20240826.01.00" : "2.20240826.01.00",
            extraBody: extra,
            cookie: auth.isLoggedIn ? auth.cookie : nil,
            authorization: auth.isLoggedIn ? (useMusicClient ? auth.musicAuth : auth.webAuth) : nil
        )

        var tracks: [Track] = []
        var seen = Set<String>()
        collectPlaylistPanelTracks(from: json, into: &tracks, seen: &seen)
        return tracks
    }

    // MARK: - Auth & Network Helpers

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

    private func postInnerTube(
        endpoint: URL,
        origin: String,
        clientName: String,
        clientVersion: String,
        extraBody: [String: Any],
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
        request.timeoutInterval = 15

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
        for (key, value) in extraBody {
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

    private func fetchSupplementSections(mode: HomeFeedMode, auth: AuthSnapshot) async -> [HomeSection] {
        var extra: [HomeSection] = []

        if mode == .music {
            if let exploreJSON = try? await postInnerTube(
                endpoint: musicBrowseEndpoint,
                origin: "https://music.youtube.com",
                clientName: "WEB_REMIX",
                clientVersion: "1.20240826.01.00",
                extraBody: ["browseId": "FEmusic_explore"],
                cookie: auth.isLoggedIn ? auth.cookie : nil,
                authorization: auth.isLoggedIn ? auth.musicAuth : nil
            ) {
                extra.append(contentsOf: parseMusicSections(from: exploreJSON))
            }

            if extra.count < 2 {
                let queries = [
                    ("Nhạc Việt thịnh hành", "nhạc trẻ việt nam thịnh hành 2025"),
                    ("Chill & Lofi", "lofi chill music mix"),
                    ("Quốc tế nổi bật", "top pop hits 2025 official audio")
                ]
                extra.append(contentsOf: await fetchFallbackQuerySections(queries: queries))
            }
        } else {
            if let trendingJSON = try? await postInnerTube(
                endpoint: webBrowseEndpoint,
                origin: "https://www.youtube.com",
                clientName: "WEB",
                clientVersion: "2.20240826.01.00",
                extraBody: ["browseId": "FEtrending"],
                cookie: auth.isLoggedIn ? auth.cookie : nil,
                authorization: auth.isLoggedIn ? auth.webAuth : nil
            ) {
                extra.append(contentsOf: parseVideoSections(from: trendingJSON, defaultTitle: "Thịnh hành trên YouTube"))
            }

            if extra.count < 2 {
                let queries = [
                    ("MV Âm nhạc nổi bật", "official music video việt nam 2025"),
                    ("Live & Acoustic", "live acoustic session music")
                ]
                extra.append(contentsOf: await fetchFallbackQuerySections(queries: queries))
            }
        }

        return extra
    }

    private func fetchFallbackQuerySections(queries: [(String, String)]) async -> [HomeSection] {
        var sections: [HomeSection] = []
        for (index, entry) in queries.enumerated() {
            if let tracks = try? await YouTubeSearchService.shared.search(query: entry.1), !tracks.isEmpty {
                sections.append(
                    HomeSection(
                        id: "fallback-\(index)-\(entry.0)",
                        title: entry.0,
                        items: tracks.prefix(12).map { .track($0) }
                    )
                )
            }
        }
        return sections
    }

    // MARK: - Section Merging & Deduplication

    func mergeSections(existing: [HomeSection], incoming: [HomeSection]) -> [HomeSection] {
        var result = existing
        var seenTitles = Dictionary(uniqueKeysWithValues: result.enumerated().map { ($0.element.title.lowercased(), $0.offset) })

        for section in incoming {
            guard !section.items.isEmpty else { continue }
            let key = section.title.lowercased()
            if let existingIdx = seenTitles[key] {
                var existingItemIDs = Set(result[existingIdx].items.map(\.id))
                let newItems = section.items.filter { existingItemIDs.insert($0.id).inserted }
                result[existingIdx].items.append(contentsOf: newItems)
            } else {
                seenTitles[key] = result.count
                result.append(section)
            }
        }
        return result
    }

    // MARK: - Continuation Token Extraction

    private func extractContinuationToken(from node: Any) -> String? {
        if let dict = node as? [String: Any] {
            // 1. continuations[0].nextContinuationData.continuation
            if let continuations = dict["continuations"] as? [[String: Any]],
               let first = continuations.first,
               let nextData = first["nextContinuationData"] as? [String: Any],
               let token = nextData["continuation"] as? String,
               !token.isEmpty {
                return token
            }

            // 2. continuationItemRenderer.continuationEndpoint.continuationCommand.token
            if let contItem = dict["continuationItemRenderer"] as? [String: Any],
               let endpoint = contItem["continuationEndpoint"] as? [String: Any],
               let command = endpoint["continuationCommand"] as? [String: Any],
               let token = command["token"] as? String,
               !token.isEmpty {
                return token
            }

            for value in dict.values {
                if let found = extractContinuationToken(from: value) {
                    return found
                }
            }
        } else if let array = node as? [Any] {
            for element in array {
                if let found = extractContinuationToken(from: element) {
                    return found
                }
            }
        }
        return nil
    }

    // MARK: - YouTube Music Home Parser (Tracks + Playlists + Mixes + Albums)

    private func parseMusicSections(from json: [String: Any]) -> [HomeSection] {
        var sections: [HomeSection] = []
        collectMusicShelves(from: json, into: &sections)
        return sections
    }

    private func collectMusicShelves(from node: Any, into sections: inout [HomeSection]) {
        if let dict = node as? [String: Any] {
            if let shelf = dict["musicCarouselShelfRenderer"] as? [String: Any] {
                if let section = parseMusicShelf(shelf, fallbackIndex: sections.count) {
                    sections.append(section)
                }
                return
            }

            if let shelf = dict["musicShelfRenderer"] as? [String: Any] {
                if let section = parseMusicShelf(shelf, fallbackIndex: sections.count) {
                    sections.append(section)
                }
                return
            }

            for value in dict.values {
                collectMusicShelves(from: value, into: &sections)
            }
        } else if let array = node as? [Any] {
            for element in array {
                collectMusicShelves(from: element, into: &sections)
            }
        }
    }

    private func parseMusicShelf(_ shelf: [String: Any], fallbackIndex: Int) -> HomeSection? {
        let headerTitle = extractMusicShelfTitle(from: shelf) ?? "Đề xuất âm nhạc"
        guard let contents = shelf["contents"] as? [[String: Any]] else { return nil }

        var items: [HomeItem] = []
        var seen = Set<String>()

        for entry in contents {
            if let twoRow = entry["musicTwoRowItemRenderer"] as? [String: Any],
               let item = parseMusicTwoRowItem(twoRow),
               seen.insert(item.id).inserted {
                items.append(item)
            } else if let responsive = entry["musicResponsiveListItemRenderer"] as? [String: Any],
                      let item = parseMusicResponsiveListItem(responsive),
                      seen.insert(item.id).inserted {
                items.append(item)
            }
        }

        guard !items.isEmpty else { return nil }
        return HomeSection(
            id: "music-\(fallbackIndex)-\(headerTitle)",
            title: headerTitle,
            items: items
        )
    }

    private func extractMusicShelfTitle(from shelf: [String: Any]) -> String? {
        if let header = shelf["header"] as? [String: Any],
           let basicHeader = header["musicCarouselShelfBasicHeaderRenderer"] as? [String: Any],
           let title = extractText(from: basicHeader["title"]) {
            return title
        }
        return extractText(from: shelf["title"])
    }

    private func parseMusicTwoRowItem(_ item: [String: Any]) -> HomeItem? {
        let title = extractText(from: item["title"]) ?? "Không có tiêu đề"
        let subtitle = extractText(from: item["subtitle"]) ?? "YouTube Music"
        let thumbnail = extractThumbnailURL(from: item["thumbnailRenderer"]) ?? ""

        let nav = item["navigationEndpoint"] as? [String: Any]

        // 1. Playlist / Album via browseEndpoint (VL..., MPRE...)
        if let browseEndpoint = nav?["browseEndpoint"] as? [String: Any],
           let browseId = browseEndpoint["browseId"] as? String,
           isPlayableBrowseId(browseId) {
            let playlistId = stripVLPrefix(from: browseId)
            let isMix = browseId.hasPrefix("VLRD")
                || (playlistId?.hasPrefix("RD") == true)
                || title.lowercased().contains("mix")
            let playlist = RemotePlaylist(
                browseId: browseId,
                playlistId: playlistId,
                seedVideoId: nil,
                title: title,
                subtitle: subtitle,
                thumbnailURL: thumbnail,
                isMix: isMix
            )
            return .playlist(playlist)
        }

        // 2. Mix / Radio via watchPlaylistEndpoint
        if let watchPlaylist = nav?["watchPlaylistEndpoint"] as? [String: Any],
           let playlistId = watchPlaylist["playlistId"] as? String,
           !playlistId.isEmpty {
            let isMix = playlistId.hasPrefix("RD") || title.lowercased().contains("mix")
            let playlist = RemotePlaylist(
                browseId: nil,
                playlistId: playlistId,
                seedVideoId: nil,
                title: title,
                subtitle: subtitle.isEmpty ? "YouTube Mix" : subtitle,
                thumbnailURL: thumbnail,
                isMix: isMix
            )
            return .playlist(playlist)
        }

        // 3. watchEndpoint -> check if Mix (RD... playlistId without single duration) or Track
        if let watchEndpoint = nav?["watchEndpoint"] as? [String: Any],
           let videoID = validateVideoID(watchEndpoint["videoId"] as? String) {
            let playlistId = watchEndpoint["playlistId"] as? String
            let hasSingleDuration = subtitleContainsDuration(subtitle)

            if let playlistId, playlistId.hasPrefix("RD"), !hasSingleDuration {
                let playlist = RemotePlaylist(
                    browseId: nil,
                    playlistId: playlistId,
                    seedVideoId: videoID,
                    title: title,
                    subtitle: subtitle.isEmpty ? "YouTube Mix" : subtitle,
                    thumbnailURL: thumbnail.isEmpty ? "https://i.ytimg.com/vi/\(videoID)/hqdefault.jpg" : thumbnail,
                    isMix: true
                )
                return .playlist(playlist)
            }

            let channelName = subtitle
                .components(separatedBy: "•")
                .first?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? subtitle

            return .track(
                Track(
                    videoID: videoID,
                    title: title,
                    channelName: channelName.isEmpty ? "YouTube Music" : channelName,
                    duration: extractDurationFromSubtitle(subtitle),
                    thumbnailURL: thumbnail.isEmpty ? "https://i.ytimg.com/vi/\(videoID)/hqdefault.jpg" : thumbnail
                )
            )
        }

        // 4. Fallback: search nested videoID (e.g. play button overlay)
        if let videoID = findVideoID(in: item) {
            let channelName = subtitle
                .components(separatedBy: "•")
                .first?
                .trimmingCharacters(in: .whitespacesAndNewlines) ?? "YouTube Music"
            return .track(
                Track(
                    videoID: videoID,
                    title: title,
                    channelName: channelName.isEmpty ? "YouTube Music" : channelName,
                    duration: extractDurationFromSubtitle(subtitle),
                    thumbnailURL: thumbnail.isEmpty ? "https://i.ytimg.com/vi/\(videoID)/hqdefault.jpg" : thumbnail
                )
            )
        }

        return nil
    }

    private func parseMusicResponsiveListItem(_ item: [String: Any]) -> HomeItem? {
        var title = "Không có tiêu đề"
        var subtitle = "YouTube Music"
        var duration: TimeInterval = 0

        if let flexColumns = item["flexColumns"] as? [[String: Any]] {
            if flexColumns.indices.contains(0),
               let col = flexColumns[0]["musicResponsiveListItemFlexColumnRenderer"] as? [String: Any],
               let extracted = extractText(from: col["text"]) {
                title = extracted
            }
            if flexColumns.indices.contains(1),
               let col = flexColumns[1]["musicResponsiveListItemFlexColumnRenderer"] as? [String: Any],
               let extracted = extractText(from: col["text"]) {
                subtitle = extracted
                duration = extractDurationFromSubtitle(extracted)
            }
        }

        if let fixedColumns = item["fixedColumns"] as? [[String: Any]],
           let firstFixed = fixedColumns.first?["musicResponsiveListItemFixedColumnRenderer"] as? [String: Any],
           let durText = extractText(from: firstFixed["text"]) {
            let parsed = TimeFormatter.parseYouTubeDuration(durText)
            if parsed > 0 {
                duration = parsed
            }
        }

        let thumbnail = extractThumbnailURL(from: item["thumbnail"]) ?? ""

        // Check if this responsive item is a Playlist/Album/Mix
        if let nav = item["navigationEndpoint"] as? [String: Any] {
            if let browse = nav["browseEndpoint"] as? [String: Any],
               let browseId = browse["browseId"] as? String,
               isPlayableBrowseId(browseId) {
                let playlistId = stripVLPrefix(from: browseId)
                let isMix = browseId.hasPrefix("VLRD") || (playlistId?.hasPrefix("RD") == true)
                return .playlist(
                    RemotePlaylist(
                        browseId: browseId,
                        playlistId: playlistId,
                        seedVideoId: nil,
                        title: title,
                        subtitle: subtitle,
                        thumbnailURL: thumbnail,
                        isMix: isMix
                    )
                )
            }
            if let watchPlaylist = nav["watchPlaylistEndpoint"] as? [String: Any],
               let playlistId = watchPlaylist["playlistId"] as? String,
               !playlistId.isEmpty {
                return .playlist(
                    RemotePlaylist(
                        browseId: nil,
                        playlistId: playlistId,
                        seedVideoId: nil,
                        title: title,
                        subtitle: subtitle,
                        thumbnailURL: thumbnail,
                        isMix: playlistId.hasPrefix("RD")
                    )
                )
            }
        }

        guard let videoID = findVideoID(in: item) else { return nil }
        let artist = subtitle
            .components(separatedBy: "•")
            .first?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? "YouTube Music"

        return .track(
            Track(
                videoID: videoID,
                title: title,
                channelName: artist.isEmpty ? "YouTube Music" : artist,
                duration: duration,
                thumbnailURL: thumbnail.isEmpty ? "https://i.ytimg.com/vi/\(videoID)/hqdefault.jpg" : thumbnail
            )
        )
    }

    // MARK: - YouTube Video Home Parser (videoRenderer, playlistRenderer, radioRenderer, lockupViewModel)

    private func parseVideoSections(from json: [String: Any], defaultTitle: String) -> [HomeSection] {
        var namedSections: [HomeSection] = []
        var looseItems: [HomeItem] = []
        var seen = Set<String>()

        collectVideoShelves(from: json, sections: &namedSections, looseItems: &looseItems, seen: &seen)

        var result: [HomeSection] = []
        if !looseItems.isEmpty {
            let chunkSize = 12
            var start = 0
            var chunkIndex = 0
            while start < looseItems.count && chunkIndex < 6 {
                let end = min(start + chunkSize, looseItems.count)
                let slice = Array(looseItems[start..<end])
                let title: String
                switch chunkIndex {
                case 0: title = defaultTitle
                case 1: title = "Khám phá thêm"
                case 2: title = "Danh sách & Mix gợi ý"
                default: title = "Đề xuất khác"
                }
                result.append(HomeSection(id: "video-chunk-\(chunkIndex)-\(slice.first?.id ?? "")", title: title, items: slice))
                start = end
                chunkIndex += 1
            }
        }

        result.append(contentsOf: namedSections)
        return result
    }

    private func collectVideoShelves(
        from node: Any,
        sections: inout [HomeSection],
        looseItems: inout [HomeItem],
        seen: inout Set<String>
    ) {
        if let dict = node as? [String: Any] {
            if isAdOrShortsContainer(dict) {
                return
            }

            if let shelf = dict["shelfRenderer"] as? [String: Any] {
                let title = extractText(from: shelf["title"]) ?? "Đề xuất"
                var shelfItems: [HomeItem] = []
                collectLooseVideoItems(from: shelf["content"] as Any, into: &shelfItems, seen: &seen)
                if !shelfItems.isEmpty {
                    sections.append(HomeSection(id: "video-shelf-\(sections.count)-\(title)", title: title, items: shelfItems))
                }
                return
            }

            if let item = parseAnyVideoHomeRenderer(dict),
               seen.insert(item.id).inserted {
                looseItems.append(item)
                return
            }

            for value in dict.values {
                collectVideoShelves(from: value, sections: &sections, looseItems: &looseItems, seen: &seen)
            }
        } else if let array = node as? [Any] {
            for element in array {
                collectVideoShelves(from: element, sections: &sections, looseItems: &looseItems, seen: &seen)
            }
        }
    }

    private func collectLooseVideoItems(from node: Any, into items: inout [HomeItem], seen: inout Set<String>) {
        if let dict = node as? [String: Any] {
            if isAdOrShortsContainer(dict) {
                return
            }
            if let item = parseAnyVideoHomeRenderer(dict),
               seen.insert(item.id).inserted {
                items.append(item)
                return
            }
            for value in dict.values {
                collectLooseVideoItems(from: value, into: &items, seen: &seen)
            }
        } else if let array = node as? [Any] {
            for element in array {
                collectLooseVideoItems(from: element, into: &items, seen: &seen)
            }
        }
    }

    private func parseAnyVideoHomeRenderer(_ dict: [String: Any]) -> HomeItem? {
        if let video = (dict["videoRenderer"] ?? dict["gridVideoRenderer"]) as? [String: Any],
           let track = parseStandardVideoRenderer(video) {
            return .track(track)
        }

        if let playlist = dict["playlistRenderer"] as? [String: Any],
           let remote = parsePlaylistOrRadioRenderer(playlist, forceMix: false) {
            return .playlist(remote)
        }

        if let radio = dict["radioRenderer"] as? [String: Any],
           let remote = parsePlaylistOrRadioRenderer(radio, forceMix: true) {
            return .playlist(remote)
        }

        if let lockup = dict["lockupViewModel"] as? [String: Any],
           let item = parseLockupViewModel(lockup) {
            return item
        }

        return nil
    }

    private func parsePlaylistOrRadioRenderer(_ renderer: [String: Any], forceMix: Bool) -> RemotePlaylist? {
        let playlistId = renderer["playlistId"] as? String
        let nav = renderer["navigationEndpoint"] as? [String: Any]
        let watchEndpoint = nav?["watchEndpoint"] as? [String: Any]
        let browseEndpoint = nav?["browseEndpoint"] as? [String: Any]

        let resolvedPlaylistId = playlistId ?? (watchEndpoint?["playlistId"] as? String)
        let browseId = browseEndpoint?["browseId"] as? String
        let seedVideoId = validateVideoID(watchEndpoint?["videoId"] as? String)

        guard resolvedPlaylistId != nil || browseId != nil else { return nil }

        let title = extractText(from: renderer["title"]) ?? "Danh sách phát"
        let channel = extractText(from: renderer["shortBylineText"])
            ?? extractText(from: renderer["longBylineText"])
            ?? (forceMix ? "YouTube Mix" : "Playlist")
        let countText = extractText(from: renderer["videoCountText"])
        let subtitle = [channel, countText].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " • ")
        let thumbnail = extractThumbnailURL(from: renderer["thumbnail"])
            ?? extractThumbnailURL(from: renderer["thumbnails"])
            ?? (seedVideoId.map { "https://i.ytimg.com/vi/\($0)/hqdefault.jpg" } ?? "")

        let isMix = forceMix || (resolvedPlaylistId?.hasPrefix("RD") == true)
        return RemotePlaylist(
            browseId: browseId,
            playlistId: resolvedPlaylistId,
            seedVideoId: seedVideoId,
            title: title,
            subtitle: subtitle.isEmpty ? (isMix ? "YouTube Mix" : "Playlist") : subtitle,
            thumbnailURL: thumbnail,
            isMix: isMix
        )
    }

    /// Parses YouTube's modern `lockupViewModel` used on Home for Mixes, Playlists, and Videos.
    private func parseLockupViewModel(_ lockup: [String: Any]) -> HomeItem? {
        let contentType = (lockup["contentType"] as? String ?? "").uppercased()
        let contentId = lockup["contentId"] as? String ?? ""

        // Extract title & subtitle from metadata.lockupMetadataViewModel
        let metadata = lockup["metadata"] as? [String: Any]
        let lockupMeta = metadata?["lockupMetadataViewModel"] as? [String: Any]
        let titleObj = lockupMeta?["title"] as? [String: Any]
        let title = (titleObj?["content"] as? String) ?? "Không có tiêu đề"
        let subtitle = extractLockupSubtitle(from: lockupMeta)

        // Extract thumbnail from collectionThumbnailViewModel or thumbnailViewModel
        let thumbnail = extractLockupThumbnail(from: lockup["contentImage"])

        // Extract navigation endpoints from rendererContext.commandContext.onTap.innertubeCommand
        let command = (((lockup["rendererContext"] as? [String: Any])?["commandContext"] as? [String: Any])?["onTap"] as? [String: Any])?["innertubeCommand"] as? [String: Any]
        let watchEndpoint = command?["watchEndpoint"] as? [String: Any]
        let browseEndpoint = command?["browseEndpoint"] as? [String: Any]

        let endpointVideoId = validateVideoID(watchEndpoint?["videoId"] as? String)
        let endpointPlaylistId = watchEndpoint?["playlistId"] as? String
        let endpointBrowseId = browseEndpoint?["browseId"] as? String

        let isPlaylistType = contentType.contains("PLAYLIST") || contentType.contains("MIX")
        let isMixType = contentType.contains("MIX")
            || (endpointPlaylistId?.hasPrefix("RD") == true)
            || contentId.hasPrefix("RD")

        if isPlaylistType || isMixType {
            let playlistId = endpointPlaylistId ?? (contentId.isEmpty ? nil : contentId)
            let browseId = endpointBrowseId ?? (playlistId != nil && !isMixType ? "VL\(playlistId!)" : nil)
            guard playlistId != nil || browseId != nil else { return nil }

            let remote = RemotePlaylist(
                browseId: browseId,
                playlistId: playlistId,
                seedVideoId: endpointVideoId,
                title: title,
                subtitle: subtitle.isEmpty ? (isMixType ? "YouTube Mix" : "Playlist") : subtitle,
                thumbnailURL: thumbnail ?? (endpointVideoId.map { "https://i.ytimg.com/vi/\($0)/hqdefault.jpg" } ?? ""),
                isMix: isMixType
            )
            return .playlist(remote)
        }

        if contentType.contains("VIDEO") || endpointVideoId != nil {
            guard let videoID = endpointVideoId ?? validateVideoID(contentId) else { return nil }
            let channelName = subtitle.isEmpty ? "YouTube" : subtitle
            return .track(
                Track(
                    videoID: videoID,
                    title: title,
                    channelName: channelName,
                    duration: 0,
                    thumbnailURL: thumbnail ?? "https://i.ytimg.com/vi/\(videoID)/hqdefault.jpg"
                )
            )
        }

        return nil
    }

    private func extractLockupSubtitle(from lockupMeta: [String: Any]?) -> String {
        guard let rows = ((lockupMeta?["metadata"] as? [String: Any])?["contentMetadataViewModel"] as? [String: Any])?["metadataRows"] as? [[String: Any]] else {
            return ""
        }
        var parts: [String] = []
        for row in rows {
            if let metadataParts = row["metadataParts"] as? [[String: Any]] {
                for part in metadataParts {
                    if let text = (part["text"] as? [String: Any])?["content"] as? String, !text.isEmpty {
                        parts.append(text)
                    }
                }
            }
        }
        return parts.prefix(2).joined(separator: " • ")
    }

    private func extractLockupThumbnail(from contentImage: Any?) -> String? {
        guard let dict = contentImage as? [String: Any] else { return nil }

        // 1. collectionThumbnailViewModel.primaryThumbnail.thumbnailViewModel.image.sources
        if let collection = dict["collectionThumbnailViewModel"] as? [String: Any],
           let primary = collection["primaryThumbnail"] as? [String: Any],
           let thumbVM = primary["thumbnailViewModel"] as? [String: Any],
           let url = extractImageSourceURL(from: thumbVM["image"]) {
            return url
        }

        // 2. thumbnailViewModel.image.sources
        if let thumbVM = dict["thumbnailViewModel"] as? [String: Any],
           let url = extractImageSourceURL(from: thumbVM["image"]) {
            return url
        }

        return extractThumbnailURL(from: dict)
    }

    private func extractImageSourceURL(from imageObj: Any?) -> String? {
        guard let dict = imageObj as? [String: Any],
              let sources = dict["sources"] as? [[String: Any]],
              let best = sources.last,
              let urlString = best["url"] as? String else {
            return nil
        }
        return urlString.hasPrefix("//") ? "https:\(urlString)" : urlString
    }

    private func isAdOrShortsContainer(_ dict: [String: Any]) -> Bool {
        if dict["adSlotRenderer"] != nil ||
            dict["promotedSparklesWebRenderer"] != nil ||
            dict["promotedVideoRenderer"] != nil ||
            dict["reelShelfRenderer"] != nil ||
            dict["reelItemRenderer"] != nil ||
            dict["shortsLockupViewModel"] != nil {
            return true
        }
        if let richShelf = dict["richShelfRenderer"] as? [String: Any],
           let title = extractText(from: richShelf["title"])?.lowercased(),
           title.contains("shorts") {
            return true
        }
        return false
    }

    private func parseStandardVideoRenderer(_ renderer: [String: Any]) -> Track? {
        guard let videoID = validateVideoID(renderer["videoId"] as? String) else {
            return nil
        }
        if let nav = renderer["navigationEndpoint"] as? [String: Any], nav["reelWatchEndpoint"] != nil {
            return nil
        }

        let title = extractText(from: renderer["title"]) ?? "Không có tiêu đề"
        let channelName = extractText(from: renderer["ownerText"])
            ?? extractText(from: renderer["shortBylineText"])
            ?? extractText(from: renderer["longBylineText"])
            ?? "YouTube"
        let duration = TimeFormatter.parseYouTubeDuration(extractText(from: renderer["lengthText"]))
        let thumbnail = extractThumbnailURL(from: renderer["thumbnail"])
            ?? "https://i.ytimg.com/vi/\(videoID)/hqdefault.jpg"

        return Track(
            videoID: videoID,
            title: title,
            channelName: channelName,
            duration: duration,
            thumbnailURL: thumbnail
        )
    }

    // MARK: - Playlist Detail Track Collectors

    private func collectPlaylistTracksFromBrowse(from node: Any, into tracks: inout [Track], seen: inout Set<String>) {
        if let dict = node as? [String: Any] {
            if let responsive = dict["musicResponsiveListItemRenderer"] as? [String: Any],
               case .track(let track)? = parseMusicResponsiveListItem(responsive),
               seen.insert(track.videoID).inserted {
                tracks.append(track)
                return
            }

            if let playlistVideo = dict["playlistVideoRenderer"] as? [String: Any],
               let track = parseStandardVideoRenderer(playlistVideo),
               seen.insert(track.videoID).inserted {
                tracks.append(track)
                return
            }

            for value in dict.values {
                collectPlaylistTracksFromBrowse(from: value, into: &tracks, seen: &seen)
            }
        } else if let array = node as? [Any] {
            for element in array {
                collectPlaylistTracksFromBrowse(from: element, into: &tracks, seen: &seen)
            }
        }
    }

    private func collectPlaylistPanelTracks(from node: Any, into tracks: inout [Track], seen: inout Set<String>) {
        if let dict = node as? [String: Any] {
            if let panelItem = dict["playlistPanelVideoRenderer"] as? [String: Any],
               let videoID = validateVideoID(panelItem["videoId"] as? String),
               seen.insert(videoID).inserted {
                let title = extractText(from: panelItem["title"]) ?? "Không có tiêu đề"
                let artist = extractText(from: panelItem["shortBylineText"])
                    ?? extractText(from: panelItem["longBylineText"])
                    ?? "YouTube"
                let duration = TimeFormatter.parseYouTubeDuration(extractText(from: panelItem["lengthText"]))
                let thumbnail = extractThumbnailURL(from: panelItem["thumbnail"])
                    ?? "https://i.ytimg.com/vi/\(videoID)/hqdefault.jpg"
                tracks.append(
                    Track(
                        videoID: videoID,
                        title: title,
                        channelName: artist,
                        duration: duration,
                        thumbnailURL: thumbnail
                    )
                )
                return
            }

            for value in dict.values {
                collectPlaylistPanelTracks(from: value, into: &tracks, seen: &seen)
            }
        } else if let array = node as? [Any] {
            for element in array {
                collectPlaylistPanelTracks(from: element, into: &tracks, seen: &seen)
            }
        }
    }

    // MARK: - Generic InnerTube JSON Utilities

    private func isPlayableBrowseId(_ browseId: String) -> Bool {
        browseId.hasPrefix("VL") || browseId.hasPrefix("MPRE")
    }

    private func stripVLPrefix(from browseId: String?) -> String? {
        guard let browseId, browseId.hasPrefix("VL") else { return nil }
        let stripped = String(browseId.dropFirst(2))
        return stripped.isEmpty ? nil : stripped
    }

    private func subtitleContainsDuration(_ subtitle: String) -> Bool {
        extractDurationFromSubtitle(subtitle) > 0
    }

    private func extractDurationFromSubtitle(_ subtitle: String) -> TimeInterval {
        let parts = subtitle.components(separatedBy: "•").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        for part in parts.reversed() {
            let parsed = TimeFormatter.parseYouTubeDuration(part)
            if parsed > 0 {
                return parsed
            }
        }
        return 0
    }

    private func findVideoID(in node: Any) -> String? {
        if let dict = node as? [String: Any] {
            if let watchEndpoint = dict["watchEndpoint"] as? [String: Any],
               let valid = validateVideoID(watchEndpoint["videoId"] as? String) {
                return valid
            }
            if let playlistItemData = dict["playlistItemData"] as? [String: Any],
               let valid = validateVideoID(playlistItemData["videoId"] as? String) {
                return valid
            }
            if let valid = validateVideoID(dict["videoId"] as? String) {
                return valid
            }
            for value in dict.values {
                if let found = findVideoID(in: value) {
                    return found
                }
            }
        } else if let array = node as? [Any] {
            for element in array {
                if let found = findVideoID(in: element) {
                    return found
                }
            }
        }
        return nil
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
