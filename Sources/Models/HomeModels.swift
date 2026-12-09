import Foundation

enum HomeFeedMode: String, CaseIterable, Identifiable {
    case music
    case video

    var id: String { rawValue }

    var title: String {
        switch self {
        case .music: return "Nhạc đề xuất"
        case .video: return "Video đề xuất"
        }
    }
}

enum HomeFilterMode: String, CaseIterable, Identifiable {
    case all
    case playlistsOnly

    var id: String { rawValue }

    var title: String {
        switch self {
        case .all: return "Tất cả"
        case .playlistsOnly: return "Playlist & Mix"
        }
    }
}

struct RemotePlaylist: Identifiable, Hashable, Sendable {
    let id: String
    let browseId: String?
    let playlistId: String?
    let seedVideoId: String?
    let title: String
    let subtitle: String
    let thumbnailURL: String
    let isMix: Bool

    init(
        browseId: String? = nil,
        playlistId: String? = nil,
        seedVideoId: String? = nil,
        title: String,
        subtitle: String,
        thumbnailURL: String,
        isMix: Bool
    ) {
        self.id = playlistId ?? browseId ?? UUID().uuidString
        self.browseId = browseId
        self.playlistId = playlistId
        self.seedVideoId = seedVideoId
        self.title = title
        self.subtitle = subtitle
        self.thumbnailURL = thumbnailURL
        self.isMix = isMix
    }

    var highResThumbnailURL: URL? {
        if let url = URL(string: thumbnailURL), !thumbnailURL.isEmpty {
            return url
        }
        if let seedVideoId, !seedVideoId.isEmpty {
            return URL(string: "https://i.ytimg.com/vi/\(seedVideoId)/hqdefault.jpg")
        }
        return nil
    }
}

enum HomeItem: Identifiable, Hashable {
    case track(Track)
    case playlist(RemotePlaylist)

    var id: String {
        switch self {
        case .track(let track):
            return "track-\(track.videoID)"
        case .playlist(let playlist):
            return "playlist-\(playlist.id)"
        }
    }

    var isPlaylist: Bool {
        if case .playlist = self { return true }
        return false
    }

    var trackValue: Track? {
        if case .track(let track) = self { return track }
        return nil
    }

    static func == (lhs: HomeItem, rhs: HomeItem) -> Bool {
        lhs.id == rhs.id
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(id)
    }
}

struct HomeSection: Identifiable {
    let id: String
    let title: String
    var items: [HomeItem]

    var tracksOnly: [Track] {
        items.compactMap(\.trackValue)
    }
}

struct HomeFeedPage {
    let sections: [HomeSection]
    let continuationToken: String?
}
