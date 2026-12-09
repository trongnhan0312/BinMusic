import SwiftUI

struct QueueView: View {
    @Bindable var player: AudioPlayerManager
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Group {
                if player.queue.isEmpty {
                    ContentUnavailableView {
                        Label("Hàng chờ trống", systemImage: "list.bullet")
                    } description: {
                        Text("Chọn một bài hát để bắt đầu phát nhạc.")
                    }
                } else {
                    List {
                        Section {
                            Toggle(isOn: $player.isAutoplayEnabled) {
                                Label {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text("Tự động phát nhạc liên quan")
                                            .font(.subheadline.weight(.semibold))
                                        Text("Tự nối thêm bài cùng gu khi sắp hết hàng chờ")
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                    }
                                } icon: {
                                    Image(systemName: "infinity")
                                        .foregroundStyle(Color.accentColor)
                                }
                            }
                            .tint(Color.accentColor)
                        }

                        Section {
                            ForEach(Array(player.queue.enumerated()), id: \.element.uid) { index, track in
                                Button {
                                    player.selectTrack(at: index)
                                } label: {
                                    TrackRowView(
                                        track: track,
                                        isCurrentTrack: index == player.currentIndex,
                                        isPlaying: player.isPlaying
                                    )
                                }
                                .buttonStyle(.plain)
                            }
                            .onMove { source, destination in
                                player.moveQueueItems(from: source, to: destination)
                            }
                            .onDelete { offsets in
                                player.removeQueueItems(at: offsets)
                            }
                        } header: {
                            HStack {
                                Text(player.isRadioMode ? "Đang phát & Gợi ý tiếp theo" : "Danh sách chờ phát")
                                Spacer()
                                if player.isFetchingRadio {
                                    HStack(spacing: 6) {
                                        ProgressView()
                                            .controlSize(.mini)
                                        Text("Đang gợi ý...")
                                            .font(.caption2)
                                            .foregroundStyle(.secondary)
                                    }
                                }
                            }
                        }
                    }
                    .listStyle(.insetGrouped)
                    .scrollContentBackground(.hidden)
                    .background(AppTheme.background)
                    .environment(\.editMode, .constant(.active))
                }
            }
            .navigationTitle("Hàng chờ (\(player.queue.count))")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    if !player.queue.isEmpty {
                        Button("Xóa hết", role: .destructive) {
                            player.stopAndClear()
                        }
                    }
                }

                ToolbarItem(placement: .confirmationAction) {
                    Button("Xong") {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}
