import Foundation
import SwiftData

@Model
final class Track {
    var uid: UUID
    var videoID: String
    var title: String
    var channelName: String
    var duration: TimeInterval
    var thumbnailURL: String
    var addedAt: Date
    var sortOrder: Int

    init(
        uid: UUID = UUID(),
        videoID: String,
        title: String,
        channelName: String,
        duration: TimeInterval,
        thumbnailURL: String,
        addedAt: Date = Date(),
        sortOrder: Int = 0
    ) {
        self.uid = uid
        self.videoID = videoID
        self.title = title
        self.channelName = channelName
        self.duration = duration
        self.thumbnailURL = thumbnailURL
        self.addedAt = addedAt
        self.sortOrder = sortOrder
    }

    var highResThumbnailURL: URL? {
        if let url = URL(string: thumbnailURL), !thumbnailURL.isEmpty {
            return url
        }
        return URL(string: "https://i.ytimg.com/vi/\(videoID)/hqdefault.jpg")
    }

    var formattedDuration: String {
        TimeFormatter.format(duration)
    }

    /// Returns a fresh unmanaged copy safe for inserting into another playlist or playback queue.
    func detachedCopy(sortOrder: Int = 0) -> Track {
        Track(
            uid: UUID(),
            videoID: videoID,
            title: title,
            channelName: channelName,
            duration: duration,
            thumbnailURL: thumbnailURL,
            addedAt: Date(),
            sortOrder: sortOrder
        )
    }
}
