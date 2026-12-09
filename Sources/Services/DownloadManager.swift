import Foundation
import Observation

struct DownloadedTrackRecord: Codable, Identifiable, Hashable {
    var id: String { videoID }
    let videoID: String
    let title: String
    let channelName: String
    let duration: TimeInterval
    let thumbnailURL: String
    let fileName: String
    let fileSizeBytes: Int64
    let downloadedAt: Date

    func toTrack() -> Track {
        Track(
            videoID: videoID,
            title: title,
            channelName: channelName,
            duration: duration,
            thumbnailURL: thumbnailURL,
            addedAt: downloadedAt
        )
    }
}

@MainActor
@Observable
final class DownloadManager {
    static let shared = DownloadManager()

    var records: [DownloadedTrackRecord] = []
    var activeDownloads: Set<String> = []
    var lastError: String?

    private let fileManager = FileManager.default
    private let downloadsDirectory: URL
    private let indexFileURL: URL

    private init() {
        let docs = fileManager.urls(for: .documentDirectory, in: .userDomainMask).first!
        self.downloadsDirectory = docs.appendingPathComponent("BinMusicDownloads", isDirectory: true)
        self.indexFileURL = downloadsDirectory.appendingPathComponent("index.json")

        try? fileManager.createDirectory(at: downloadsDirectory, withIntermediateDirectories: true)
        loadIndex()
    }

    func isDownloaded(_ videoID: String) -> Bool {
        localFileURL(for: videoID) != nil
    }

    func isDownloading(_ videoID: String) -> Bool {
        activeDownloads.contains(videoID)
    }

    func localFileURL(for videoID: String) -> URL? {
        guard let record = records.first(where: { $0.videoID == videoID }) else { return nil }
        let url = downloadsDirectory.appendingPathComponent(record.fileName)
        return fileManager.fileExists(atPath: url.path) ? url : nil
    }

    var totalStorageFormatted: String {
        let total = records.reduce(Int64(0)) { $0 + $1.fileSizeBytes }
        return ByteCountFormatter.string(fromByteCount: total, countStyle: .file)
    }

    func download(track: Track) {
        let videoID = track.videoID
        guard !isDownloaded(videoID), !activeDownloads.contains(videoID) else { return }

        activeDownloads.insert(videoID)
        lastError = nil

        let title = track.title
        let channelName = track.channelName
        let duration = track.duration
        let thumbnailURL = track.thumbnailURL
        let destinationURL = downloadsDirectory.appendingPathComponent("\(videoID).m4a")

        Task {
            do {
                let remoteURL = try await AudioStreamResolver.shared.resolveStreamURL(for: videoID)
                let (tempURL, response) = try await URLSession.shared.download(from: remoteURL)

                if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
                    throw URLError(.badServerResponse)
                }

                if fileManager.fileExists(atPath: destinationURL.path) {
                    try fileManager.removeItem(at: destinationURL)
                }
                try fileManager.moveItem(at: tempURL, to: destinationURL)

                let attrs = try? fileManager.attributesOfItem(atPath: destinationURL.path)
                let size = (attrs?[.size] as? NSNumber)?.int64Value ?? 0

                let record = DownloadedTrackRecord(
                    videoID: videoID,
                    title: title,
                    channelName: channelName,
                    duration: duration,
                    thumbnailURL: thumbnailURL,
                    fileName: "\(videoID).m4a",
                    fileSizeBytes: size,
                    downloadedAt: Date()
                )

                await MainActor.run {
                    self.records.removeAll { $0.videoID == videoID }
                    self.records.insert(record, at: 0)
                    self.activeDownloads.remove(videoID)
                    self.saveIndex()
                }
            } catch {
                await MainActor.run {
                    self.activeDownloads.remove(videoID)
                    self.lastError = "Không thể tải \"\(title)\": \(error.localizedDescription)"
                }
            }
        }
    }

    func deleteDownload(videoID: String) {
        if let record = records.first(where: { $0.videoID == videoID }) {
            let fileURL = downloadsDirectory.appendingPathComponent(record.fileName)
            try? fileManager.removeItem(at: fileURL)
        }
        records.removeAll { $0.videoID == videoID }
        saveIndex()
    }

    func deleteAllDownloads() {
        for record in records {
            let fileURL = downloadsDirectory.appendingPathComponent(record.fileName)
            try? fileManager.removeItem(at: fileURL)
        }
        records.removeAll()
        saveIndex()
    }

    // MARK: - Persistence

    private func loadIndex() {
        guard let data = try? Data(contentsOf: indexFileURL),
              let decoded = try? JSONDecoder().decode([DownloadedTrackRecord].self, from: data) else {
            records = []
            return
        }
        records = decoded.filter {
            fileManager.fileExists(atPath: downloadsDirectory.appendingPathComponent($0.fileName).path)
        }
    }

    private func saveIndex() {
        guard let data = try? JSONEncoder().encode(records) else { return }
        try? data.write(to: indexFileURL, options: [.atomic])
    }
}
