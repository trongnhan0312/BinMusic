import SwiftData
import SwiftUI

struct AddToPlaylistSheet: View {
    let track: Track

    @Environment(\.modelContext) private var modelContext
    @Environment(\.dismiss) private var dismiss
    @Query(sort: \Playlist.createdAt, order: .forward) private var playlists: [Playlist]

    @State private var showingNewPlaylistAlert = false
    @State private var newPlaylistName = ""

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Button {
                        newPlaylistName = ""
                        showingNewPlaylistAlert = true
                    } label: {
                        Label("Tạo Playlist mới", systemImage: "plus.circle.fill")
                            .foregroundStyle(Color.accentColor)
                            .fontWeight(.semibold)
                    }
                }

                Section("Chọn Playlist") {
                    ForEach(playlists) { playlist in
                        Button {
                            playlist.appendTrack(track, in: modelContext)
                            try? modelContext.save()
                            dismiss()
                        } label: {
                            HStack(spacing: 12) {
                                Image(systemName: playlist.name == Playlist.defaultFavoritesName ? "heart.fill" : "music.note.list")
                                    .foregroundStyle(playlist.name == Playlist.defaultFavoritesName ? Color.accentColor : .secondary)
                                    .frame(width: 28)

                                VStack(alignment: .leading, spacing: 2) {
                                    Text(playlist.name)
                                        .foregroundStyle(.primary)
                                        .fontWeight(.medium)
                                    Text("\(playlist.tracks.count) bài hát")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }

                                Spacer()

                                if playlist.tracks.contains(where: { $0.videoID == track.videoID }) {
                                    Image(systemName: "checkmark.circle.fill")
                                        .foregroundStyle(.green)
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle("Thêm vào Playlist")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Đóng") { dismiss() }
                }
            }
            .alert("Playlist mới", isPresented: $showingNewPlaylistAlert) {
                TextField("Tên playlist", text: $newPlaylistName)
                Button("Hủy", role: .cancel) {}
                Button("Tạo & Thêm") {
                    let trimmed = newPlaylistName.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !trimmed.isEmpty else { return }
                    let playlist = Playlist(name: trimmed)
                    modelContext.insert(playlist)
                    playlist.appendTrack(track, in: modelContext)
                    try? modelContext.save()
                    dismiss()
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}
