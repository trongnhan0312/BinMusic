import SwiftUI

struct DownloadsView: View {
    @Environment(\.dismiss) private var dismiss
    @State private var downloads = DownloadManager.shared
    @State private var player = AudioPlayerManager.shared

    private var tracks: [Track] {
        downloads.records.map { $0.toTrack() }
    }

    private var isPlayingDownloads: Bool {
        guard let currentID = player.currentTrack?.videoID else { return false }
        return player.isPlaying && tracks.contains(where: { $0.videoID == currentID })
    }

    var body: some View {
        ZStack(alignment: .top) {
            AppTheme.background.ignoresSafeArea()

            if downloads.records.isEmpty {
                VStack {
                    topBar
                    Spacer()
                    ContentUnavailableView {
                        Label("Chưa có bài hát tải xuống", systemImage: "arrow.down.circle")
                    } description: {
                        Text("Bấm nút ••• ở bất kỳ bài hát nào và chọn \"Tải về nghe Offline\" để lưu file .m4a nghe không cần mạng.")
                    }
                    Spacer()
                }
            } else {
                List {
                    Section {
                        ZStack(alignment: .bottom) {
                            LinearGradient(
                                colors: [AppTheme.accentDarkTint, AppTheme.background],
                                startPoint: .top,
                                endPoint: .bottom
                            )

                            VStack(alignment: .leading, spacing: 14) {
                                Text("Nghe không cần mạng")
                                    .font(.caption.weight(.bold))
                                    .foregroundStyle(AppTheme.accent)
                                    .singleLineFit()
                                    .padding(.top, 56)

                                Text("Đã tải xuống")
                                    .font(.title.bold())
                                    .foregroundStyle(AppTheme.textPrimary)

                                HStack {
                                    Text("\(downloads.records.count) bài hát • \(downloads.totalStorageFormatted)")
                                        .font(.footnote)
                                        .foregroundStyle(AppTheme.textSecondary)
                                        .lineLimit(1)

                                    Spacer()

                                    Button {
                                        player.playPlaylist(tracks, startIndex: 0, shuffled: true)
                                    } label: {
                                        VStack(spacing: 3) {
                                            Image(systemName: "shuffle")
                                                .font(.title3.weight(.semibold))
                                                .foregroundStyle(player.isShuffle ? AppTheme.accent : AppTheme.textSecondary)
                                            Circle()
                                                .fill(player.isShuffle ? AppTheme.accent : Color.clear)
                                                .frame(width: 4, height: 4)
                                        }
                                        .frame(width: 44, height: 44)
                                    }

                                    Button {
                                        if isPlayingDownloads {
                                            player.pause()
                                        } else {
                                            player.isShuffle = false
                                            player.playPlaylist(tracks, startIndex: 0, shuffled: false)
                                        }
                                    } label: {
                                        ZStack {
                                            Circle()
                                                .fill(AppTheme.accent)
                                                .frame(width: 54, height: 54)
                                            Image(systemName: isPlayingDownloads ? "pause.fill" : "play.fill")
                                                .font(.title3.weight(.bold))
                                                .foregroundStyle(AppTheme.onAccentText)
                                                .offset(x: isPlayingDownloads ? 0 : 2)
                                        }
                                    }
                                }
                            }
                            .padding(.horizontal, 16)
                            .padding(.bottom, 12)
                        }
                        .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 6, trailing: 0))
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                    }

                    Section {
                        ForEach(Array(downloads.records.enumerated()), id: \.element.id) { index, record in
                            let track = record.toTrack()
                            Button {
                                player.playPlaylist(tracks, startIndex: index)
                            } label: {
                                HStack {
                                    TrackRowView(
                                        track: track,
                                        isCurrentTrack: player.currentTrack?.videoID == track.videoID,
                                        isPlaying: player.isPlaying
                                    )
                                    Image(systemName: "arrow.down.circle.fill")
                                        .font(.caption)
                                        .foregroundStyle(AppTheme.accent)
                                }
                            }
                            .buttonStyle(.plain)
                            .listRowBackground(AppTheme.background)
                            .listRowSeparatorTint(AppTheme.hairline)
                        }
                        .onDelete { offsets in
                            for index in offsets {
                                guard downloads.records.indices.contains(index) else { continue }
                                downloads.deleteDownload(videoID: downloads.records[index].videoID)
                            }
                        }
                    }

                    if player.currentTrack != nil {
                        Color.clear
                            .frame(height: 90)
                            .listRowSeparator(.hidden)
                            .listRowBackground(Color.clear)
                    }
                }
                .listStyle(.plain)
                .scrollContentBackground(.hidden)
                .ignoresSafeArea(edges: .top)

                topBar
            }
        }
        .toolbar(.hidden, for: .navigationBar)
    }

    private var topBar: some View {
        HStack {
            Button {
                dismiss()
            } label: {
                Image(systemName: "chevron.left")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(AppTheme.textPrimary)
                    .frame(width: 38, height: 38)
                    .background(Color.black.opacity(0.35), in: Circle())
            }
            .frame(width: 44, height: 44)
            Spacer()
        }
        .padding(.horizontal, 12)
        .padding(.top, 4)
    }
}
