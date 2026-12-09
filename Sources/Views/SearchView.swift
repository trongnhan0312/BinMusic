import SwiftUI

struct SearchView: View {
    @State private var player = AudioPlayerManager.shared
    @State private var downloads = DownloadManager.shared
    @State private var query: String = ""
    @State private var results: [Track] = []
    @State private var isSearching: Bool = false
    @State private var errorMessage: String?
    @State private var hasSearched: Bool = false
    @State private var trackForPlaylistSheet: Track?
    @State private var toastMessage: String?

    var body: some View {
        NavigationStack {
            ZStack(alignment: .bottom) {
                AppTheme.background.ignoresSafeArea()
                contentView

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
            .navigationTitle("BinMusic")
            .searchable(
                text: $query,
                placement: .navigationBarDrawer(displayMode: .always),
                prompt: "Tìm bài hát hoặc dán link YouTube..."
            )
            .onSubmit(of: .search) {
                performSearch()
            }
            .onChange(of: query) { _, newValue in
                if newValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    errorMessage = nil
                }
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    if !query.isEmpty {
                        Button("Tìm") {
                            performSearch()
                        }
                        .fontWeight(.semibold)
                    }
                }
            }
            .sheet(item: $trackForPlaylistSheet) { track in
                AddToPlaylistSheet(track: track)
            }
        }
    }

    @ViewBuilder
    private var contentView: some View {
        if isSearching {
            VStack(spacing: 12) {
                ProgressView()
                    .controlSize(.large)
                Text("Đang tìm trên YouTube...")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let errorMessage {
            ContentUnavailableView {
                Label("Không thể tìm kiếm", systemImage: "wifi.exclamationmark")
            } description: {
                Text(errorMessage)
            } actions: {
                Button("Thử lại") {
                    performSearch()
                }
                .buttonStyle(.borderedProminent)
            }
        } else if results.isEmpty {
            if hasSearched {
                ContentUnavailableView.search(text: query)
            } else {
                VStack(spacing: 16) {
                    Image("BrandLogo")
                        .resizable()
                        .scaledToFit()
                        .frame(width: 104, height: 104)
                        .clipShape(RoundedRectangle(cornerRadius: 24, style: .continuous))
                        .shadow(color: Color.accentColor.opacity(0.35), radius: 18, y: 6)

                    Text("BinMusic")
                        .font(.title2.weight(.bold))

                    Text("Nghe nhạc YouTube không quảng cáo, lời bài hát đồng bộ, bỏ qua intro MV và nghe offline.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 36)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        } else {
            List {
                ForEach(results, id: \.uid) { track in
                    HStack(spacing: 8) {
                        Button {
                            player.playSingleTrackWithRadio(track)
                        } label: {
                            TrackRowView(
                                track: track,
                                isCurrentTrack: player.currentTrack?.videoID == track.videoID,
                                isPlaying: player.isPlaying
                            )
                        }
                        .buttonStyle(.plain)

                        Menu {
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
                        } label: {
                            Image(systemName: "ellipsis")
                                .font(.body)
                                .foregroundStyle(.secondary)
                                .frame(width: 32, height: 32)
                                .contentShape(Rectangle())
                        }
                    }
                    .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 6))
                    .listRowBackground(AppTheme.background)
                    .listRowSeparatorTint(AppTheme.hairline)
                }

                if player.currentTrack != nil {
                    Color.clear
                        .frame(height: 80)
                        .listRowSeparator(.hidden)
                        .listRowBackground(Color.clear)
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
        }
    }

    private func performSearch() {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        isSearching = true
        errorMessage = nil
        hasSearched = true

        Task {
            do {
                let fetched = try await YouTubeSearchService.shared.search(query: trimmed)
                await MainActor.run {
                    self.results = fetched
                    self.isSearching = false
                    if let first = fetched.first {
                        AudioStreamResolver.prefetch(tracks: [first])
                    }
                }
            } catch {
                await MainActor.run {
                    self.errorMessage = error.localizedDescription
                    self.isSearching = false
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
