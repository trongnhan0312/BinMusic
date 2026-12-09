import Foundation
import SwiftData

@Model
final class Playlist {
    static let defaultFavoritesName = "Yêu thích"

    var id: UUID
    var name: String
    @Relationship(deleteRule: .cascade)
    var tracks: [Track]
    var createdAt: Date

    init(
        id: UUID = UUID(),
        name: String,
        tracks: [Track] = [],
        createdAt: Date = Date()
    ) {
        self.id = id
        self.name = name
        self.tracks = tracks
        self.createdAt = createdAt
    }

    var orderedTracks: [Track] {
        tracks.sorted { lhs, rhs in
            if lhs.sortOrder != rhs.sortOrder {
                return lhs.sortOrder < rhs.sortOrder
            }
            return lhs.addedAt < rhs.addedAt
        }
    }

    var coverThumbnailURL: URL? {
        orderedTracks.first?.highResThumbnailURL
    }

    func appendTrack(_ track: Track, in context: ModelContext) {
        let nextOrder = (tracks.map(\.sortOrder).max() ?? -1) + 1
        let copy = track.detachedCopy(sortOrder: nextOrder)
        context.insert(copy)
        tracks.append(copy)
    }

    func normalizeSortOrder() {
        let sorted = orderedTracks
        for (index, track) in sorted.enumerated() {
            track.sortOrder = index
        }
    }

    func moveTracks(from source: IndexSet, to destination: Int) {
        var current = orderedTracks
        current.move(fromOffsets: source, toOffset: destination)
        for (index, track) in current.enumerated() {
            track.sortOrder = index
        }
    }

    func removeTracks(at offsets: IndexSet, in context: ModelContext) {
        let current = orderedTracks
        for index in offsets {
            guard current.indices.contains(index) else { continue }
            let target = current[index]
            tracks.removeAll { $0.uid == target.uid }
            context.delete(target)
        }
        normalizeSortOrder()
    }

    @MainActor
    static func ensureDefaultFavoritesExists(in context: ModelContext) {
        let descriptor = FetchDescriptor<Playlist>()
        let existing = (try? context.fetch(descriptor)) ?? []
        if !existing.contains(where: { $0.name == defaultFavoritesName }) {
            let favorites = Playlist(name: defaultFavoritesName)
            context.insert(favorites)
            try? context.save()
        }
    }
}
