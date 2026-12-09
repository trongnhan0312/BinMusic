import SwiftUI

struct LyricsView: View {
    let track: Track
    let currentTime: TimeInterval
    let isPlaying: Bool
    let playbackRate: Float
    let onSeek: (TimeInterval) -> Void

    @State private var lyrics: TrackLyrics?
    @State private var isLoading = true
    @State private var lastSyncTime: TimeInterval = 0
    @State private var lastSyncDate: Date = Date()

    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.06)) { timeline in
            let smoothTime = interpolatedTime(at: timeline.date)
            lyricsContent(at: smoothTime)
        }
        .onAppear {
            lastSyncTime = currentTime
            lastSyncDate = Date()
        }
        .onChange(of: currentTime) { _, newValue in
            lastSyncTime = newValue
            lastSyncDate = Date()
        }
        .onChange(of: isPlaying) { _, _ in
            lastSyncTime = currentTime
            lastSyncDate = Date()
        }
        .task(id: track.videoID) {
            isLoading = true
            lyrics = await LyricsService.shared.fetchLyrics(for: track)
            isLoading = false
        }
    }

    private func interpolatedTime(at now: Date) -> TimeInterval {
        guard isPlaying else { return currentTime }
        let delta = max(0, min(now.timeIntervalSince(lastSyncDate), 0.35))
        return lastSyncTime + delta * Double(playbackRate)
    }

    private func activeLineIndex(for time: TimeInterval) -> Int? {
        guard let lyrics, lyrics.isSynced else { return nil }
        var matched: Int?
        for (index, line) in lyrics.lines.enumerated() {
            if let lineTime = line.time, lineTime <= time + 0.12 {
                matched = index
            } else {
                break
            }
        }
        return matched
    }

    @ViewBuilder
    private func lyricsContent(at smoothTime: TimeInterval) -> some View {
        if isLoading {
            VStack(spacing: 12) {
                ProgressView()
                    .tint(AppTheme.accent)
                Text("Đang tìm lời bài hát...")
                    .font(.subheadline)
                    .foregroundStyle(AppTheme.textSecondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let lyrics, !lyrics.lines.isEmpty {
            let currentIdx = activeLineIndex(for: smoothTime)

            ScrollViewReader { proxy in
                ScrollView(showsIndicators: false) {
                    LazyVStack(alignment: .leading, spacing: 20) {
                        ForEach(Array(lyrics.lines.enumerated()), id: \.element.id) { index, line in
                            let isActive = lyrics.isSynced && index == currentIdx
                            let isPast = lyrics.isSynced && (currentIdx.map { index < $0 } ?? false)

                            lyricLineView(line: line, isActive: isActive, isPast: isPast, isSynced: lyrics.isSynced, time: smoothTime)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                                .onTapGesture {
                                    if let targetTime = line.time {
                                        onSeek(targetTime)
                                    }
                                }
                                .id(line.id)
                        }

                        Text("Nguồn: \(lyrics.source)\(lyrics.isSynced ? " • Chạm vào dòng lời để tua" : "")")
                            .font(.caption2)
                            .foregroundStyle(AppTheme.textSecondary.opacity(0.6))
                            .padding(.top, 16)
                    }
                    .padding(.vertical, 36)
                    .padding(.horizontal, 6)
                }
                .mask(
                    LinearGradient(
                        stops: [
                            .init(color: .clear, location: 0.0),
                            .init(color: .black, location: 0.08),
                            .init(color: .black, location: 0.90),
                            .init(color: .clear, location: 1.0)
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )
                .onChange(of: currentIdx) { _, newIndex in
                    guard let newIndex, lyrics.lines.indices.contains(newIndex) else { return }
                    withAnimation(.easeInOut(duration: 0.35)) {
                        proxy.scrollTo(lyrics.lines[newIndex].id, anchor: .center)
                    }
                }
            }
        } else {
            VStack(spacing: 10) {
                Image(systemName: "text.quote")
                    .font(.system(size: 36))
                    .foregroundStyle(AppTheme.textSecondary.opacity(0.6))
                Text("Chưa có lời cho bài hát này")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(AppTheme.textSecondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    /// Renders word-by-word karaoke highlighting on the active line (Apple Music / Better Lyrics style).
    @ViewBuilder
    private func lyricLineView(
        line: LyricLine,
        isActive: Bool,
        isPast: Bool,
        isSynced: Bool,
        time: TimeInterval
    ) -> some View {
        if isActive && !line.words.isEmpty {
            buildWordByWordText(words: line.words, time: time)
                .font(.title2.weight(.bold))
                .lineSpacing(4)
                .scaleEffect(1.02, anchor: .leading)
                .shadow(color: AppTheme.accent.opacity(0.25), radius: 8, y: 0)
        } else {
            Text(line.text)
                .font(isActive ? .title2.weight(.bold) : .title3.weight(.semibold))
                .lineSpacing(3)
                .foregroundStyle(
                    isActive
                        ? Color.white
                        : (isSynced
                            ? Color.white.opacity(isPast ? 0.42 : 0.28)
                            : Color.white.opacity(0.85))
                )
        }
    }

    private func buildWordByWordText(words: [LyricWord], time: TimeInterval) -> Text {
        words.enumerated().reduce(Text("")) { partial, element in
            let (idx, word) = element
            let separator = idx == 0 ? "" : " "
            let color: Color
            if time >= word.endTime {
                color = Color.white
            } else if time >= word.startTime - 0.04 {
                color = AppTheme.accent
            } else {
                color = Color.white.opacity(0.32)
            }
            return partial + Text(separator + word.text).foregroundColor(color)
        }
    }
}
