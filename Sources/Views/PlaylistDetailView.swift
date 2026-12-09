import SwiftData
import SwiftUI

struct PlaylistDetailView: View {
    @Environment(\.modelContext) private var modelContext
    @Environment(\.dismiss) private var dismiss
    @Bindable var playlist: Playlist

    @State private var player = AudioPlayerManager.shared
    @State private var editMode: EditMode = .inactive

    private var tracks: [Track] {
        playlist.orderedTracks
    }

    private var isPlayingThisPlaylist: Bool {
        guard let currentID = player.currentTrack?.videoID else { return false }
        return player.isPlaying && tracks.contains(where: { $0.videoID == currentID })
    }

    var body: some View {
        ZStack(alignment: .top) {
            AppTheme.background.ignoresSafeArea()

            if tracks.isEmpty {
                VStack(spacing: 16) {
                    topBar
                    Spacer()
                    ContentUnavailableView {
                        Label("Playlist trống", systemImage: "music.note")
                    } description: {
                        Text("Tìm bài hát ở tab Tìm kiếm và chọn \"Thêm vào Playlist\" để lưu vào đây.")
                    }
                    Spacer()
                }
            } else {
                List {
                    Section {
                        spotifyHeader
                            .listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 8, trailing: 0))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                    }

                    Section {
                        ForEach(Array(tracks.enumerated()), id: \.element.uid) { index, track in
                            Button {
                                player.playPlaylist(tracks, startIndex: index)
                            } label: {
                                TrackRowView(
                                    track: track,
                                    isCurrentTrack: player.currentTrack?.videoID == track.videoID,
                                    isPlaying: player.isPlaying
                                )
                            }
                            .buttonStyle(.plain)
                            .listRowBackground(AppTheme.background)
                            .listRowSeparatorTint(AppTheme.hairline)
                        }
                        .onDelete { offsets in
                            playlist.removeTracks(at: offsets, in: modelContext)
                            try? modelContext.save()
                        }
                        .onMove { source, destination in
                            playlist.moveTracks(from: source, to: destination)
                            try? modelContext.save()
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
                .environment(\.editMode, $editMode)
                .ignoresSafeArea(edges: .top)

                topBar
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .onAppear {
            if let first = tracks.first {
                AudioStreamResolver.prefetch(tracks: [first])
            }
        }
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

            if !tracks.isEmpty {
                Button {
                    withAnimation {
                        editMode = editMode == .active ? .inactive : .active
                    }
                } label: {
                    Text(editMode == .active ? "Xong" : "Sắp xếp")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(editMode == .active ? AppTheme.onAccentText : AppTheme.textPrimary)
                        .singleLineFit()
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(
                            editMode == .active ? AppTheme.accent : Color.black.opacity(0.4),
                            in: Capsule()
                        )
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 4)
    }

    private var spotifyHeader: some View {
        ZStack(alignment: .bottom) {
            LinearGradient(
                colors: [
                    AppTheme.accentDarkTint,
                    AppTheme.accentDarkTint.opacity(0.5),
                    AppTheme.background
                ],
                startPoint: .top,
                endPoint: .bottom
            )

            VStack(alignment: .leading, spacing: 18) {
                HStack {
                    Spacer()
                    AsyncImage(url: playlist.coverThumbnailURL) { phase in
                        if let image = phase.image {
                            image
                                .resizable()
                                .scaledToFill()
                        } else {
                            ZStack {
                                AppTheme.surfaceElevated
                                Image(systemName: playlist.name == Playlist.defaultFavoritesName ? "heart.fill" : "music.note.list")
                                    .font(.system(size: 46))
                                    .foregroundStyle(AppTheme.accent)
                            }
                        }
                    }
                    .frame(width: 220, height: 220)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .shadow(color: .black.opacity(0.45), radius: 20, y: 10)
                    Spacer()
                }
                .padding(.top, 64)

                VStack(alignment: .leading, spacing: 5) {
                    Text("Thư viện của bạn")
                        .font(.caption.weight(.bold))
                        .foregroundStyle(AppTheme.accent)
                        .singleLineFit()

                    Text(playlist.name)
                        .font(.title2.bold())
                        .foregroundStyle(AppTheme.textPrimary)
                        .lineLimit(2)

                    Text("\(tracks.count) bài hát")
                        .font(.footnote)
                        .foregroundStyle(AppTheme.textSecondary)
                        .lineLimit(1)
                }

                // Single-row Spotify Action Bar
                HStack(spacing: 8) {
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
                        if isPlayingThisPlaylist {
                            player.pause()
                        } else {
                            AudioStreamResolver.prefetch(tracks: Array(tracks.prefix(2)))
                            player.isShuffle = false
                            player.playPlaylist(tracks, startIndex: 0, shuffled: false)
                        }
                    } label: {
                        ZStack {
                            Circle()
                                .fill(AppTheme.accent)
                                .frame(width: 54, height: 54)
                            Image(systemName: isPlayingThisPlaylist ? "pause.fill" : "play.fill")
                                .font(.title3.weight(.bold))
                                .foregroundStyle(AppTheme.onAccentText)
                                .offset(x: isPlayingThisPlaylist ? 0 : 2)
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 12)
        }
    }
}
