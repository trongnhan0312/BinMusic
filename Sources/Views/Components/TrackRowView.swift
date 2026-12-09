import SwiftUI

struct TrackRowView: View {
    let track: Track
    var isCurrentTrack: Bool = false
    var isPlaying: Bool = false

    private var subtitleText: String {
        if track.duration > 0 {
            return "\(track.channelName) • \(track.formattedDuration)"
        }
        return track.channelName
    }

    var body: some View {
        HStack(spacing: 12) {
            AsyncImage(url: track.highResThumbnailURL) { phase in
                switch phase {
                case .success(let image):
                    image
                        .resizable()
                        .scaledToFill()
                case .failure, .empty:
                    placeholderThumbnail
                @unknown default:
                    placeholderThumbnail
                }
            }
            .frame(width: 50, height: 50)
            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .stroke(isCurrentTrack ? AppTheme.accent.opacity(0.6) : AppTheme.hairline, lineWidth: isCurrentTrack ? 1.5 : 0.5)
            )

            VStack(alignment: .leading, spacing: 3) {
                Text(track.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(isCurrentTrack ? AppTheme.accent : AppTheme.textPrimary)
                    .lineLimit(1)

                HStack(spacing: 5) {
                    if isCurrentTrack {
                        Image(systemName: isPlaying ? "waveform" : "pause.fill")
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(AppTheme.accent)
                    }
                    Text(subtitleText)
                        .font(.caption)
                        .foregroundStyle(AppTheme.textSecondary)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 4)
        }
        .padding(.vertical, 3)
        .contentShape(Rectangle())
    }

    private var placeholderThumbnail: some View {
        ZStack {
            AppTheme.surfaceElevated
            Image(systemName: "music.note")
                .font(.subheadline)
                .foregroundStyle(AppTheme.textSecondary)
        }
    }
}
