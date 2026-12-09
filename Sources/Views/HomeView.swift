import SwiftUI

struct HomeView: View {
    @State private var player = AudioPlayerManager.shared
    @State private var auth = YouTubeAuthManager.shared
    @State private var downloads = DownloadManager.shared

    @State private var feedMode: HomeFeedMode = .music
    @State private var filterMode: HomeFilterMode = .all
    @State private var sections: [HomeSection] = []
    @State private var continuationToken: String?
    @State private var isLoading = false
    @State private var isLoadingMore = false
    @State private var quickPlayingPlaylistID: String?
    @State private var errorMessage: String?
    @State private var isGuestBannerDismissed = false
    @State private var trackForPlaylistSheet: Track?
    @State private var toastMessage: String?

    private var reloadKey: String {
        "\(feedMode.rawValue)-\(auth.authRevision)"
    }

    private var displayedSections: [HomeSection] {
        switch filterMode {
        case .all:
            return sections
        case .playlistsOnly:
            return sections.compactMap { section in
                let filtered = section.items.filter(\.isPlaylist)
                guard !filtered.isEmpty else { return nil }
                return HomeSection(id: section.id, title: section.title, items: filtered)
            }
        }
    }

    var body: some View {
        NavigationStack {
            ZStack(alignment: .bottom) {
                AppTheme.background.ignoresSafeArea()

                ScrollView {
                    VStack(alignment: .leading, spacing: 20) {
                        Picker("Chế độ đề xuất", selection: $feedMode) {
                            ForEach(HomeFeedMode.allCases) { mode in
                                Text(mode.title).tag(mode)
                            }
                        }
                        .pickerStyle(.segmented)
                        .padding(.horizontal, 16)
                        .padding(.top, 4)

                        if !auth.isLoggedIn && !isGuestBannerDismissed {
                            guestBanner
                                .padding(.horizontal, 16)
                        }

                        contentBody

                        if isLoadingMore {
                            HStack(spacing: 10) {
                                ProgressView()
                                Text("Đang tải thêm đề xuất...")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 16)
                        }

                        if player.currentTrack != nil {
                            Color.clear.frame(height: 84)
                        }
                    }
                    .padding(.bottom, 16)
                }
                .refreshable {
                    await loadInitialFeed(forceShowLoader: false)
                }

                if let toastMessage {
                    Text(toastMessage)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 9)
                        .background(.ultraThinMaterial, in: Capsule())
                        .padding(.bottom, player.currentTrack != nil ? 130 : 24)
                        .transition(.opacity.combined(with: .move(edge: .bottom)))
                }
            }
            .navigationTitle("Trang chủ")
            .navigationDestination(for: RemotePlaylist.self) { playlist in
                RemotePlaylistDetailView(remotePlaylist: playlist)
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    HStack(spacing: 10) {
                        Menu {
                            Picker("Bộ lọc", selection: $filterMode) {
                                ForEach(HomeFilterMode.allCases) { mode in
                                    Text(mode.title).tag(mode)
                                }
                            }
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: filterMode == .playlistsOnly ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle")
                                if filterMode == .playlistsOnly {
                                    Text("Playlist")
                                        .font(.caption.weight(.semibold))
                                }
                            }
                            .foregroundStyle(filterMode == .playlistsOnly ? Color.accentColor : .primary)
                        }

                        if auth.isLoggedIn {
                            Image(systemName: "checkmark.seal.fill")
                                .foregroundStyle(Color.accentColor)
                                .accessibilityLabel("Đã kết nối YouTube")
                        }
                    }
                }
            }
            .task(id: reloadKey) {
                await loadInitialFeed(forceShowLoader: sections.isEmpty)
            }
            .sheet(item: $trackForPlaylistSheet) { track in
                AddToPlaylistSheet(track: track)
            }
        }
    }

    // MARK: - Subviews

    private var guestBanner: some View {
        HStack(spacing: 10) {
            Image(systemName: "person.crop.circle.badge.plus")
                .font(.title3)
                .foregroundStyle(Color.accentColor)

            Text("Đăng nhập YouTube trong Cài đặt để xem đề xuất riêng của bạn")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            Spacer(minLength: 4)

            Button {
                withAnimation(.easeInOut(duration: 0.2)) {
                    isGuestBannerDismissed = true
                }
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(.secondary)
                    .frame(width: 26, height: 26)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(AppTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(AppTheme.hairline, lineWidth: 0.75)
        )
    }

    @ViewBuilder
    private var contentBody: some View {
        if isLoading && sections.isEmpty {
            VStack(spacing: 12) {
                ProgressView()
                    .controlSize(.large)
                Text("Đang tải đề xuất...")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity)
            .padding(.top, 90)
        } else if let errorMessage, sections.isEmpty {
            ContentUnavailableView {
                Label("Không thể tải Trang chủ", systemImage: "wifi.exclamationmark")
            } description: {
                Text(errorMessage)
            } actions: {
                Button("Thử lại") {
                    Task { await loadInitialFeed(forceShowLoader: true) }
                }
                .buttonStyle(.borderedProminent)
            }
            .padding(.top, 48)
        } else if displayedSections.isEmpty {
            ContentUnavailableView {
                Label(
                    filterMode == .playlistsOnly ? "Không có Playlist & Mix ở mục này" : "Chưa có nội dung đề xuất",
                    systemImage: "music.note.house"
                )
            } description: {
                Text(
                    filterMode == .playlistsOnly
                        ? "Chuyển bộ lọc về \"Tất cả\" hoặc kéo xuống để tải thêm."
                        : "Kéo xuống để làm mới hoặc tìm bài hát ở tab Tìm kiếm."
                )
            } actions: {
                if filterMode == .playlistsOnly {
                    Button("Xem tất cả") {
                        filterMode = .all
                    }
                    .buttonStyle(.borderedProminent)
                }
            }
            .padding(.top, 48)
        } else {
            LazyVStack(alignment: .leading, spacing: 24) {
                ForEach(Array(displayedSections.enumerated()), id: \.element.id) { idx, section in
                    sectionShelfView(section)
                        .onAppear {
                            if idx >= displayedSections.count - 2 {
                                Task { await loadMoreIfNeeded() }
                            }
                        }
                }
            }
        }
    }

    private func sectionShelfView(_ section: HomeSection) -> some View {
        let sectionTracks = section.tracksOnly

        return VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(section.title)
                    .font(.title3.weight(.bold))
                    .lineLimit(1)
                Spacer()
                if !sectionTracks.isEmpty {
                    Button("Phát tất cả") {
                        AudioStreamResolver.prefetch(tracks: Array(sectionTracks.prefix(2)))
                        player.isShuffle = false
                        player.playPlaylist(sectionTracks, startIndex: 0)
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(AppTheme.accent)
                    .singleLineFit()
                }
            }
            .padding(.horizontal, 16)

            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(alignment: .top, spacing: 14) {
                    ForEach(section.items) { item in
                        switch item {
                        case .track(let track):
                            trackCard(track: track)
                        case .playlist(let playlist):
                            playlistCard(playlist: playlist)
                        }
                    }
                }
                .padding(.horizontal, 16)
            }
        }
    }

    // MARK: - Playlist / Mix Card

    private func playlistCard(playlist: RemotePlaylist) -> some View {
        let cardWidth: CGFloat = feedMode == .music ? 156 : 216
        let imageHeight: CGFloat = feedMode == .music ? 156 : 122
        let isQuickLoading = quickPlayingPlaylistID == playlist.id

        return NavigationLink(value: playlist) {
            VStack(alignment: .leading, spacing: 8) {
                ZStack {
                    AsyncImage(url: playlist.highResThumbnailURL) { phase in
                        if let image = phase.image {
                            image
                                .resizable()
                                .scaledToFill()
                        } else {
                            ZStack {
                                Color(.secondarySystemBackground)
                                Image(systemName: "music.note.list")
                                    .font(.title2)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                    .frame(width: cardWidth, height: imageHeight)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke(Color.accentColor.opacity(0.35), lineWidth: 1)
                    )

                    // Top-left Mix / Playlist badge (dark ink on neon accent for high contrast)
                    VStack {
                        HStack {
                            Label(playlist.isMix ? "Mix" : "Playlist", systemImage: "music.note.list")
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(playlist.isMix ? AppTheme.onAccentText : AppTheme.textPrimary)
                                .singleLineFit()
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(
                                    (playlist.isMix ? AppTheme.accent : Color.black.opacity(0.78)),
                                    in: Capsule()
                                )
                            Spacer()
                        }
                        Spacer()
                        // Bottom-right quick Play button
                        HStack {
                            Spacer()
                            Button {
                                quickPlay(playlist: playlist)
                            } label: {
                                ZStack {
                                    Circle()
                                        .fill(AppTheme.accent)
                                        .frame(width: 34, height: 34)
                                        .shadow(color: .black.opacity(0.45), radius: 6, y: 2)
                                    if isQuickLoading {
                                        ProgressView()
                                            .controlSize(.mini)
                                            .tint(AppTheme.onAccentText)
                                    } else {
                                        Image(systemName: "play.fill")
                                            .font(.caption.weight(.bold))
                                            .foregroundStyle(AppTheme.onAccentText)
                                            .offset(x: 1)
                                    }
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(7)
                }
                .frame(width: cardWidth, height: imageHeight)

                VStack(alignment: .leading, spacing: 2) {
                    Text(playlist.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(2)

                    Text(playlist.subtitle)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            .frame(width: cardWidth, alignment: .leading)
        }
        .buttonStyle(.plain)
    }

    // MARK: - Single Track Card

    private func trackCard(track: Track) -> some View {
        let cardWidth: CGFloat = feedMode == .music ? 156 : 216
        let imageHeight: CGFloat = feedMode == .music ? 156 : 122
        let isCurrent = player.currentTrack?.videoID == track.videoID

        return VStack(alignment: .leading, spacing: 8) {
            ZStack(alignment: .bottomTrailing) {
                AsyncImage(url: track.highResThumbnailURL) { phase in
                    if let image = phase.image {
                        image
                            .resizable()
                            .scaledToFill()
                    } else {
                        ZStack {
                            Color(.secondarySystemBackground)
                            Image(systemName: "music.note")
                                .font(.title2)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                .frame(width: cardWidth, height: imageHeight)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(isCurrent ? Color.accentColor : Color.white.opacity(0.08), lineWidth: isCurrent ? 2 : 0.5)
                )

                if track.duration > 0 {
                    Text(track.formattedDuration)
                        .font(.system(size: 10, weight: .semibold, design: .monospaced))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 2)
                        .background(.black.opacity(0.78), in: RoundedRectangle(cornerRadius: 5))
                        .padding(6)
                }
            }

            HStack(alignment: .top, spacing: 4) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(track.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(isCurrent ? Color.accentColor : .primary)
                        .lineLimit(2)

                    Text(track.channelName)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }

                Spacer(minLength: 0)

                Menu {
                    trackContextActions(for: track)
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .frame(width: 24, height: 24)
                        .contentShape(Rectangle())
                }
            }
        }
        .frame(width: cardWidth)
        .contentShape(Rectangle())
        .onTapGesture {
            player.playSingleTrackWithRadio(track)
        }
        .contextMenu {
            trackContextActions(for: track)
        }
    }

    @ViewBuilder
    private func trackContextActions(for track: Track) -> some View {
        Button {
            player.startRadio(from: track)
            showToast("Đang phát Radio theo bài hát")
        } label: {
            Label("Phát Radio từ bài này", systemImage: "dot.radiowaves.left.and.right")
        }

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

    // MARK: - Data Loading & Infinite Scroll

    private func loadInitialFeed(forceShowLoader: Bool) async {
        if forceShowLoader {
            isLoading = true
        }
        errorMessage = nil
        continuationToken = nil

        let targetMode = feedMode
        do {
            let page = try await YouTubeHomeService.shared.fetchInitialHome(mode: targetMode)
            guard !Task.isCancelled else { return }
            await MainActor.run {
                self.sections = page.sections
                self.continuationToken = page.continuationToken
                self.isLoading = false
                if let firstTrack = page.sections.flatMap(\.tracksOnly).first {
                    AudioStreamResolver.prefetch(tracks: [firstTrack])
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

    private func loadMoreIfNeeded() async {
        guard !isLoading,
              !isLoadingMore,
              let token = continuationToken,
              !token.isEmpty else {
            return
        }

        isLoadingMore = true
        let targetMode = feedMode

        do {
            let nextPage = try await YouTubeHomeService.shared.fetchHomePage(mode: targetMode, continuation: token)
            guard !Task.isCancelled else {
                isLoadingMore = false
                return
            }
            await MainActor.run {
                self.sections = YouTubeHomeService.shared.mergeSections(
                    existing: self.sections,
                    incoming: nextPage.sections
                )
                self.continuationToken = nextPage.continuationToken
                self.isLoadingMore = false
            }
        } catch {
            await MainActor.run {
                self.continuationToken = nil
                self.isLoadingMore = false
            }
        }
    }

    private func quickPlay(playlist: RemotePlaylist) {
        guard quickPlayingPlaylistID == nil else { return }
        quickPlayingPlaylistID = playlist.id

        Task {
            do {
                let tracks = try await YouTubeHomeService.shared.fetchRemotePlaylistTracks(playlist: playlist)
                await MainActor.run {
                    self.quickPlayingPlaylistID = nil
                    if !tracks.isEmpty {
                        AudioStreamResolver.prefetch(tracks: Array(tracks.prefix(2)))
                        self.player.isShuffle = false
                        self.player.playPlaylist(tracks, startIndex: 0)
                    } else {
                        self.showToast("Không tìm thấy bài hát trong danh sách này")
                    }
                }
            } catch {
                await MainActor.run {
                    self.quickPlayingPlaylistID = nil
                    self.showToast("Không thể phát danh sách này")
                }
            }
        }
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
