import SwiftUI

struct MiniPlayerBar: View {
    @Bindable var player: AudioPlayerManager
    let onTap: () -> Void

    var body: some View {
        if let track = player.currentTrack {
            VStack(spacing: 0) {
                HStack(spacing: 12) {
                    AsyncImage(url: track.highResThumbnailURL) { phase in
                        if let image = phase.image {
                            image
                                .resizable()
                                .scaledToFill()
                        } else {
                            ZStack {
                                AppTheme.surfaceElevated
                                Image(systemName: "music.note")
                                    .foregroundStyle(AppTheme.textSecondary)
                            }
                        }
                    }
                    .frame(width: 44, height: 44)
                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))

                    VStack(alignment: .leading, spacing: 2) {
                        Text(track.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(AppTheme.textPrimary)
                            .lineLimit(1)

                        Text(track.channelName)
                            .font(.caption)
                            .foregroundStyle(AppTheme.textSecondary)
                            .lineLimit(1)
                    }

                    Spacer(minLength: 4)

                    HStack(spacing: 8) {
                        Button {
                            player.togglePlayPause()
                        } label: {
                            if player.isLoading {
                                ProgressView()
                                    .tint(AppTheme.accent)
                                    .frame(width: 36, height: 36)
                            } else {
                                Image(systemName: player.isPlaying ? "pause.fill" : "play.fill")
                                    .font(.title3)
                                    .foregroundStyle(AppTheme.textPrimary)
                                    .frame(width: 36, height: 36)
                            }
                        }
                        .buttonStyle(.plain)

                        Button {
                            player.nextTrack(userInitiated: true)
                        } label: {
                            Image(systemName: "forward.end.fill")
                                .font(.body.weight(.semibold))
                                .foregroundStyle(AppTheme.textPrimary.opacity(0.9))
                                .frame(width: 36, height: 36)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)

                // Crisp bottom progress line (Spotify style)
                GeometryReader { proxy in
                    let progress = player.duration > 0
                        ? min(max(player.currentTime / player.duration, 0), 1)
                        : 0
                    ZStack(alignment: .leading) {
                        Rectangle()
                            .fill(Color.white.opacity(0.1))
                        Rectangle()
                            .fill(AppTheme.accent)
                            .frame(width: proxy.size.width * progress)
                    }
                }
                .frame(height: 2.5)
            }
            .background(AppTheme.surface)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .stroke(AppTheme.hairline, lineWidth: 0.75)
            )
            .shadow(color: .black.opacity(0.45), radius: 14, y: 6)
            .contentShape(Rectangle())
            .onTapGesture(perform: onTap)
            .padding(.horizontal, 10)
            .padding(.bottom, 6)
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
    }
}
