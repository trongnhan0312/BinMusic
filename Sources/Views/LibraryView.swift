import SwiftData
import SwiftUI

struct LibraryView: View {
    @Environment(\.modelContext) private var modelContext
    @Query(sort: \Playlist.createdAt, order: .forward) private var playlists: [Playlist]

    @State private var player = AudioPlayerManager.shared
    @State private var downloads = DownloadManager.shared
    @State private var showingCreateAlert = false
    @State private var newPlaylistName = ""
    @State private var playlistToRename: Playlist?
    @State private var renameText = ""

    var body: some View {
        NavigationStack {
            List {
                Section("Nghe không cần mạng") {
                    NavigationLink {
                        DownloadsView()
                    } label: {
                        HStack(spacing: 14) {
                            ZStack {
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .fill(Color.accentColor.opacity(0.2))
                                Image(systemName: "arrow.down.circle.fill")
                                    .font(.title3)
                                    .foregroundStyle(Color.accentColor)
                            }
                            .frame(width: 54, height: 54)

                            VStack(alignment: .leading, spacing: 4) {
                                Text("Đã tải xuống")
                                    .font(.headline)
                                Text("\(downloads.records.count) bài hát • \(downloads.totalStorageFormatted)")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .padding(.vertical, 4)
                    }
                }

                Section("Playlist của bạn") {
                    ForEach(playlists) { playlist in
                        NavigationLink {
                            PlaylistDetailView(playlist: playlist)
                        } label: {
                            HStack(spacing: 14) {
                                playlistArtwork(for: playlist)

                                VStack(alignment: .leading, spacing: 4) {
                                    Text(playlist.name)
                                        .font(.headline)
                                        .lineLimit(1)
                                    Text("\(playlist.tracks.count) bài hát")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                            }
                            .padding(.vertical, 4)
                        }
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            if playlist.name != Playlist.defaultFavoritesName {
                                Button(role: .destructive) {
                                    modelContext.delete(playlist)
                                    try? modelContext.save()
                                } label: {
                                    Label("Xóa", systemImage: "trash")
                                }
                            }

                            Button {
                                playlistToRename = playlist
                                renameText = playlist.name
                            } label: {
                                Label("Đổi tên", systemImage: "pencil")
                            }
                            .tint(.orange)
                        }
                        .contextMenu {
                            Button {
                                playlistToRename = playlist
                                renameText = playlist.name
                            } label: {
                                Label("Đổi tên Playlist", systemImage: "pencil")
                            }

                            if playlist.name != Playlist.defaultFavoritesName {
                                Button(role: .destructive) {
                                    modelContext.delete(playlist)
                                    try? modelContext.save()
                                } label: {
                                    Label("Xóa Playlist", systemImage: "trash")
                                }
                            }
                        }
                    }
                }

                if player.currentTrack != nil {
                    Section {
                        Color.clear
                            .frame(height: 80)
                            .listRowSeparator(.hidden)
                            .listRowBackground(Color.clear)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(AppTheme.background)
            .navigationTitle("Thư viện")
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        newPlaylistName = ""
                        showingCreateAlert = true
                    } label: {
                        Image(systemName: "plus")
                            .fontWeight(.semibold)
                    }
                }
            }
            .alert("Tạo Playlist mới", isPresented: $showingCreateAlert) {
                TextField("Tên playlist", text: $newPlaylistName)
                Button("Hủy", role: .cancel) {}
                Button("Tạo") {
                    let trimmed = newPlaylistName.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !trimmed.isEmpty else { return }
                    let playlist = Playlist(name: trimmed)
                    modelContext.insert(playlist)
                    try? modelContext.save()
                }
            }
            .alert(
                "Đổi tên Playlist",
                isPresented: Binding(
                    get: { playlistToRename != nil },
                    set: { if !$0 { playlistToRename = nil } }
                )
            ) {
                TextField("Tên mới", text: $renameText)
                Button("Hủy", role: .cancel) {
                    playlistToRename = nil
                }
                Button("Lưu") {
                    let trimmed = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty, let target = playlistToRename {
                        target.name = trimmed
                        try? modelContext.save()
                    }
                    playlistToRename = nil
                }
            }
            .onAppear {
                Playlist.ensureDefaultFavoritesExists(in: modelContext)
            }
        }
    }

    @ViewBuilder
    private func playlistArtwork(for playlist: Playlist) -> some View {
        if let coverURL = playlist.coverThumbnailURL {
            AsyncImage(url: coverURL) { phase in
                if let image = phase.image {
                    image
                        .resizable()
                        .scaledToFill()
                } else {
                    fallbackIcon(isFavorites: playlist.name == Playlist.defaultFavoritesName)
                }
            }
            .frame(width: 54, height: 54)
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        } else {
            fallbackIcon(isFavorites: playlist.name == Playlist.defaultFavoritesName)
        }
    }

    private func fallbackIcon(isFavorites: Bool) -> some View {
        ZStack {
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(isFavorites ? Color.accentColor.opacity(0.2) : Color(.tertiarySystemFill))
            Image(systemName: isFavorites ? "heart.fill" : "music.note.list")
                .font(.title3)
                .foregroundStyle(isFavorites ? Color.accentColor : .secondary)
        }
        .frame(width: 54, height: 54)
    }
}
