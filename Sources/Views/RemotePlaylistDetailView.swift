import SwiftData
import SwiftUI

struct RemotePlaylistDetailView: View {
    let remotePlaylist: RemotePlaylist

    @Environment(\.modelContext) private var modelContext
    @Environment(\.dismiss) private var dismiss
    @State private var player = AudioPlayerManager.shared
    @State private var downloads = DownloadManager.shared

    @State private var tracks: [Track] = []
    @State private var isLoading = true
    @State private var errorMessage: String?
    @State private var savedToLibrary = false
    @State private var showStickyTitle = false
    @State private var trackForPlaylistSheet: Track?
    @State private var toastMessage: String?

    private var combinedSubtitle: String {
        let base = remotePlaylist.subtitle.trimmingCharacters(in: .whitespacesAndNewlines)
        if !tracks.isEmpty {
            if base.isEmpty {
                return "\(tracks.count) bài hát"
            }
            return "\(base) • \(tracks.count) bài hát"
        }
        return base.isEmpty ? (remotePlaylist.isMix ? "YouTube Mix" : "Playlist") : base
    }

    private var isPlayingThisPlaylist: Bool {
        guard let currentID = player.currentTrack?.videoID else { return false }
        return player.isPlaying && tracks.contains(where: { $0.videoID == currentID })
    }

    var body: some View {
        ZStack(alignment: .top) {
            AppTheme.background.ignoresSafeArea()

            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    // Seamless Spotify top gradient header
                    ZStack(alignment: .bottom) {
                        LinearGradient(
                            colors: [
                                AppTheme.accentDarkTint,
                                AppTheme.accentDarkTint.opacity(0.55),
                                AppTheme.background
                            ],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                        .ignoresSafeArea(edges: .top)

                        headerContent
                            .padding(.top, 64)
                            .padding(.horizontal, 16)
                            .padding(.bottom, 12)
                    }

                    // Track list section
                    trackListBody
                        .padding(.top, 4)

                    if player.currentTrack != nil {
                        Color.clear.frame(height: 110)
                    } else {
                        Color.clear.frame(height: 28)
                    }
                }
            }
            .coordinateSpace(name: "remotePlaylistScroll")
            .ignoresSafeArea(edges: .top)

            // Sticky top navigation bar (no blur bar slicing the artwork)
            stickyNavigationBar

            // Floating toast
            if let toastMessage {
                VStack {
                    Spacer()
                    Text(toastMessage)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(AppTheme.textPrimary)
                        .singleLineFit()
                        .padding(.horizontal, 16)
                        .padding(.vertical, 10)
                        .background(AppTheme.surfaceElevated, in: Capsule())
                        .overlay(Capsule().stroke(AppTheme.hairline, lineWidth: 0.75))
                        .padding(.bottom, player.currentTrack != nil ? 130 : 28)
                        .transition(.opacity.combined(with: .move(edge: .bottom)))
                }
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .task(id: remotePlaylist.id) {
            await loadTracks()
        }
        .sheet(item: $trackForPlaylistSheet) { track in
            AddToPlaylistSheet(track: track)
        }
    }

    // MARK: - Sticky Top Bar

    private var stickyNavigationBar: some View {
        HStack(spacing: 12) {
            Button {
                dismiss()
            } label: {
                Image(systemName: "chevron.left")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(AppTheme.textPrimary)
                    .frame(width: 38, height: 38)
                    .background(
                        showStickyTitle ? Color.clear : Color.black.opacity(0.35),
                        in: Circle()
                    )
            }
            .frame(width: 44, height: 44)

            Text(remotePlaylist.title)
                .font(.headline)
                .foregroundStyle(AppTheme.textPrimary)
                .lineLimit(1)
                .opacity(showStickyTitle ? 1 : 0)
                .animation(.easeInOut(duration: 0.2), value: showStickyTitle)

            Spacer()

            Color.clear.frame(width: 44, height: 44)
        }
        .padding(.horizontal, 10)
        .padding(.top, 4)
        .padding(.bottom, 6)
        .background(
            AppTheme.background
                .opacity(showStickyTitle ? 0.96 : 0)
                .ignoresSafeArea(edges: .top)
                .animation(.easeInOut(duration: 0.2), value: showStickyTitle)
        )
    }

    // MARK: - Header Content

    private var headerContent: some View {
        VStack(alignment: .leading, spacing: 18) {
            // Centered crisp 220x220 artwork
            HStack {
                Spacer()
                AsyncImage(url: remotePlaylist.highResThumbnailURL ?? tracks.first?.highResThumbnailURL) { phase in
                    if let image = phase.image {
                        image
                            .resizable()
                            .scaledToFill()
                    } else {
                        ZStack {
                            AppTheme.surfaceElevated
                            Image(systemName: "music.note.list")
                                .font(.system(size: 46))
                                .foregroundStyle(AppTheme.textSecondary)
                        }
                    }
                }
                .frame(width: 220, height: 220)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .shadow(color: .black.opacity(0.45), radius: 20, y: 10)
                Spacer()
            }
            .padding(.top, 8)

            // Left-aligned metadata block
            VStack(alignment: .leading, spacing: 6) {
                Text(remotePlaylist.isMix ? "YouTube Mix" : "Danh sách phát")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(AppTheme.accent)
                    .singleLineFit()

                Text(remotePlaylist.title)
                    .font(.title2.bold())
                    .foregroundStyle(AppTheme.textPrimary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .background(
                        GeometryReader { geo in
                            Color.clear
                                .onChange(of: geo.frame(in: .named("remotePlaylistScroll")).minY) { _, minY in
                                    let shouldShow = minY < 76
                                    if shouldShow != showStickyTitle {
                                        showStickyTitle = shouldShow
                                    }
                                }
                        }
                    )

                Text(combinedSubtitle)
                    .font(.footnote)
                    .foregroundStyle(AppTheme.textSecondary)
                    .lineLimit(1)
            }

            // Single-row Spotify Action Bar
            HStack(spacing: 8) {
                Button {
                    savePlaylistToLibrary()
                } label: {
                    Image(systemName: savedToLibrary ? "checkmark.circle.fill" : "plus.circle")
                        .font(.title2)
                        .foregroundStyle(savedToLibrary ? AppTheme.accent : AppTheme.textSecondary)
                        .frame(width: 44, height: 44)
                }
                .disabled(tracks.isEmpty || savedToLibrary)

                Menu {
                    Button {
                        for track in tracks {
                            player.appendToQueue(track: track)
                        }
                        showToast("Đã thêm \(tracks.count) bài vào hàng chờ")
                    } label: {
                        Label("Thêm tất cả vào hàng chờ", systemImage: "text.badge.plus")
                    }

                    if !savedToLibrary {
                        Button {
                            savePlaylistToLibrary()
                        } label: {
                            Label("Lưu vào Thư viện", systemImage: "plus.circle")
                        }
                    }
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.title3)
                        .foregroundStyle(AppTheme.textSecondary)
                        .frame(width: 44, height: 44)
                }
                .disabled(tracks.isEmpty)

                Spacer()

                Button {
                    if tracks.isEmpty { return }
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
                .disabled(tracks.isEmpty)

                Button {
                    guard !tracks.isEmpty else { return }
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
                .disabled(tracks.isEmpty)
                .opacity(tracks.isEmpty ? 0.5 : 1.0)
            }
        }
    }

    // MARK: - Track List Body

    @ViewBuilder
    private var trackListBody: some View {
        if isLoading {
            VStack(spacing: 12) {
                ProgressView()
                    .tint(AppTheme.accent)
                Text("Đang tải danh sách bài hát...")
                    .font(.caption)
                    .foregroundStyle(AppTheme.textSecondary)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 48)
        } else if let errorMessage, tracks.isEmpty {
            VStack(spacing: 12) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.title)
                    .foregroundStyle(AppTheme.textSecondary)
                Text(errorMessage)
                    .font(.subheadline)
                    .foregroundStyle(AppTheme.textSecondary)
                    .multilineTextAlignment(.center)
                Button {
                    Task { await loadTracks() }
                } label: {
                    Text("Thử lại")
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(AppTheme.onAccentText)
                        .singleLineFit()
                        .padding(.horizontal, 24)
                        .padding(.vertical, 10)
                        .background(AppTheme.accent, in: Capsule())
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 40)
            .padding(.horizontal, 24)
        } else {
            LazyVStack(spacing: 2) {
                ForEach(Array(tracks.enumerated()), id: \.element.uid) { index, track in
                    HStack(spacing: 6) {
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

                        Menu {
                            trackMenuItems(for: track)
                        } label: {
                            Image(systemName: "ellipsis")
                                .font(.body)
                                .foregroundStyle(AppTheme.textSecondary)
                                .frame(width: 44, height: 44)
                                .contentShape(Rectangle())
                        }
                    }
                    .padding(.leading, 16)
                    .padding(.trailing, 4)
                    .padding(.vertical, 4)
                }
            }
        }
    }

    @ViewBuilder
    private func trackMenuItems(for track: Track) -> some View {
        Button {
            player.playNext(track: track)
            showToast("Sẽ phát tiếp theo")
        } label: {
            Label("Phát tiếp theo", systemImage: "text.line.first.and.arrowtriangle.forward")
        }

        Button {
            player.appendToQueue(track: track)
            showToast("Đã thêm vào hàng chờ")
        } label: {
            Label("Thêm vào hàng chờ", systemImage: "text.badge.plus")
        }

        Button {
            trackForPlaylistSheet = track
        } label: {
            Label("Thêm vào Playlist", systemImage: "plus.square.on.square")
        }

        Divider()

        if downloads.isDownloaded(track.videoID) {
            Button(role: .destructive) {
                downloads.deleteDownload(videoID: track.videoID)
                showToast("Đã xóa bản tải Offline")
            } label: {
                Label("Xóa bản tải Offline", systemImage: "trash")
            }
        } else {
            Button {
                downloads.download(track: track)
                showToast("Đang tải về nghe Offline...")
            } label: {
                Label("Tải về nghe Offline", systemImage: "arrow.down.circle")
            }
        }
    }

    // MARK: - Actions

    private func loadTracks() async {
        isLoading = true
        errorMessage = nil
        do {
            let fetched = try await YouTubeHomeService.shared.fetchRemotePlaylistTracks(playlist: remotePlaylist)
            guard !Task.isCancelled else { return }
            await MainActor.run {
                self.tracks = fetched
                self.isLoading = false
                if let first = fetched.first {
                    AudioStreamResolver.prefetch(tracks: [first])
                }
            }
        } catch {
            guard !Task.isCancelled else { return }
            await MainActor.run {
                self.errorMessage = error.localizedDescription
                self.isLoading = false
            }
        }
    }

    private func savePlaylistToLibrary() {
        guard !tracks.isEmpty else { return }
        let newPlaylist = Playlist(name: remotePlaylist.title)
        modelContext.insert(newPlaylist)
        for track in tracks {
            newPlaylist.appendTrack(track, in: modelContext)
        }
        try? modelContext.save()
        savedToLibrary = true
        showToast("Đã lưu \"\(remotePlaylist.title)\" vào Thư viện")
    }

    private func showToast(_ message: String) {
        withAnimation(.easeInOut(duration: 0.2)) {
            toastMessage = message
        }
        Task {
            try? await Task.sleep(nanoseconds: 1_800_000_000)
            await MainActor.run {
                withAnimation(.easeInOut(duration: 0.2)) {
                    if self.toastMessage == message {
                        self.toastMessage = nil
                    }
                }
            }
        }
    }
}
