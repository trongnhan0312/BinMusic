import AVFoundation
import Foundation
import MediaPlayer
import Observation
import UIKit

enum RepeatMode: String, CaseIterable {
    case off
    case all
    case one

    var next: RepeatMode {
        switch self {
        case .off: return .all
        case .all: return .one
        case .one: return .off
        }
    }

    var symbolName: String {
        switch self {
        case .off, .all: return "repeat"
        case .one: return "repeat.1"
        }
    }

    var label: String {
        switch self {
        case .off: return "Tắt lặp lại"
        case .all: return "Lặp toàn bộ"
        case .one: return "Lặp 1 bài"
        }
    }
}

@MainActor
@Observable
final class AudioPlayerManager {
    static let shared = AudioPlayerManager()
    static let autoplayEnabledKey = "autoplayEnabled"

    // MARK: - Observable Playback State

    var queue: [Track] = []
    var currentIndex: Int?
    var isPlaying: Bool = false
    var isLoading: Bool = false
    var currentTime: TimeInterval = 0
    var duration: TimeInterval = 0
    var isShuffle: Bool = false
    var repeatMode: RepeatMode = .off
    var playbackRate: Float = 1.0
    var isAutoplayEnabled: Bool {
        didSet {
            UserDefaults.standard.set(isAutoplayEnabled, forKey: Self.autoplayEnabledKey)
        }
    }
    var isSponsorBlockEnabled: Bool {
        didSet {
            UserDefaults.standard.set(isSponsorBlockEnabled, forKey: SponsorBlockService.enabledKey)
        }
    }
    var sponsorBlockNotice: String?
    var sleepTimerRemaining: TimeInterval?
    var stopAfterCurrentTrack: Bool = false
    var isFetchingRadio: Bool = false
    var isRadioMode: Bool = false
    var errorMessage: String?

    var currentTrack: Track? {
        guard let index = currentIndex, queue.indices.contains(index) else { return nil }
        return queue[index]
    }

    var hasActiveSleepTimer: Bool {
        sleepTimerRemaining != nil || stopAfterCurrentTrack
    }

    // MARK: - Private Audio Engine Properties

    private let player: AVPlayer = {
        let avPlayer = AVPlayer()
        avPlayer.automaticallyWaitsToMinimizeStalling = false
        avPlayer.actionAtItemEnd = .none
        return avPlayer
    }()

    private var timeObserverToken: Any?
    private var itemEndObserver: NSObjectProtocol?
    private var itemFailedObserver: NSObjectProtocol?
    private var itemStatusObservation: NSKeyValueObservation?
    private var timeControlStatusObservation: NSKeyValueObservation?
    private var interruptionObserver: NSObjectProtocol?
    private var routeChangeObserver: NSObjectProtocol?

    private var loadTask: Task<Void, Never>?
    private var prewarmTask: Task<Void, Never>?
    private var durationLoadTask: Task<Void, Never>?
    private var sponsorBlockTask: Task<Void, Never>?
    private var artworkTask: Task<Void, Never>?
    private var sleepTimerTask: Task<Void, Never>?
    private var radioFetchTask: Task<Void, Never>?

    /// Pre-warmed AVPlayerItem for the upcoming track (zero-latency Next & auto-advance).
    private var preloadedNextItem: (videoID: String, item: AVPlayerItem)?
    /// Deterministic pre-picked upcoming shuffle indices so we can pre-warm even in Shuffle mode.
    private var upcomingShuffleIndices: [Int] = []

    private var activeSponsorSegments: [SponsorBlockSegment] = []
    private var skippedSegmentStarts: Set<Double> = []

    private var currentArtwork: MPMediaItemArtwork?
    private var currentArtworkVideoID: String?

    private var shouldPlayWhenReady = false
    private var didHandleFinishForCurrentItem = false
    /// Authoritative duration parsed from YouTube stream URL `dur=` param or track metadata,
    /// protecting against the iOS AVPlayer 2x duration bug on YouTube DASH/M4A streams.
    private var authoritativeDuration: TimeInterval?
    private var wasPlayingBeforeInterruption = false
    private var hasRetriedCurrentTrack = false
    private var isPlayingLocalFile = false
    private var playedHistory: [Int] = []

    // MARK: - Initialization

    private init() {
        let defaults = UserDefaults.standard
        if defaults.object(forKey: Self.autoplayEnabledKey) == nil {
            defaults.set(true, forKey: Self.autoplayEnabledKey)
        }
        if defaults.object(forKey: SponsorBlockService.enabledKey) == nil {
            defaults.set(true, forKey: SponsorBlockService.enabledKey)
        }
        self.isAutoplayEnabled = defaults.bool(forKey: Self.autoplayEnabledKey)
        self.isSponsorBlockEnabled = defaults.bool(forKey: SponsorBlockService.enabledKey)

        configureAudioSession()
        setupRemoteCommandCenter()
        setupPlayerObservers()
        setupAudioSessionNotifications()
    }

    // MARK: - Audio Session

    private func configureAudioSession() {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default, options: [])
            try session.setActive(true)
        } catch {
            errorMessage = "Không thể khởi tạo phiên âm thanh nền: \(error.localizedDescription)"
        }
    }

    private func activateAudioSession() {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default, options: [])
            try session.setActive(true)
        } catch {
            // Non-fatal; playback may still proceed if session is already active
        }
    }

    // MARK: - Queue & Playback Controls

    /// Mode 1: Plays a single selected track immediately (from Search or Home) and populates
    /// related songs via `YouTubeRadioService` in the background, pre-warming `currentIndex + 1`.
    func playSingleTrackWithRadio(_ track: Track) {
        radioFetchTask?.cancel()
        radioFetchTask = nil

        let detached = track.detachedCopy()
        queue = [detached]
        playedHistory.removeAll()
        upcomingShuffleIndices.removeAll()
        invalidatePreloadedItem()
        isRadioMode = true
        playTrack(at: 0)

        let seedTrack = detached
        isFetchingRadio = true
        radioFetchTask = Task { [weak self] in
            defer {
                Task { @MainActor [weak self] in
                    self?.isFetchingRadio = false
                }
            }
            guard let self else { return }
            do {
                let related = try await YouTubeRadioService.shared.fetchRelatedTracks(
                    for: seedTrack,
                    excluding: self.queue,
                    limit: 22
                )
                guard !Task.isCancelled else { return }
                let existingIDs = Set(self.queue.map(\.videoID))
                let fresh = related
                    .filter { !existingIDs.contains($0.videoID) }
                    .map { $0.detachedCopy() }
                guard !fresh.isEmpty else { return }

                let insertIndex = min((self.currentIndex ?? 0) + 1, self.queue.count)
                self.queue.insert(contentsOf: fresh, at: insertIndex)
                self.schedulePrewarmNextTracks(delayNanoseconds: 300_000_000)
            } catch {
                // Keep playing the seed track cleanly if Radio fetch fails
            }
        }
    }

    func play(track: Track) {
        playSingleTrackWithRadio(track)
    }

    /// Mode 2: Plays a full Playlist / Album / Mix queue in order (used by Library & RemotePlaylistDetailView).
    func playPlaylist(_ tracks: [Track], startIndex: Int = 0, shuffled: Bool = false) {
        guard !tracks.isEmpty else { return }
        radioFetchTask?.cancel()
        radioFetchTask = nil
        isFetchingRadio = false
        isRadioMode = false

        var detachedTracks = tracks.map { $0.detachedCopy() }
        var resolvedStart = max(0, min(startIndex, detachedTracks.count - 1))

        if shuffled {
            detachedTracks.shuffle()
            resolvedStart = 0
            isShuffle = true
        }

        queue = detachedTracks
        playedHistory.removeAll()
        upcomingShuffleIndices.removeAll()
        invalidatePreloadedItem()
        playTrack(at: resolvedStart)
    }

    func play(tracks: [Track], startingAt index: Int = 0, shuffled: Bool = false) {
        playPlaylist(tracks, startIndex: index, shuffled: shuffled)
    }

    /// Explicitly starts a Song Radio queue from any track.
    func startRadio(from track: Track) {
        playSingleTrackWithRadio(track)
    }

    func selectTrack(at index: Int) {
        guard queue.indices.contains(index) else { return }
        if let current = currentIndex, current != index {
            playedHistory.append(current)
        }
        upcomingShuffleIndices.removeAll { $0 == index }
        playTrack(at: index)
    }

    func playNext(track: Track) {
        let detached = track.detachedCopy()
        if queue.isEmpty {
            queue = [detached]
            playTrack(at: 0)
            return
        }
        let insertIndex = min((currentIndex ?? -1) + 1, queue.count)
        queue.insert(detached, at: insertIndex)
        upcomingShuffleIndices.removeAll()
        invalidatePreloadedItem()
        schedulePrewarmNextTracks()
    }

    func appendToQueue(track: Track) {
        let detached = track.detachedCopy()
        let wasEmpty = queue.isEmpty
        queue.append(detached)
        if wasEmpty {
            playTrack(at: 0)
        } else {
            schedulePrewarmNextTracks()
        }
    }

    func moveQueueItems(from source: IndexSet, to destination: Int) {
        let playingUID = currentTrack?.uid
        queue.move(fromOffsets: source, toOffset: destination)
        if let playingUID {
            currentIndex = queue.firstIndex(where: { $0.uid == playingUID })
        }
        upcomingShuffleIndices.removeAll()
        invalidatePreloadedItem()
        schedulePrewarmNextTracks()
    }

    func removeQueueItems(at offsets: IndexSet) {
        let playingUID = currentTrack?.uid
        let removingCurrent = currentIndex.map { offsets.contains($0) } ?? false

        queue.remove(atOffsets: offsets)
        upcomingShuffleIndices.removeAll()
        invalidatePreloadedItem()

        if queue.isEmpty {
            stopAndClear()
            return
        }

        if removingCurrent {
            let nextIndex = min(currentIndex ?? 0, queue.count - 1)
            playTrack(at: nextIndex)
        } else if let playingUID {
            currentIndex = queue.firstIndex(where: { $0.uid == playingUID })
            schedulePrewarmNextTracks()
        }
    }

    func togglePlayPause() {
        if isPlaying {
            pause()
        } else {
            resume()
        }
    }

    func resume() {
        guard currentTrack != nil else { return }
        shouldPlayWhenReady = true
        activateAudioSession()
        if player.currentItem == nil, let index = currentIndex {
            playTrack(at: index)
            return
        }
        player.playImmediately(atRate: playbackRate)
        isPlaying = true
        updateNowPlayingInfo()
    }

    func pause() {
        shouldPlayWhenReady = false
        player.pause()
        isPlaying = false
        updateNowPlayingInfo()
    }

    func setPlaybackRate(_ rate: Float) {
        playbackRate = rate
        if isPlaying {
            player.rate = rate
        }
        updateNowPlayingInfo()
    }

    func stopAndClear() {
        loadTask?.cancel()
        prewarmTask?.cancel()
        sponsorBlockTask?.cancel()
        radioFetchTask?.cancel()
        radioFetchTask = nil
        isFetchingRadio = false
        isRadioMode = false
        shouldPlayWhenReady = false
        player.pause()
        player.replaceCurrentItem(with: nil)
        cleanupItemObservers()
        invalidatePreloadedItem()
        upcomingShuffleIndices.removeAll()
        queue.removeAll()
        currentIndex = nil
        isPlaying = false
        isLoading = false
        currentTime = 0
        duration = 0
        activeSponsorSegments = []
        skippedSegmentStarts.removeAll()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }

    /// Instant seek: clamps to valid duration range, cancels pending seeks, and syncs Now Playing.
    func seek(to seconds: TimeInterval) {
        let upperBound = duration > 0.5 ? max(duration - 0.5, 0) : max(duration, 0)
        let clamped = upperBound > 0 ? max(0, min(seconds, upperBound)) : max(0, seconds)
        currentTime = clamped

        guard let item = player.currentItem else {
            updateNowPlayingInfo()
            return
        }

        item.cancelPendingSeeks()
        let targetTime = CMTime(seconds: clamped, preferredTimescale: 600)
        let tolerance = CMTime(seconds: 0.25, preferredTimescale: 600)

        player.seek(to: targetTime, toleranceBefore: tolerance, toleranceAfter: tolerance) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.currentTime = clamped
                self.updateNowPlayingInfo()
            }
        }
    }

    func nextTrack(userInitiated: Bool = true) {
        guard !queue.isEmpty else { return }

        if !userInitiated && repeatMode == .one, currentIndex != nil {
            seek(to: 0)
            resume()
            return
        }

        if let current = currentIndex {
            playedHistory.append(current)
            if playedHistory.count > 100 {
                playedHistory.removeFirst()
            }
        }

        if let nextIndex = popNextTrackIndex(userInitiated: userInitiated) {
            playTrack(at: nextIndex)
        } else if isAutoplayEnabled, let seedTrack = currentTrack {
            fetchAndPlayAutoplay(from: seedTrack)
        } else {
            pause()
            seek(to: 0)
        }
    }

    func previousTrack() {
        guard !queue.isEmpty else { return }

        if currentTime > 3.0 {
            seek(to: 0)
            return
        }

        if let lastIndex = playedHistory.popLast(), queue.indices.contains(lastIndex) {
            playTrack(at: lastIndex)
            return
        }

        let prevIndex = (currentIndex ?? 0) - 1
        if queue.indices.contains(prevIndex) {
            playTrack(at: prevIndex)
        } else if repeatMode == .all {
            playTrack(at: queue.count - 1)
        } else {
            seek(to: 0)
        }
    }

    func toggleShuffle() {
        isShuffle.toggle()
        upcomingShuffleIndices.removeAll()
        invalidatePreloadedItem()
        schedulePrewarmNextTracks()
    }

    func cycleRepeatMode() {
        repeatMode = repeatMode.next
        schedulePrewarmNextTracks()
    }

    // MARK: - Sleep Timer

    func setSleepTimer(minutes: Int) {
        cancelSleepTimer()
        let seconds = TimeInterval(minutes * 60)
        sleepTimerRemaining = seconds

        sleepTimerTask = Task { [weak self] in
            while let self, !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                guard !Task.isCancelled else { break }
                if let remaining = self.sleepTimerRemaining {
                    if remaining <= 1 {
                        self.sleepTimerRemaining = nil
                        self.pause()
                        break
                    } else {
                        self.sleepTimerRemaining = remaining - 1
                    }
                } else {
                    break
                }
            }
        }
    }

    func setSleepTimerEndOfTrack() {
        cancelSleepTimer()
        stopAfterCurrentTrack = true
    }

    func cancelSleepTimer() {
        sleepTimerTask?.cancel()
        sleepTimerTask = nil
        sleepTimerRemaining = nil
        stopAfterCurrentTrack = false
    }

    // MARK: - Deterministic Upcoming Index & Pre-warming (Zero-Latency Next)

    private func peekUpcomingIndices(count: Int = 2) -> [Int] {
        guard !queue.isEmpty, let current = currentIndex else { return [] }

        if isShuffle && queue.count > 1 {
            refillShuffleLookahead(excluding: current, targetCount: count)
            return Array(upcomingShuffleIndices.prefix(count))
        }

        var indices: [Int] = []
        var cursor = current
        for _ in 0..<count {
            let next = cursor + 1
            if queue.indices.contains(next) {
                indices.append(next)
                cursor = next
            } else if repeatMode == .all {
                indices.append(0)
                cursor = 0
            } else {
                break
            }
        }
        return indices
    }

    private func popNextTrackIndex(userInitiated: Bool) -> Int? {
        guard !queue.isEmpty else { return nil }
        let current = currentIndex ?? -1

        if isShuffle && queue.count > 1 {
            refillShuffleLookahead(excluding: current, targetCount: 2)
            if !upcomingShuffleIndices.isEmpty {
                let chosen = upcomingShuffleIndices.removeFirst()
                if queue.indices.contains(chosen) {
                    return chosen
                }
            }
        }

        let nextIndex = current + 1
        if queue.indices.contains(nextIndex) {
            return nextIndex
        } else if repeatMode == .all {
            return 0
        } else if userInitiated && !queue.isEmpty && !isAutoplayEnabled {
            return 0
        }
        return nil
    }

    private func refillShuffleLookahead(excluding current: Int, targetCount: Int) {
        upcomingShuffleIndices = upcomingShuffleIndices.filter { queue.indices.contains($0) && $0 != current }
        while upcomingShuffleIndices.count < targetCount {
            let used = Set(upcomingShuffleIndices + [current])
            let candidates = queue.indices.filter { !used.contains($0) }
            if let pick = candidates.randomElement() {
                upcomingShuffleIndices.append(pick)
            } else if let fallback = queue.indices.filter({ $0 != current }).randomElement() {
                upcomingShuffleIndices.append(fallback)
            } else {
                break
            }
        }
    }

    private func invalidatePreloadedItem() {
        preloadedNextItem = nil
        prewarmTask?.cancel()
        prewarmTask = nil
    }

    /// After the current track stabilizes, prefetches the next 2 URLs and pre-warms
    /// an `AVPlayerItem` for the immediate next track so Next / auto-advance is < 0.3s.
    private func schedulePrewarmNextTracks(delayNanoseconds: UInt64 = 1_500_000_000) {
        prewarmTask?.cancel()
        let upcomingIndices = peekUpcomingIndices(count: 2)
        guard !upcomingIndices.isEmpty else { return }

        let upcomingVideoIDs = upcomingIndices.map { queue[$0].videoID }
        let immediateNextVideoID = upcomingVideoIDs[0]

        prewarmTask = Task(priority: .utility) { [weak self] in
            if delayNanoseconds > 0 {
                try? await Task.sleep(nanoseconds: delayNanoseconds)
            }
            guard !Task.isCancelled else { return }

            // Prefetch up to 2 upcoming tracks in RAM
            await AudioStreamResolver.shared.prefetch(videoIDs: upcomingVideoIDs)

            // Resolve immediate next track (local file or deduplicated URL) and pre-warm AVPlayerItem
            let localURL = await MainActor.run {
                DownloadManager.shared.localFileURL(for: immediateNextVideoID)
            }
            let targetURL: URL?
            if let localURL {
                targetURL = localURL
            } else {
                targetURL = try? await AudioStreamResolver.shared.resolveStreamURL(for: immediateNextVideoID)
            }

            guard !Task.isCancelled, let readyURL = targetURL else { return }

            await MainActor.run { [weak self] in
                guard let self else { return }
                let stillNext = self.peekUpcomingIndices(count: 1).first.map { self.queue[$0].videoID }
                guard stillNext == immediateNextVideoID else { return }
                if self.preloadedNextItem?.videoID != immediateNextVideoID {
                    let prewarmedItem = self.makeOptimizedPlayerItem(url: readyURL)
                    self.preloadedNextItem = (videoID: immediateNextVideoID, item: prewarmedItem)
                }
            }
        }
    }

    private func makeOptimizedPlayerItem(url: URL) -> AVPlayerItem {
        let asset = AVURLAsset(
            url: url,
            options: [AVURLAssetPreferPreciseDurationAndTimingKey: true]
        )
        let item = AVPlayerItem(asset: asset)
        item.preferredForwardBufferDuration = 5.0
        item.audioTimePitchAlgorithm = .timeDomain

        // If the YouTube googlevideo URL contains `dur=`, enforce exact end time to prevent
        // iOS AVPlayer's 2x duration estimation bug on fragmented DASH/M4A streams.
        if let urlDuration = extractDurationFromStreamURL(url), urlDuration > 1.0 {
            item.forwardPlaybackEndTime = CMTime(seconds: urlDuration, preferredTimescale: 600)
        }
        return item
    }

    /// Extracts the exact duration in seconds from YouTube's `dur=` query parameter.
    private func extractDurationFromStreamURL(_ url: URL) -> TimeInterval? {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let durString = components.queryItems?.first(where: { $0.name == "dur" })?.value,
              let seconds = TimeInterval(durString),
              seconds.isFinite, !seconds.isNaN, seconds > 0 else {
            return nil
        }
        return seconds
    }

    // MARK: - Internal Track Loading (Optimistic UI + Cancellation + Pre-warmed Consumption)

    private func playTrack(at index: Int, forceRefresh: Bool = false, resumeFrom seekTime: TimeInterval? = nil) {
        guard queue.indices.contains(index) else { return }

        // 1. Cancel any in-flight work from previous taps immediately
        loadTask?.cancel()
        prewarmTask?.cancel()
        sponsorBlockTask?.cancel()

        // 2. Optimistic UI Update & immediate Lock Screen / CarPlay Now Playing sync
        currentIndex = index
        let track = queue[index]
        shouldPlayWhenReady = true

        if !forceRefresh {
            hasRetriedCurrentTrack = false
            currentTime = 0
            duration = track.duration
            authoritativeDuration = track.duration > 0 ? track.duration : nil
            activeSponsorSegments = []
            skippedSegmentStarts.removeAll()
        }

        isLoading = true
        errorMessage = nil
        activateAudioSession()
        updateNowPlayingInfo(for: track)
        loadArtworkIfNeeded(for: track)
        loadSponsorBlockSegments(for: track)
        extendAutoplayQueueIfNeeded(currentIndex: index)

        // 3. Fast path A: Use pre-warmed AVPlayerItem if it matches this videoID!
        if !forceRefresh,
           seekTime == nil,
           let preloaded = preloadedNextItem,
           preloaded.videoID == track.videoID {
            preloadedNextItem = nil
            isPlayingLocalFile = DownloadManager.shared.isDownloaded(track.videoID)
            attachAndPlay(item: preloaded.item, for: track, resumeFrom: nil)
            schedulePrewarmNextTracks()
            return
        }

        invalidatePreloadedItem()

        // 4. Fast path B: Local offline .m4a file
        if !forceRefresh, let localURL = DownloadManager.shared.localFileURL(for: track.videoID) {
            isPlayingLocalFile = true
            let item = makeOptimizedPlayerItem(url: localURL)
            attachAndPlay(item: item, for: track, resumeFrom: seekTime)
            schedulePrewarmNextTracks()
            return
        }

        // 5. Network path (uses RAM cache + Request Deduplication if already prefetching)
        isPlayingLocalFile = false
        let targetVideoID = track.videoID
        loadTask = Task { [weak self] in
            guard let self else { return }
            do {
                let streamURL = try await AudioStreamResolver.shared.resolveStreamURL(
                    for: targetVideoID,
                    forceRefresh: forceRefresh
                )
                guard !Task.isCancelled, self.currentTrack?.videoID == targetVideoID else { return }
                let item = self.makeOptimizedPlayerItem(url: streamURL)
                self.attachAndPlay(item: item, for: track, resumeFrom: seekTime)
                self.schedulePrewarmNextTracks()
            } catch {
                guard !Task.isCancelled, self.currentTrack?.videoID == targetVideoID else { return }
                self.isLoading = false
                self.isPlaying = false
                self.errorMessage = "Không thể phát \"\(track.title)\": \(error.localizedDescription)"
            }
        }
    }

    private func attachAndPlay(item: AVPlayerItem, for track: Track, resumeFrom seekTime: TimeInterval?) {
        // Extract authoritative duration from stream URL `dur=` param (most accurate for YouTube)
        if let urlAsset = item.asset as? AVURLAsset,
           let urlDuration = extractDurationFromStreamURL(urlAsset.url),
           urlDuration > 1.0 {
            authoritativeDuration = urlDuration
            duration = urlDuration
            item.forwardPlaybackEndTime = CMTime(seconds: urlDuration, preferredTimescale: 600)
        } else if track.duration > 1.0 {
            authoritativeDuration = track.duration
            duration = track.duration
        }

        attachItemObservers(to: item, forVideoID: track.videoID)

        activateAudioSession()
        player.replaceCurrentItem(with: item)

        if let seekTime, seekTime > 0 {
            let cmTime = CMTime(seconds: seekTime, preferredTimescale: 600)
            let tolerance = CMTime(seconds: 0.25, preferredTimescale: 600)
            player.seek(to: cmTime, toleranceBefore: tolerance, toleranceAfter: tolerance) { [weak self] _ in
                Task { @MainActor [weak self] in
                    guard let self, self.shouldPlayWhenReady else { return }
                    self.player.playImmediately(atRate: self.playbackRate)
                    self.isPlaying = true
                    self.updateNowPlayingInfo()
                }
            }
        } else {
            player.playImmediately(atRate: playbackRate)
            isPlaying = true
            updateNowPlayingInfo()
        }
    }

    /// Unified observer attachment: always removes old observers first and resets finish flag
    /// every time `player.replaceCurrentItem(with:)` is called (including preloadedNextItem).
    private func attachItemObservers(to item: AVPlayerItem, forVideoID trackVideoID: String) {
        cleanupItemObservers()
        didHandleFinishForCurrentItem = false

        itemEndObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.handleTrackDidFinish()
            }
        }

        itemFailedObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemFailedToPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] notification in
            let error = notification.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error
            Task { @MainActor [weak self] in
                self?.handlePlaybackFailure(error: error, forVideoID: trackVideoID)
            }
        }

        itemStatusObservation = item.observe(\.status, options: [.new, .initial]) { [weak self] observedItem, _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                switch observedItem.status {
                case .readyToPlay:
                    self.isLoading = false
                    self.syncAccurateDuration(from: observedItem, forVideoID: trackVideoID)
                    if self.shouldPlayWhenReady && self.player.timeControlStatus != .playing {
                        self.player.playImmediately(atRate: self.playbackRate)
                        self.isPlaying = true
                    }
                    self.updateNowPlayingInfo()
                case .failed:
                    self.handlePlaybackFailure(error: observedItem.error, forVideoID: trackVideoID)
                default:
                    break
                }
            }
        }
    }

    private func syncAccurateDuration(from item: AVPlayerItem, forVideoID trackVideoID: String) {
        if let validSeconds = extractValidDuration(from: item) {
            applyResolvedDuration(validSeconds, to: item)
            return
        }

        durationLoadTask?.cancel()
        let asset = item.asset
        durationLoadTask = Task { [weak self] in
            guard let loaded = try? await asset.load(.duration) else { return }
            let seconds = loaded.seconds
            guard !Task.isCancelled, seconds.isFinite, !seconds.isNaN, seconds > 0 else { return }
            await MainActor.run { [weak self] in
                guard let self, self.currentTrack?.videoID == trackVideoID else { return }
                self.applyResolvedDuration(seconds, to: item)
            }
        }
    }

    /// Protects against iOS AVPlayer reporting 2x duration on YouTube DASH/M4A streams.
    private func applyResolvedDuration(_ avDuration: TimeInterval, to item: AVPlayerItem) {
        if let auth = authoritativeDuration, auth > 1.0 {
            // If AVPlayer reports a duration wildly longer than YouTube's real duration (e.g. 2x bug),
            // trust the authoritative duration and clamp `forwardPlaybackEndTime` so end-of-track fires on time!
            if avDuration > auth + 5.0 {
                self.duration = auth
                item.forwardPlaybackEndTime = CMTime(seconds: auth, preferredTimescale: 600)
                self.updateNowPlayingInfo()
                return
            }
            // If AVPlayer duration is close to authoritative duration, use AVPlayer's exact value
            self.duration = avDuration
            self.updateNowPlayingInfo()
            return
        }

        self.duration = avDuration
        self.updateNowPlayingInfo()
    }

    private func extractValidDuration(from item: AVPlayerItem) -> TimeInterval? {
        let itemSeconds = item.duration.seconds
        if itemSeconds.isFinite && !itemSeconds.isNaN && itemSeconds > 0 {
            return itemSeconds
        }
        if let lastRange = item.seekableTimeRanges.last?.timeRangeValue {
            let rangeEnd = CMTimeAdd(lastRange.start, lastRange.duration).seconds
            if rangeEnd.isFinite && !rangeEnd.isNaN && rangeEnd > 0 {
                return rangeEnd
            }
        }
        return nil
    }

    private func loadSponsorBlockSegments(for track: Track) {
        guard isSponsorBlockEnabled else {
            activeSponsorSegments = []
            return
        }
        let targetVideoID = track.videoID
        sponsorBlockTask = Task(priority: .utility) { [weak self] in
            let segments = await SponsorBlockService.shared.segments(for: targetVideoID)
            guard !Task.isCancelled else { return }
            await MainActor.run { [weak self] in
                guard let self, self.currentTrack?.videoID == targetVideoID else { return }
                self.activeSponsorSegments = segments
            }
        }
    }

    private func checkSponsorBlockSkip(at seconds: TimeInterval) {
        guard isSponsorBlockEnabled,
              isPlaying,
              !activeSponsorSegments.isEmpty else { return }

        let effectiveDuration = duration > 0 ? duration : (currentTrack?.duration ?? 0)
        for segment in activeSponsorSegments {
            guard segment.fits(streamDuration: effectiveDuration) else { continue }
            if seconds >= segment.start && seconds < segment.end - 0.4 {
                if skippedSegmentStarts.insert(segment.start).inserted {
                    seek(to: segment.end)
                    showSponsorBlockNotice("Đã bỏ qua đoạn không phải nhạc")
                }
                break
            }
        }
    }

    private func showSponsorBlockNotice(_ text: String) {
        sponsorBlockNotice = text
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: 2_500_000_000)
            await MainActor.run { [weak self] in
                if self?.sponsorBlockNotice == text {
                    self?.sponsorBlockNotice = nil
                }
            }
        }
    }

    /// Automatically extends the queue with fresh related songs when <= 2 tracks remain (Infinite Autoplay).
    private func extendAutoplayQueueIfNeeded(currentIndex index: Int) {
        guard isAutoplayEnabled,
              repeatMode == .off,
              !isFetchingRadio,
              !queue.isEmpty else { return }

        let remainingCount = queue.count - 1 - index
        guard remainingCount <= 2, let seedTrack = queue.last else { return }

        // Avoid double-fetching right after playSingleTrackWithRadio already launched a fetch
        if queue.count == 1 && isRadioMode {
            return
        }

        isFetchingRadio = true
        let snapshotQueue = queue
        radioFetchTask = Task { [weak self] in
            defer {
                Task { @MainActor [weak self] in
                    self?.isFetchingRadio = false
                }
            }
            guard let self else { return }
            do {
                let related = try await YouTubeRadioService.shared.fetchRelatedTracks(
                    for: seedTrack,
                    excluding: snapshotQueue,
                    limit: 15
                )
                guard !Task.isCancelled else { return }
                let existingIDs = Set(self.queue.map(\.videoID))
                let fresh = related
                    .filter { !existingIDs.contains($0.videoID) }
                    .map { $0.detachedCopy() }
                guard !fresh.isEmpty else { return }

                self.queue.append(contentsOf: fresh)
                self.schedulePrewarmNextTracks(delayNanoseconds: 500_000_000)
            } catch {
                // Non-fatal
            }
        }
    }

    private func fetchAndPlayAutoplay(from seedTrack: Track) {
        isLoading = true
        isFetchingRadio = true
        let snapshotQueue = queue
        radioFetchTask?.cancel()
        radioFetchTask = Task { [weak self] in
            defer {
                Task { @MainActor [weak self] in
                    self?.isFetchingRadio = false
                }
            }
            guard let self else { return }
            do {
                let related = try await YouTubeRadioService.shared.fetchRelatedTracks(
                    for: seedTrack,
                    excluding: snapshotQueue,
                    limit: 15
                )
                guard !Task.isCancelled else { return }
                let existingIDs = Set(self.queue.map(\.videoID))
                let fresh = related
                    .filter { !existingIDs.contains($0.videoID) }
                    .map { $0.detachedCopy() }
                if !fresh.isEmpty {
                    let startIdx = self.queue.count
                    self.queue.append(contentsOf: fresh)
                    self.playTrack(at: startIdx)
                } else {
                    self.isLoading = false
                    self.pause()
                    self.seek(to: 0)
                }
            } catch {
                self.isLoading = false
                self.pause()
                self.seek(to: 0)
            }
        }
    }

    private func handleTrackDidFinish() {
        guard !didHandleFinishForCurrentItem else { return }
        didHandleFinishForCurrentItem = true

        if stopAfterCurrentTrack {
            stopAfterCurrentTrack = false
            pause()
            seek(to: 0)
            return
        }
        nextTrack(userInitiated: false)
    }

    /// Automatically refreshes expired YouTube stream URLs (e.g. HTTP 403) once per track.
    /// If the retry also fails, advances to the next track instead of stalling the queue.
    private func handlePlaybackFailure(error: Error?, forVideoID videoID: String) {
        guard currentTrack?.videoID == videoID,
              let index = currentIndex else { return }

        if !isPlayingLocalFile && !hasRetriedCurrentTrack {
            hasRetriedCurrentTrack = true
            let resumePosition = currentTime
            Task {
                await AudioStreamResolver.shared.invalidateCache(for: videoID)
                await MainActor.run {
                    self.playTrack(at: index, forceRefresh: true, resumeFrom: resumePosition)
                }
            }
        } else if queue.count > 1 || isAutoplayEnabled {
            nextTrack(userInitiated: false)
        } else {
            isLoading = false
            isPlaying = false
            let detail = error?.localizedDescription ?? "Luồng phát bị gián đoạn (HTTP 403)."
            errorMessage = "Lỗi phát nhạc: \(detail)"
            updateNowPlayingInfo()
        }
    }

    private func cleanupItemObservers() {
        durationLoadTask?.cancel()
        durationLoadTask = nil
        if let itemEndObserver {
            NotificationCenter.default.removeObserver(itemEndObserver)
            self.itemEndObserver = nil
        }
        if let itemFailedObserver {
            NotificationCenter.default.removeObserver(itemFailedObserver)
            self.itemFailedObserver = nil
        }
        itemStatusObservation?.invalidate()
        itemStatusObservation = nil
    }

    // MARK: - Player & System Observers

    private func setupPlayerObservers() {
        let interval = CMTime(seconds: 0.25, preferredTimescale: 600)
        timeObserverToken = player.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] time in
            Task { @MainActor [weak self] in
                guard let self else { return }
                let seconds = time.seconds
                if seconds.isFinite && !seconds.isNaN && seconds >= 0 {
                    self.currentTime = seconds
                    self.checkSponsorBlockSkip(at: seconds)
                }
                if let currentItem = self.player.currentItem,
                   let validDuration = self.extractValidDuration(from: currentItem) {
                    if let auth = self.authoritativeDuration, auth > 1.0, validDuration > auth + 5.0 {
                        self.duration = auth
                    } else {
                        self.duration = validDuration
                    }
                }

                // Fallback end-of-track guard so playback never stalls or silently counts past the real end
                if !self.didHandleFinishForCurrentItem,
                   self.duration > 1.0,
                   self.currentTime >= self.duration - 0.35,
                   self.shouldPlayWhenReady {
                    self.handleTrackDidFinish()
                    return
                }

                self.updateNowPlayingElapsedTimeOnly()
            }
        }

        timeControlStatusObservation = player.observe(\.timeControlStatus, options: [.new]) { [weak self] avPlayer, _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                switch avPlayer.timeControlStatus {
                case .playing:
                    self.isPlaying = true
                    self.isLoading = false
                case .paused:
                    self.isPlaying = false
                case .waitingToPlayAtSpecifiedRate:
                    if self.currentTrack != nil {
                        self.isLoading = true
                    }
                @unknown default:
                    break
                }
                self.updateNowPlayingInfo()
            }
        }
    }

    private func setupAudioSessionNotifications() {
        interruptionObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] notification in
            guard let userInfo = notification.userInfo,
                  let typeValue = userInfo[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let type = AVAudioSession.InterruptionType(rawValue: typeValue) else { return }

            let optionsValue = userInfo[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
            let options = AVAudioSession.InterruptionOptions(rawValue: optionsValue)

            Task { @MainActor [weak self] in
                guard let self else { return }
                switch type {
                case .began:
                    self.wasPlayingBeforeInterruption = self.isPlaying
                    if self.isPlaying {
                        self.pause()
                    }
                case .ended:
                    if options.contains(.shouldResume) && self.wasPlayingBeforeInterruption {
                        self.activateAudioSession()
                        self.resume()
                    }
                    self.wasPlayingBeforeInterruption = false
                @unknown default:
                    break
                }
            }
        }

        routeChangeObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] notification in
            guard let userInfo = notification.userInfo,
                  let reasonValue = userInfo[AVAudioSessionRouteChangeReasonKey] as? UInt,
                  let reason = AVAudioSession.RouteChangeReason(rawValue: reasonValue) else { return }

            if reason == .oldDeviceUnavailable {
                Task { @MainActor [weak self] in
                    self?.pause()
                }
            }
        }
    }

    // MARK: - Now Playing & CarPlay / Lock Screen Remote Commands

    private func setupRemoteCommandCenter() {
        let commandCenter = MPRemoteCommandCenter.shared()

        commandCenter.playCommand.isEnabled = true
        commandCenter.playCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.resume()
            }
            return .success
        }

        commandCenter.pauseCommand.isEnabled = true
        commandCenter.pauseCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.pause()
            }
            return .success
        }

        commandCenter.togglePlayPauseCommand.isEnabled = true
        commandCenter.togglePlayPauseCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.togglePlayPause()
            }
            return .success
        }

        commandCenter.nextTrackCommand.isEnabled = true
        commandCenter.nextTrackCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.nextTrack(userInitiated: true)
            }
            return .success
        }

        commandCenter.previousTrackCommand.isEnabled = true
        commandCenter.previousTrackCommand.addTarget { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.previousTrack()
            }
            return .success
        }

        commandCenter.changePlaybackPositionCommand.isEnabled = true
        commandCenter.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let positionEvent = event as? MPChangePlaybackPositionCommandEvent else {
                return .commandFailed
            }
            Task { @MainActor [weak self] in
                self?.seek(to: positionEvent.positionTime)
            }
            return .success
        }
    }

    private func updateNowPlayingInfo(for explicitTrack: Track? = nil) {
        guard let track = explicitTrack ?? currentTrack else { return }

        var info: [String: Any] = [
            MPMediaItemPropertyTitle: track.title,
            MPMediaItemPropertyArtist: track.channelName,
            MPMediaItemPropertyPlaybackDuration: duration > 0 ? duration : track.duration,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: currentTime,
            MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? Double(playbackRate) : 0.0,
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue
        ]

        if currentArtworkVideoID == track.videoID, let artwork = currentArtwork {
            info[MPMediaItemPropertyArtwork] = artwork
        } else if let cachedImage = ArtworkCache.shared.image(forKey: track.videoID) {
            let artwork = MPMediaItemArtwork(boundsSize: cachedImage.size) { _ in cachedImage }
            currentArtworkVideoID = track.videoID
            currentArtwork = artwork
            info[MPMediaItemPropertyArtwork] = artwork
        }

        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func updateNowPlayingElapsedTimeOnly() {
        guard currentTrack != nil,
              var info = MPNowPlayingInfoCenter.default().nowPlayingInfo else { return }
        info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = currentTime
        info[MPNowPlayingInfoPropertyPlaybackRate] = isPlaying ? Double(playbackRate) : 0.0
        if duration > 0 {
            info[MPMediaItemPropertyPlaybackDuration] = duration
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func loadArtworkIfNeeded(for track: Track) {
        if currentArtworkVideoID == track.videoID && currentArtwork != nil {
            return
        }

        artworkTask?.cancel()
        currentArtwork = nil
        currentArtworkVideoID = track.videoID

        if let cachedImage = ArtworkCache.shared.image(forKey: track.videoID) {
            applyArtwork(cachedImage, for: track.videoID)
            return
        }

        guard let url = track.highResThumbnailURL else { return }
        let targetVideoID = track.videoID

        artworkTask = Task(priority: .utility) { [weak self] in
            do {
                let (data, _) = try await URLSession.shared.data(from: url)
                guard !Task.isCancelled, let image = UIImage(data: data) else { return }
                await MainActor.run { [weak self] in
                    guard let self else { return }
                    ArtworkCache.shared.setImage(image, forKey: targetVideoID)
                    if self.currentTrack?.videoID == targetVideoID {
                        self.applyArtwork(image, for: targetVideoID)
                    }
                }
            } catch {
                // Keep playback smooth even if thumbnail fails to load
            }
        }
    }

    private func applyArtwork(_ image: UIImage, for videoID: String) {
        currentArtworkVideoID = videoID
        currentArtwork = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
        updateNowPlayingInfo()
    }
}
