import SwiftUI

struct FullPlayerView: View {
    @Bindable var player: AudioPlayerManager
    @Environment(\.dismiss) private var dismiss

    @State private var downloads = DownloadManager.shared
    @State private var isDraggingSlider = false
    @State private var dragTime: TimeInterval = 0
    @State private var showingQueue = false
    @State private var showingAddToPlaylist = false
    @State private var selectedCenterPage = 0
    @State private var ambientPhase = false

    private let playbackSpeeds: [Float] = [0.75, 1.0, 1.25, 1.5, 2.0]

    private var effectiveDuration: TimeInterval {
        if player.duration > 0 {
            return player.duration
        }
        return player.currentTrack?.duration ?? 0
    }

    private var sliderMax: TimeInterval {
        max(effectiveDuration, 1.0)
    }

    private var displayedTime: TimeInterval {
        min(max(isDraggingSlider ? dragTime : player.currentTime, 0), sliderMax)
    }

    var body: some View {
        GeometryReader { geo in
            let artworkSize = max(160, min(geo.size.width - 56, geo.size.height * 0.34))

            VStack(spacing: 14) {
                // Header
                headerBar
                    .padding(.top, 10)

                // Swipeable Center Area: Page 0 = Artwork, Swipe Left (Page 1) = Word-by-Word Lyrics
                VStack(spacing: 8) {
                    TabView(selection: $selectedCenterPage) {
                        VStack {
                            Spacer(minLength: 4)
                            artworkView(size: artworkSize)
                            Spacer(minLength: 4)
                        }
                        .tag(0)

                        Group {
                            if let track = player.currentTrack {
                                LyricsView(
                                    track: track,
                                    currentTime: player.currentTime,
                                    isPlaying: player.isPlaying,
                                    playbackRate: player.playbackRate,
                                    onSeek: { target in
                                        player.seek(to: target)
                                    }
                                )
                            } else {
                                Text("Chưa chọn bài hát")
                                    .foregroundStyle(AppTheme.textSecondary)
                            }
                        }
                        .tag(1)
                    }
                    .tabViewStyle(.page(indexDisplayMode: .never))
                    .frame(maxWidth: .infinity, maxHeight: .infinity)

                    // Subtle 2-dot page indicator (Artwork • Lyrics)
                    HStack(spacing: 6) {
                        Capsule()
                            .fill(selectedCenterPage == 0 ? AppTheme.accent : Color.white.opacity(0.25))
                            .frame(width: selectedCenterPage == 0 ? 16 : 6, height: 6)
                        Capsule()
                            .fill(selectedCenterPage == 1 ? AppTheme.accent : Color.white.opacity(0.25))
                            .frame(width: selectedCenterPage == 1 ? 16 : 6, height: 6)
                    }
                    .animation(.easeInOut(duration: 0.2), value: selectedCenterPage)
                    .onTapGesture {
                        withAnimation(.easeInOut(duration: 0.25)) {
                            selectedCenterPage = selectedCenterPage == 0 ? 1 : 0
                        }
                    }
                }

                // Track info
                VStack(spacing: 4) {
                    Text(player.currentTrack?.title ?? "Chưa chọn bài hát")
                        .font(.title3.weight(.bold))
                        .foregroundStyle(AppTheme.textPrimary)
                        .multilineTextAlignment(.center)
                        .lineLimit(selectedCenterPage == 1 ? 1 : 2)

                    Text(player.currentTrack?.channelName ?? "")
                        .font(.subheadline)
                        .foregroundStyle(AppTheme.textSecondary)
                        .lineLimit(1)
                }
                .padding(.horizontal, 4)

                // Spotify-style interactive Seek Bar with visible draggable thumb & timestamps
                seekBarSection

                // Transport controls: Prev / -15s / Play-Pause / +15s / Next
                HStack(spacing: 0) {
                    Button {
                        player.previousTrack()
                    } label: {
                        Image(systemName: "backward.end.fill")
                            .font(.title2)
                            .foregroundStyle(AppTheme.textPrimary)
                            .frame(maxWidth: .infinity, minHeight: 44)
                    }

                    Button {
                        player.seek(to: player.currentTime - 15)
                    } label: {
                        Image(systemName: "gobackward.15")
                            .font(.title2)
                            .foregroundStyle(AppTheme.textPrimary.opacity(0.9))
                            .frame(maxWidth: .infinity, minHeight: 44)
                    }
                    .disabled(effectiveDuration <= 0)

                    Button {
                        player.togglePlayPause()
                    } label: {
                        ZStack {
                            Circle()
                                .fill(AppTheme.accent)
                                .frame(width: 64, height: 64)

                            if player.isLoading {
                                ProgressView()
                                    .tint(AppTheme.onAccentText)
                            } else {
                                Image(systemName: player.isPlaying ? "pause.fill" : "play.fill")
                                    .font(.system(size: 26, weight: .bold))
                                    .foregroundStyle(AppTheme.onAccentText)
                                    .offset(x: player.isPlaying ? 0 : 2)
                            }
                        }
                        .frame(maxWidth: .infinity)
                    }

                    Button {
                        player.seek(to: player.currentTime + 15)
                    } label: {
                        Image(systemName: "goforward.15")
                            .font(.title2)
                            .foregroundStyle(AppTheme.textPrimary.opacity(0.9))
                            .frame(maxWidth: .infinity, minHeight: 44)
                    }
                    .disabled(effectiveDuration <= 0)

                    Button {
                        player.nextTrack(userInitiated: true)
                    } label: {
                        Image(systemName: "forward.end.fill")
                            .font(.title2)
                            .foregroundStyle(AppTheme.textPrimary)
                            .frame(maxWidth: .infinity, minHeight: 44)
                    }
                }

                // Secondary row: Shuffle & Repeat (single-line high-contrast pills)
                HStack {
                    Button {
                        player.toggleShuffle()
                    } label: {
                        Label("Trộn bài", systemImage: "shuffle")
                            .font(.caption.weight(.semibold))
                            .singleLineFit()
                            .foregroundStyle(player.isShuffle ? AppTheme.onAccentText : AppTheme.textPrimary.opacity(0.85))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(
                                player.isShuffle ? AppTheme.accent : AppTheme.surfaceElevated.opacity(0.75),
                                in: Capsule()
                            )
                    }

                    Spacer()

                    Button {
                        player.cycleRepeatMode()
                    } label: {
                        Label(player.repeatMode.label, systemImage: player.repeatMode.symbolName)
                            .font(.caption.weight(.semibold))
                            .singleLineFit()
                            .foregroundStyle(player.repeatMode != .off ? AppTheme.onAccentText : AppTheme.textPrimary.opacity(0.85))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(
                                player.repeatMode != .off ? AppTheme.accent : AppTheme.surfaceElevated.opacity(0.75),
                                in: Capsule()
                            )
                    }
                }

                // Bottom utility bar: Speed, AirPlay/CarPlay, Sleep Timer, Queue
                HStack {
                    playbackSpeedMenu
                        .frame(maxWidth: .infinity)

                    AirPlayRoutePickerView()
                        .frame(width: 34, height: 34)
                        .frame(maxWidth: .infinity)

                    sleepTimerMenu
                        .frame(maxWidth: .infinity)

                    Button {
                        showingQueue = true
                    } label: {
                        VStack(spacing: 3) {
                            Image(systemName: "list.bullet")
                                .font(.body)
                            Text("Hàng chờ")
                                .font(.caption2)
                                .singleLineFit()
                        }
                        .foregroundStyle(AppTheme.textPrimary.opacity(0.85))
                        .frame(maxWidth: .infinity)
                    }
                }
                .padding(.bottom, 8)
            }
            .padding(.horizontal, 20)
            .frame(width: geo.size.width, height: geo.size.height)
        }
        // Background placed in `.background` + `.clipped()` so scaled artwork NEVER expands view width!
        .background {
            ambientBackground
        }
        .onAppear {
            dragTime = min(max(player.currentTime, 0), sliderMax)
            withAnimation(.easeInOut(duration: 12).repeatForever(autoreverses: true)) {
                ambientPhase = true
            }
        }
        .sheet(isPresented: $showingQueue) {
            QueueView(player: player)
        }
        .sheet(isPresented: $showingAddToPlaylist) {
            if let track = player.currentTrack {
                AddToPlaylistSheet(track: track)
            }
        }
    }

    // MARK: - Header

    private var headerBar: some View {
        HStack {
            Button {
                dismiss()
            } label: {
                Image(systemName: "chevron.down")
                    .font(.title3.weight(.semibold))
                    .foregroundStyle(AppTheme.textPrimary.opacity(0.9))
                    .frame(width: 38, height: 38)
            }

            Spacer()

            VStack(spacing: 2) {
                Text(selectedCenterPage == 1 ? "LỜI BÀI HÁT" : "ĐANG PHÁT")
                    .font(.caption2.weight(.bold))
                    .tracking(1.2)
                    .foregroundStyle(AppTheme.textPrimary.opacity(0.75))

                if let notice = player.sponsorBlockNotice {
                    Text(notice)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(AppTheme.accent)
                        .singleLineFit()
                        .transition(.opacity)
                } else if let remaining = player.sleepTimerRemaining {
                    Text("Tắt sau \(TimeFormatter.format(remaining))")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(AppTheme.accent)
                } else if player.stopAfterCurrentTrack {
                    Text("Dừng khi hết bài")
                        .font(.caption2)
                        .foregroundStyle(AppTheme.accent)
                }
            }

            Spacer()

            HStack(spacing: 4) {
                if let track = player.currentTrack {
                    downloadHeaderButton(for: track)
                }

                Button {
                    showingAddToPlaylist = true
                } label: {
                    Image(systemName: "plus.circle")
                        .font(.title3)
                        .foregroundStyle(AppTheme.textPrimary.opacity(0.9))
                        .frame(width: 34, height: 34)
                }
                .disabled(player.currentTrack == nil)
            }
        }
    }

    // MARK: - Spotify-style Seek Bar (Live Progress + Draggable Thumb + Timestamps)

    private var seekBarSection: some View {
        let progress = effectiveDuration > 0
            ? min(max(displayedTime / effectiveDuration, 0), 1)
            : 0

        return VStack(spacing: 8) {
            GeometryReader { barGeo in
                let width = max(barGeo.size.width, 1)
                let thumbDiameter: CGFloat = isDraggingSlider ? 18 : 14
                let fillWidth = width * progress
                let thumbX = min(max(fillWidth, thumbDiameter / 2), width - thumbDiameter / 2)

                ZStack(alignment: .leading) {
                    // Track background
                    Capsule()
                        .fill(Color.white.opacity(0.22))
                        .frame(height: isDraggingSlider ? 6 : 4)

                    // Active elapsed progress
                    Capsule()
                        .fill(AppTheme.accent)
                        .frame(width: max(fillWidth, 0), height: isDraggingSlider ? 6 : 4)

                    // Draggable thumb knob
                    Circle()
                        .fill(Color.white)
                        .frame(width: thumbDiameter, height: thumbDiameter)
                        .shadow(color: .black.opacity(0.45), radius: 4, y: 1)
                        .position(x: thumbX, y: barGeo.size.height / 2)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .contentShape(Rectangle())
                .gesture(
                    DragGesture(minimumDistance: 0)
                        .onChanged { value in
                            guard effectiveDuration > 0 else { return }
                            isDraggingSlider = true
                            let ratio = min(max(value.location.x / width, 0), 1)
                            dragTime = ratio * effectiveDuration
                        }
                        .onEnded { value in
                            guard effectiveDuration > 0 else { return }
                            let ratio = min(max(value.location.x / width, 0), 1)
                            let target = ratio * effectiveDuration
                            dragTime = target
                            AudioPlayerManager.shared.seek(to: target)
                            isDraggingSlider = false
                        }
                )
            }
            .frame(height: 28)
            .opacity(effectiveDuration > 0 ? 1.0 : 0.5)
            .onChange(of: player.currentTime) { _, newTime in
                if !isDraggingSlider {
                    dragTime = min(max(newTime, 0), sliderMax)
                }
            }
            .onChange(of: player.duration) { _, newDuration in
                let maxVal = max(newDuration, 1.0)
                if !isDraggingSlider {
                    dragTime = min(max(player.currentTime, 0), maxVal)
                } else {
                    dragTime = min(max(dragTime, 0), maxVal)
                }
            }

            HStack {
                Text(TimeFormatter.format(displayedTime))
                    .font(.caption.weight(.medium).monospacedDigit())
                    .foregroundStyle(AppTheme.textPrimary.opacity(0.85))
                Spacer()
                Text(effectiveDuration > 0 ? TimeFormatter.format(effectiveDuration) : "--:--")
                    .font(.caption.weight(.medium).monospacedDigit())
                    .foregroundStyle(AppTheme.textSecondary)
            }
        }
    }

    // MARK: - Ambient Background

    private var ambientBackground: some View {
        GeometryReader { bgGeo in
            ZStack {
                AppTheme.background

                AsyncImage(url: player.currentTrack?.highResThumbnailURL) { phase in
                    if let image = phase.image {
                        image
                            .resizable()
                            .scaledToFill()
                            .frame(width: bgGeo.size.width, height: bgGeo.size.height)
                            .scaleEffect(ambientPhase ? 1.35 : 1.2)
                            .offset(x: ambientPhase ? 16 : -16, y: ambientPhase ? -12 : 12)
                            .blur(radius: 65)
                            .opacity(0.5)
                    }
                }

                LinearGradient(
                    colors: [.black.opacity(0.35), AppTheme.background.opacity(0.92)],
                    startPoint: .top,
                    endPoint: .bottom
                )
            }
            .frame(width: bgGeo.size.width, height: bgGeo.size.height)
            .clipped()
        }
        .ignoresSafeArea()
    }

    private func artworkView(size: CGFloat) -> some View {
        AsyncImage(url: player.currentTrack?.highResThumbnailURL) { phase in
            if let image = phase.image {
                image
                    .resizable()
                    .scaledToFill()
            } else {
                ZStack {
                    AppTheme.surfaceElevated
                    Image("BrandLogo")
                        .resizable()
                        .scaledToFit()
                        .padding(32)
                }
            }
        }
        .frame(width: size, height: size)
        .aspectRatio(1, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
        .shadow(color: .black.opacity(0.55), radius: 22, y: 10)
        .scaleEffect(player.isPlaying ? 1.0 : 0.94)
        .animation(.spring(response: 0.45, dampingFraction: 0.8), value: player.isPlaying)
    }

    @ViewBuilder
    private func downloadHeaderButton(for track: Track) -> some View {
        if downloads.isDownloading(track.videoID) {
            ProgressView()
                .tint(AppTheme.accent)
                .frame(width: 34, height: 34)
        } else if downloads.isDownloaded(track.videoID) {
            Image(systemName: "arrow.down.circle.fill")
                .font(.title3)
                .foregroundStyle(AppTheme.accent)
                .frame(width: 34, height: 34)
        } else {
            Button {
                downloads.download(track: track)
            } label: {
                Image(systemName: "arrow.down.circle")
                    .font(.title3)
                    .foregroundStyle(AppTheme.textPrimary.opacity(0.9))
                    .frame(width: 34, height: 34)
            }
        }
    }

    private var playbackSpeedMenu: some View {
        Menu {
            ForEach(playbackSpeeds, id: \.self) { speed in
                Button {
                    player.setPlaybackRate(speed)
                } label: {
                    if abs(player.playbackRate - speed) < 0.01 {
                        Label(formatSpeed(speed), systemImage: "checkmark")
                    } else {
                        Text(formatSpeed(speed))
                    }
                }
            }
        } label: {
            VStack(spacing: 3) {
                Text(formatSpeed(player.playbackRate))
                    .font(.subheadline.weight(.bold).monospacedDigit())
                    .singleLineFit()
                Text("Tốc độ")
                    .font(.caption2)
                    .singleLineFit()
            }
            .foregroundStyle(abs(player.playbackRate - 1.0) > 0.01 ? AppTheme.accent : AppTheme.textPrimary.opacity(0.85))
        }
    }

    private func formatSpeed(_ rate: Float) -> String {
        if rate == floor(rate) {
            return String(format: "%.0fx", rate)
        }
        return String(format: "%.2gx", rate)
    }

    private var sleepTimerMenu: some View {
        Menu {
            Button("15 phút") { player.setSleepTimer(minutes: 15) }
            Button("30 phút") { player.setSleepTimer(minutes: 30) }
            Button("45 phút") { player.setSleepTimer(minutes: 45) }
            Button("60 phút") { player.setSleepTimer(minutes: 60) }
            Button("Hết bài này") { player.setSleepTimerEndOfTrack() }

            if player.hasActiveSleepTimer {
                Divider()
                Button("Tắt hẹn giờ", role: .destructive) {
                    player.cancelSleepTimer()
                }
            }
        } label: {
            VStack(spacing: 3) {
                Image(systemName: player.hasActiveSleepTimer ? "moon.zzz.fill" : "moon.zzz")
                    .font(.body)
                Text("Hẹn giờ")
                    .font(.caption2)
                    .singleLineFit()
            }
            .foregroundStyle(player.hasActiveSleepTimer ? AppTheme.accent : AppTheme.textPrimary.opacity(0.85))
        }
    }
}
