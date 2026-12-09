import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  abortPendingPrefetches,
  fetchRadioTracks,
  fetchSponsorBlockSegments,
  getAudioStreamProxyUrl,
} from '../services/api';
import { detachTrack } from '../services/libraryStore';
import { getOfflineBlobUrl, hasOfflineTrackSync } from '../services/offlineStore';
import {
  AudioErrorGuard,
  PERSIST_INTERVAL_MS,
  SKIP_DEBOUNCE_MS,
  STALL_RECOVERY_DELAY_MS,
  clearPersistedPlaybackState,
  formatAudioErrorMessage,
  getStoredAudioQuality,
  loadPersistedPlaybackState,
  prefetchUpcomingQueueTracks,
  resetAudioElement,
  savePersistedPlaybackState,
  setStoredAudioQuality,
} from '../store/playerStore';
import { AudioQuality, RepeatMode, SponsorBlockSegment, Track } from '../types/music';
import { getThumbnailFallback } from '../utils/time';

const AUTOPLAY_KEY = 'binmusic_autoplay_enabled';
const SPONSORBLOCK_KEY = 'binmusic_sponsorblock_enabled';

interface PlayerContextValue {
  queue: Track[];
  currentIndex: number | null;
  currentTrack: Track | null;
  isPlaying: boolean;
  isLoading: boolean;
  isBuffering: boolean;
  currentTime: number;
  duration: number;
  isShuffle: boolean;
  repeatMode: RepeatMode;
  playbackRate: number;
  audioQuality: AudioQuality;
  isAutoplayEnabled: boolean;
  isSponsorBlockEnabled: boolean;
  isRadioMode: boolean;
  isFetchingRadio: boolean;
  sleepTimerRemaining: number | null;
  stopAfterCurrentTrack: boolean;
  sponsorBlockNotice: string | null;
  errorMessage: string | null;
  playSingleTrackWithRadio: (track: Track) => void;
  playPlaylist: (tracks: Track[], startIndex?: number, shuffled?: boolean) => void;
  selectTrackAt: (index: number) => void;
  playNext: (track: Track) => void;
  appendToQueue: (track: Track) => void;
  moveQueueItem: (fromIndex: number, toIndex: number) => void;
  removeQueueItem: (index: number) => void;
  stopAndClear: () => void;
  togglePlayPause: () => void;
  resume: () => void;
  pause: () => void;
  seek: (seconds: number) => void;
  nextTrack: (userInitiated?: boolean) => void;
  previousTrack: () => void;
  toggleShuffle: () => void;
  cycleRepeatMode: () => void;
  setPlaybackRate: (rate: number) => void;
  setAudioQuality: (quality: AudioQuality) => void;
  toggleAudioQuality: () => void;
  setAutoplayEnabled: (enabled: boolean) => void;
  setSponsorBlockEnabled: (enabled: boolean) => void;
  setSleepTimer: (minutes: number) => void;
  setSleepTimerEndOfTrack: () => void;
  cancelSleepTimer: () => void;
  showAirPlayPicker: () => Promise<boolean>;
  clearError: () => void;
}

const PlayerContext = createContext<PlayerContextValue | null>(null);

export const PlayerProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const initialPersisted = useRef(loadPersistedPlaybackState());

  const [queue, setQueue] = useState<Track[]>(() => initialPersisted.current?.lastQueue ?? []);
  const [currentIndex, setCurrentIndex] = useState<number | null>(
    () => initialPersisted.current?.lastIndex ?? null
  );
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [currentTime, setCurrentTime] = useState(
    () => initialPersisted.current?.lastPosition ?? 0
  );
  const [duration, setDuration] = useState(() => {
    const saved = initialPersisted.current;
    if (!saved) return 0;
    const track = saved.lastQueue[saved.lastIndex];
    return track && track.duration > 0 ? track.duration : 0;
  });
  const [isShuffle, setIsShuffle] = useState(false);
  const [repeatMode, setRepeatMode] = useState<RepeatMode>('off');
  const [playbackRate, setPlaybackRateState] = useState(1.0);
  const [isRadioMode, setIsRadioMode] = useState(false);
  const [isFetchingRadio, setIsFetchingRadio] = useState(false);
  const [sleepTimerRemaining, setSleepTimerRemaining] = useState<number | null>(null);
  const [stopAfterCurrentTrack, setStopAfterCurrentTrack] = useState(false);
  const [sponsorBlockNotice, setSponsorBlockNotice] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [isAutoplayEnabled, setIsAutoplayEnabledState] = useState<boolean>(() => {
    const saved = localStorage.getItem(AUTOPLAY_KEY);
    return saved === null ? true : saved === 'true';
  });

  const [isSponsorBlockEnabled, setIsSponsorBlockEnabledState] = useState<boolean>(() => {
    const saved = localStorage.getItem(SPONSORBLOCK_KEY);
    return saved === null ? true : saved === 'true';
  });

  const [audioQuality, setAudioQualityState] = useState<AudioQuality>(() =>
    getStoredAudioQuality()
  );

  // Persistent single HTMLAudioElement for reliable iOS Safari background playback
  const audioRef = useRef<HTMLAudioElement | null>(null);
  if (!audioRef.current && typeof Audio !== 'undefined') {
    const audio = new Audio();
    audio.preload = 'auto';
    audio.setAttribute('playsinline', 'true');
    audio.setAttribute('webkit-playsinline', 'true');
    audioRef.current = audio;
  }

  // Mutable refs for event handlers so audio callbacks never read stale closures
  const queueRef = useRef<Track[]>(queue);
  const indexRef = useRef<number | null>(currentIndex);
  const shuffleRef = useRef(false);
  const repeatRef = useRef<RepeatMode>('off');
  const rateRef = useRef(1.0);
  const audioQualityRef = useRef<AudioQuality>(audioQuality);
  const autoplayRef = useRef(isAutoplayEnabled);
  const sponsorEnabledRef = useRef(isSponsorBlockEnabled);
  const stopAfterRef = useRef(false);
  const radioModeRef = useRef(false);
  const fetchingRadioRef = useRef(false);
  const isBufferingRef = useRef(false);
  const shouldPlayRef = useRef(false);
  const savedTimeRef = useRef<number>(initialPersisted.current?.lastPosition ?? 0);
  const pendingSeekRef = useRef<number | null>(null);
  const skipDebounceTimerRef = useRef<number | null>(null);
  const stallTimerRef = useRef<number | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const lastPersistStampRef = useRef<number>(0);
  const authoritativeDurationRef = useRef<number>(duration);
  const finishHandledRef = useRef(false);
  const errorGuardRef = useRef(new AudioErrorGuard());
  const historyRef = useRef<number[]>([]);
  const sponsorSegmentsRef = useRef<SponsorBlockSegment[]>([]);
  const skippedStartsRef = useRef<Set<number>>(new Set());
  const radioAbortRef = useRef<AbortController | null>(null);
  const playRequestIdRef = useRef(0);
  const activeBlobUrlRef = useRef<string | null>(null);
  const mediaActionsRef = useRef<{
    resume: () => void;
    pause: () => void;
    previousTrack: () => void;
    nextTrack: (userInitiated?: boolean) => void;
    seek: (seconds: number) => void;
  }>({
    resume: () => {},
    pause: () => {},
    previousTrack: () => {},
    nextTrack: () => {},
    seek: () => {},
  });

  const clearSkipDebounceTimer = useCallback(() => {
    if (skipDebounceTimerRef.current !== null) {
      window.clearTimeout(skipDebounceTimerRef.current);
      skipDebounceTimerRef.current = null;
    }
  }, []);

  const clearStallAndRetryTimers = useCallback(() => {
    if (stallTimerRef.current !== null) {
      window.clearTimeout(stallTimerRef.current);
      stallTimerRef.current = null;
    }
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const persistPlaybackSnapshot = useCallback((wasPlayingOverride?: boolean) => {
    const list = queueRef.current;
    const idx = indexRef.current;
    if (!list.length || idx === null || idx < 0 || idx >= list.length) return;
    const audio = audioRef.current;
    const pos =
      audio && Number.isFinite(audio.currentTime) && audio.currentTime > 0
        ? audio.currentTime
        : savedTimeRef.current;
    savePersistedPlaybackState({
      lastQueue: list,
      lastIndex: idx,
      lastPosition: pos,
      wasPlayingBeforeSuspend:
        wasPlayingOverride !== undefined ? wasPlayingOverride : shouldPlayRef.current,
      updatedAt: Date.now(),
    });
    lastPersistStampRef.current = Date.now();
  }, []);

  queueRef.current = queue;
  indexRef.current = currentIndex;
  shuffleRef.current = isShuffle;
  repeatRef.current = repeatMode;
  rateRef.current = playbackRate;
  audioQualityRef.current = audioQuality;
  autoplayRef.current = isAutoplayEnabled;
  sponsorEnabledRef.current = isSponsorBlockEnabled;
  stopAfterRef.current = stopAfterCurrentTrack;
  radioModeRef.current = isRadioMode;
  fetchingRadioRef.current = isFetchingRadio;

  const currentTrack =
    currentIndex !== null && currentIndex >= 0 && currentIndex < queue.length
      ? queue[currentIndex]
      : null;

  // -------------------------------------------------------------------------
  // Media Session API (iOS Lock Screen & Apple CarPlay Now Playing)
  // -------------------------------------------------------------------------

  const syncMediaSessionMetadata = useCallback((track: Track) => {
    if (!('mediaSession' in navigator)) return;
    const thumb = getThumbnailFallback(track.videoID, track.thumbnailURL);
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.channelName,
        album: 'BinMusic',
        artwork: [
          { src: thumb, sizes: '96x96', type: 'image/jpeg' },
          { src: thumb, sizes: '256x256', type: 'image/jpeg' },
          { src: thumb, sizes: '512x512', type: 'image/jpeg' },
        ],
      });
    } catch {
      // ignore on unsupported browsers
    }
  }, []);

  const syncMediaSessionPosition = useCallback((pos: number, dur: number, rate: number) => {
    if (!('mediaSession' in navigator) || typeof navigator.mediaSession.setPositionState !== 'function') {
      return;
    }
    if (!Number.isFinite(dur) || dur <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: rate,
        position: Math.max(0, Math.min(pos, dur)),
      });
    } catch {
      // ignore
    }
  }, []);

  const syncMediaSessionPlaybackState = useCallback((playing: boolean) => {
    if (!('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
    } catch {
      // ignore
    }
  }, []);

  const bindMediaSessionHandlers = useCallback(() => {
    if (!('mediaSession' in navigator)) return;
    const handlers: Array<[MediaSessionAction, MediaSessionActionHandler | null]> = [
      ['play', () => mediaActionsRef.current.resume()],
      ['pause', () => mediaActionsRef.current.pause()],
      ['previoustrack', () => mediaActionsRef.current.previousTrack()],
      ['nexttrack', () => mediaActionsRef.current.nextTrack(true)],
      [
        'seekto',
        (details) => {
          if (typeof details.seekTime === 'number') {
            mediaActionsRef.current.seek(details.seekTime);
          }
        },
      ],
      [
        'seekbackward',
        (details) => {
          const offset = typeof details.seekOffset === 'number' && details.seekOffset > 0 ? details.seekOffset : 15;
          const baseTime = audioRef.current?.currentTime ?? savedTimeRef.current;
          mediaActionsRef.current.seek(Math.max(0, baseTime - offset));
        },
      ],
      [
        'seekforward',
        (details) => {
          const offset = typeof details.seekOffset === 'number' && details.seekOffset > 0 ? details.seekOffset : 15;
          const baseTime = audioRef.current?.currentTime ?? savedTimeRef.current;
          mediaActionsRef.current.seek(baseTime + offset);
        },
      ],
    ];
    for (const [action, handler] of handlers) {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch {
        // ignore unsupported actions
      }
    }
  }, []);

  // -------------------------------------------------------------------------
  // Prefetching next 2 tracks (single non-blocking backend request)
  // -------------------------------------------------------------------------

  const prefetchUpcoming = useCallback((list: Track[], activeIdx: number) => {
    prefetchUpcomingQueueTracks(list, activeIdx, audioQualityRef.current);
  }, []);

  // -------------------------------------------------------------------------
  // Core Playback Engine
  // -------------------------------------------------------------------------

  const extendAutoplayIfNeeded = useCallback((list: Track[], idx: number) => {
    if (!autoplayRef.current || repeatRef.current !== 'off' || fetchingRadioRef.current) {
      return;
    }
    const remaining = list.length - 1 - idx;
    if (remaining > 2 || list.length === 0) return;
    if (list.length === 1 && radioModeRef.current) return;

    const seed = list[list.length - 1];
    fetchingRadioRef.current = true;
    setIsFetchingRadio(true);

    fetchRadioTracks(seed, list.map((t) => t.videoID), 15)
      .then((related) => {
        if (!related.length) return;
        setQueue((prev) => {
          const existing = new Set(prev.map((t) => t.videoID));
          const fresh = related.filter((t) => !existing.has(t.videoID)).map(detachTrack);
          if (!fresh.length) return prev;
          const updated = [...prev, ...fresh];
          queueRef.current = updated;
          return updated;
        });
      })
      .catch(() => {})
      .finally(() => {
        fetchingRadioRef.current = false;
        setIsFetchingRadio(false);
      });
  }, []);

  const playTrackAt = useCallback(
    (
      idx: number,
      targetQueue?: Track[],
      forceCacheBust = false,
      resumeSeconds = 0,
      debounceMs = 0
    ) => {
      const activeQueue = targetQueue ?? queueRef.current;
      if (idx < 0 || idx >= activeQueue.length) return;

      const track = activeQueue[idx];
      const reqId = ++playRequestIdRef.current;
      clearSkipDebounceTimer();
      clearStallAndRetryTimers();
      abortPendingPrefetches();

      finishHandledRef.current = false;
      shouldPlayRef.current = true;

      if (!forceCacheBust && resumeSeconds <= 0) {
        errorGuardRef.current.reset();
        savedTimeRef.current = 0;
        setCurrentTime(0);
        setDuration(track.duration > 0 ? track.duration : 0);
        authoritativeDurationRef.current = track.duration > 0 ? track.duration : 0;
        sponsorSegmentsRef.current = [];
        skippedStartsRef.current = new Set();
      } else if (resumeSeconds > 0) {
        savedTimeRef.current = resumeSeconds;
        setCurrentTime(resumeSeconds);
      }

      // Update UI & CarPlay Media Session immediately for instant steering-wheel feedback
      indexRef.current = idx;
      setCurrentIndex(idx);
      isBufferingRef.current = true;
      setIsBuffering(true);
      setIsLoading(true);
      setErrorMessage(null);
      syncMediaSessionMetadata(track);
      bindMediaSessionHandlers();
      syncMediaSessionPosition(
        resumeSeconds > 0 ? resumeSeconds : 0,
        track.duration > 0 ? track.duration : authoritativeDurationRef.current,
        0
      );
      persistPlaybackSnapshot(true);

      const audio = audioRef.current;
      // Immediately abort old <audio> stream so 4G bandwidth and backend slots are freed
      if (activeBlobUrlRef.current) {
        URL.revokeObjectURL(activeBlobUrlRef.current);
        activeBlobUrlRef.current = null;
      }
      resetAudioElement(audio);

      const startAudioSrc = (src: string, isOfflineLocal: boolean) => {
        if (!audio || playRequestIdRef.current !== reqId) {
          if (isOfflineLocal) URL.revokeObjectURL(src);
          return;
        }
        if (activeBlobUrlRef.current && activeBlobUrlRef.current !== src) {
          URL.revokeObjectURL(activeBlobUrlRef.current);
          activeBlobUrlRef.current = null;
        }
        if (isOfflineLocal) {
          activeBlobUrlRef.current = src;
        }
        pendingSeekRef.current = resumeSeconds > 0 ? resumeSeconds : null;
        audio.muted = false;
        audio.volume = 1.0;
        audio.src = src;
        audio.playbackRate = rateRef.current;
        if (resumeSeconds > 0) {
          try {
            audio.currentTime = resumeSeconds;
          } catch {
            // will be applied on loadedmetadata / canplay via pendingSeekRef
          }
        }
        audio
          .play()
          .then(() => {
            if (playRequestIdRef.current !== reqId) return;
            setIsPlaying(true);
            if (audio.readyState >= 3) {
              isBufferingRef.current = false;
              setIsBuffering(false);
              setIsLoading(false);
            }
            syncMediaSessionMetadata(track);
            bindMediaSessionHandlers();
            syncMediaSessionPlaybackState(true);
          })
          .catch((err) => {
            if (playRequestIdRef.current !== reqId) return;
            if (err?.name === 'AbortError') return;
            isBufferingRef.current = false;
            setIsBuffering(false);
            setIsLoading(false);
            setIsPlaying(false);
            syncMediaSessionPlaybackState(false);
          });
      };

      const executeStreamLoad = () => {
        if (playRequestIdRef.current !== reqId) return;

        if (!forceCacheBust && hasOfflineTrackSync(track.videoID)) {
          getOfflineBlobUrl(track.videoID)
            .then((blobUrl) => {
              if (playRequestIdRef.current !== reqId) {
                if (blobUrl) URL.revokeObjectURL(blobUrl);
                return;
              }
              if (blobUrl) {
                startAudioSrc(blobUrl, true);
                return;
              }
              const streamUrl = getAudioStreamProxyUrl(track.videoID, {
                retry: false,
                quality: audioQualityRef.current,
              });
              startAudioSrc(streamUrl, false);
            })
            .catch(() => {
              const streamUrl = getAudioStreamProxyUrl(track.videoID, {
                retry: false,
                quality: audioQualityRef.current,
              });
              startAudioSrc(streamUrl, false);
            });
        } else if (!forceCacheBust) {
          const streamUrl = getAudioStreamProxyUrl(track.videoID, {
            retry: false,
            quality: audioQualityRef.current,
          });
          startAudioSrc(streamUrl, false);
        } else {
          const streamUrl = getAudioStreamProxyUrl(track.videoID, {
            retry: true,
            cacheBust: Date.now(),
            quality: audioQualityRef.current,
          });
          startAudioSrc(streamUrl, false);
        }

        // Fetch SponsorBlock segments in background (does not compete with stream extraction)
        if (sponsorEnabledRef.current) {
          fetchSponsorBlockSegments(track.videoID)
            .then((segs) => {
              if (playRequestIdRef.current !== reqId) return;
              sponsorSegmentsRef.current = segs;
            })
            .catch(() => {});
        }

        extendAutoplayIfNeeded(activeQueue, idx);
      };

      if (debounceMs > 0) {
        skipDebounceTimerRef.current = window.setTimeout(() => {
          skipDebounceTimerRef.current = null;
          executeStreamLoad();
        }, debounceMs);
      } else {
        executeStreamLoad();
      }
    },
    [
      bindMediaSessionHandlers,
      clearSkipDebounceTimer,
      clearStallAndRetryTimers,
      extendAutoplayIfNeeded,
      persistPlaybackSnapshot,
      syncMediaSessionMetadata,
      syncMediaSessionPlaybackState,
      syncMediaSessionPosition,
    ]
  );

  // -------------------------------------------------------------------------
  // Public Playback Modes (Mode 1: Single + Radio, Mode 2: Playlist)
  // -------------------------------------------------------------------------

  const playSingleTrackWithRadio = useCallback(
    (track: Track) => {
      radioAbortRef.current?.abort();
      const controller = new AbortController();
      radioAbortRef.current = controller;

      const detached = detachTrack(track);
      const nextQueue = [detached];
      queueRef.current = nextQueue;
      historyRef.current = [];
      radioModeRef.current = true;

      setQueue(nextQueue);
      setIsRadioMode(true);
      playTrackAt(0, nextQueue);

      setIsFetchingRadio(true);
      fetchingRadioRef.current = true;
      fetchRadioTracks(detached, [detached.videoID], 22)
        .then((related) => {
          if (controller.signal.aborted) return;
          if (!related.length) return;
          setQueue((prev) => {
            const existing = new Set(prev.map((t) => t.videoID));
            const fresh = related.filter((t) => !existing.has(t.videoID)).map(detachTrack);
            if (!fresh.length) return prev;
            const insertAt = Math.min((indexRef.current ?? 0) + 1, prev.length);
            const updated = [...prev.slice(0, insertAt), ...fresh, ...prev.slice(insertAt)];
            queueRef.current = updated;
            prefetchUpcoming(updated, indexRef.current ?? 0);
            return updated;
          });
        })
        .catch(() => {})
        .finally(() => {
          if (!controller.signal.aborted) {
            fetchingRadioRef.current = false;
            setIsFetchingRadio(false);
          }
        });
    },
    [playTrackAt, prefetchUpcoming]
  );

  const playPlaylist = useCallback(
    (tracks: Track[], startIndex = 0, shuffled = false) => {
      if (!tracks.length) return;
      radioAbortRef.current?.abort();
      fetchingRadioRef.current = false;
      radioModeRef.current = false;
      setIsFetchingRadio(false);
      setIsRadioMode(false);

      const detached = tracks.map(detachTrack);
      let resolvedStart = Math.max(0, Math.min(startIndex, detached.length - 1));
      if (shuffled) {
        for (let i = detached.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [detached[i], detached[j]] = [detached[j], detached[i]];
        }
        resolvedStart = 0;
        setIsShuffle(true);
      }

      queueRef.current = detached;
      historyRef.current = [];
      setQueue(detached);
      playTrackAt(resolvedStart, detached);
    },
    [playTrackAt]
  );

  const selectTrackAt = useCallback(
    (index: number) => {
      if (index < 0 || index >= queueRef.current.length) return;
      if (indexRef.current !== null && indexRef.current !== index) {
        historyRef.current.push(indexRef.current);
      }
      playTrackAt(index);
    },
    [playTrackAt]
  );

  const playNext = useCallback(
    (track: Track) => {
      const detached = detachTrack(track);
      setQueue((prev) => {
        if (!prev.length) {
          const next = [detached];
          queueRef.current = next;
          setTimeout(() => playTrackAt(0, next), 0);
          return next;
        }
        const insertAt = Math.min((indexRef.current ?? -1) + 1, prev.length);
        const updated = [...prev.slice(0, insertAt), detached, ...prev.slice(insertAt)];
        queueRef.current = updated;
        return updated;
      });
    },
    [playTrackAt]
  );

  const appendToQueue = useCallback(
    (track: Track) => {
      const detached = detachTrack(track);
      setQueue((prev) => {
        const updated = [...prev, detached];
        queueRef.current = updated;
        if (prev.length === 0) {
          setTimeout(() => playTrackAt(0, updated), 0);
        }
        return updated;
      });
    },
    [playTrackAt]
  );

  const moveQueueItem = useCallback((fromIndex: number, toIndex: number) => {
    setQueue((prev) => {
      if (
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= prev.length ||
        toIndex >= prev.length ||
        fromIndex === toIndex
      ) {
        return prev;
      }
      const playingUid = indexRef.current !== null ? prev[indexRef.current]?.uid : undefined;
      const next = [...prev];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      queueRef.current = next;
      if (playingUid) {
        const newIdx = next.findIndex((t) => t.uid === playingUid);
        if (newIdx !== -1) {
          indexRef.current = newIdx;
          setCurrentIndex(newIdx);
        }
      }
      return next;
    });
  }, []);

  const stopAndClear = useCallback(() => {
    clearSkipDebounceTimer();
    clearStallAndRetryTimers();
    abortPendingPrefetches();
    radioAbortRef.current?.abort();
    shouldPlayRef.current = false;
    isBufferingRef.current = false;
    savedTimeRef.current = 0;
    pendingSeekRef.current = null;
    if (activeBlobUrlRef.current) {
      URL.revokeObjectURL(activeBlobUrlRef.current);
      activeBlobUrlRef.current = null;
    }
    resetAudioElement(audioRef.current);
    clearPersistedPlaybackState();
    queueRef.current = [];
    indexRef.current = null;
    setQueue([]);
    setCurrentIndex(null);
    setIsPlaying(false);
    setIsLoading(false);
    setIsBuffering(false);
    setCurrentTime(0);
    setDuration(0);
    setIsRadioMode(false);
    setIsFetchingRadio(false);
    syncMediaSessionPlaybackState(false);
  }, [clearSkipDebounceTimer, clearStallAndRetryTimers, syncMediaSessionPlaybackState]);

  const removeQueueItem = useCallback(
    (index: number) => {
      const prev = queueRef.current;
      if (index < 0 || index >= prev.length) return;
      const removingCurrent = index === indexRef.current;
      const playingUid = indexRef.current !== null ? prev[indexRef.current]?.uid : undefined;
      const next = prev.filter((_, i) => i !== index);
      queueRef.current = next;
      setQueue(next);

      if (!next.length) {
        stopAndClear();
        return;
      }
      if (removingCurrent) {
        const nextIdx = Math.min(index, next.length - 1);
        playTrackAt(nextIdx, next);
      } else if (playingUid) {
        const newIdx = next.findIndex((t) => t.uid === playingUid);
        if (newIdx !== -1) {
          indexRef.current = newIdx;
          setCurrentIndex(newIdx);
        }
      }
    },
    [playTrackAt, stopAndClear]
  );

  // -------------------------------------------------------------------------
  // Transport & Seek
  // -------------------------------------------------------------------------

  const resume = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    shouldPlayRef.current = true;

    // CarPlay / iOS cold wake: restore last queue & position from localStorage if memory was cleared
    if (indexRef.current === null || !queueRef.current.length) {
      const saved = loadPersistedPlaybackState();
      if (saved) {
        queueRef.current = saved.lastQueue;
        setQueue(saved.lastQueue);
        playTrackAt(saved.lastIndex, saved.lastQueue, false, saved.lastPosition, 0);
      }
      return;
    }

    const idx = indexRef.current;
    const hasValidSrc =
      Boolean(audio.getAttribute('src')) &&
      !audio.error &&
      audio.networkState !== HTMLMediaElement.NETWORK_NO_SOURCE &&
      audio.readyState > 0;

    if (!hasValidSrc) {
      const resumeAt = savedTimeRef.current || audio.currentTime || 0;
      playTrackAt(idx, queueRef.current, false, resumeAt, 0);
      return;
    }

    audio
      .play()
      .then(() => {
        setIsPlaying(true);
        syncMediaSessionPlaybackState(true);
        persistPlaybackSnapshot(true);
      })
      .catch((err) => {
        if (err?.name === 'AbortError') return;
        // Stream expired or audio session interrupted (e.g. car ignition cycled) -> reload at saved position
        const resumeAt = savedTimeRef.current || audio.currentTime || 0;
        playTrackAt(idx, queueRef.current, true, resumeAt, 0);
      });
  }, [persistPlaybackSnapshot, playTrackAt, syncMediaSessionPlaybackState]);

  const pause = useCallback(() => {
    const audio = audioRef.current;
    shouldPlayRef.current = false;
    clearSkipDebounceTimer();
    clearStallAndRetryTimers();
    isBufferingRef.current = false;
    setIsBuffering(false);
    setIsLoading(false);
    if (audio) {
      audio.pause();
    }
    setIsPlaying(false);
    syncMediaSessionPlaybackState(false);
    persistPlaybackSnapshot(false);
  }, [clearSkipDebounceTimer, clearStallAndRetryTimers, persistPlaybackSnapshot, syncMediaSessionPlaybackState]);

  const togglePlayPause = useCallback(() => {
    if (audioRef.current && !audioRef.current.paused) {
      pause();
    } else {
      resume();
    }
  }, [pause, resume]);

  const seek = useCallback(
    (seconds: number) => {
      const audio = audioRef.current;
      const activeDur =
        authoritativeDurationRef.current > 0
          ? authoritativeDurationRef.current
          : audio && Number.isFinite(audio.duration)
            ? audio.duration
            : 0;
      const upper = activeDur > 0.5 ? Math.max(activeDur - 0.5, 0) : Math.max(activeDur, 0);
      const clamped = upper > 0 ? Math.max(0, Math.min(seconds, upper)) : Math.max(0, seconds);
      savedTimeRef.current = clamped;
      setCurrentTime(clamped);
      if (audio) {
        try {
          audio.currentTime = clamped;
        } catch {
          pendingSeekRef.current = clamped;
        }
      }
      syncMediaSessionPosition(
        clamped,
        activeDur,
        isBufferingRef.current ? 0 : rateRef.current
      );
      persistPlaybackSnapshot();
    },
    [persistPlaybackSnapshot, syncMediaSessionPosition]
  );

  const nextTrack = useCallback(
    (userInitiated = true) => {
      const list = queueRef.current;
      if (!list.length) return;
      const skipDebounce = userInitiated ? SKIP_DEBOUNCE_MS : 0;

      if (!userInitiated && repeatRef.current === 'one' && indexRef.current !== null) {
        seek(0);
        resume();
        return;
      }

      if (indexRef.current !== null) {
        historyRef.current.push(indexRef.current);
        if (historyRef.current.length > 100) historyRef.current.shift();
      }

      if (shuffleRef.current && list.length > 1) {
        const candidates = list.map((_, i) => i).filter((i) => i !== indexRef.current);
        if (candidates.length) {
          const pick = candidates[Math.floor(Math.random() * candidates.length)];
          playTrackAt(pick, undefined, false, 0, skipDebounce);
          return;
        }
      }

      const nextIdx = (indexRef.current ?? -1) + 1;
      if (nextIdx < list.length) {
        playTrackAt(nextIdx, undefined, false, 0, skipDebounce);
      } else if (repeatRef.current === 'all') {
        playTrackAt(0, undefined, false, 0, skipDebounce);
      } else if (autoplayRef.current) {
        const seed = list[list.length - 1];
        setIsLoading(true);
        setIsFetchingRadio(true);
        fetchRadioTracks(seed, list.map((t) => t.videoID), 15)
          .then((related) => {
            const existing = new Set(queueRef.current.map((t) => t.videoID));
            const fresh = related.filter((t) => !existing.has(t.videoID)).map(detachTrack);
            if (fresh.length) {
              const startAt = queueRef.current.length;
              const updated = [...queueRef.current, ...fresh];
              queueRef.current = updated;
              setQueue(updated);
              playTrackAt(startAt, updated);
            } else {
              setIsLoading(false);
              pause();
              seek(0);
            }
          })
          .catch(() => {
            setIsLoading(false);
            pause();
            seek(0);
          })
          .finally(() => {
            setIsFetchingRadio(false);
          });
      } else if (userInitiated) {
        playTrackAt(0, undefined, false, 0, skipDebounce);
      } else {
        pause();
        seek(0);
      }
    },
    [pause, playTrackAt, resume, seek]
  );

  const previousTrack = useCallback(() => {
    const list = queueRef.current;
    if (!list.length) return;
    if ((audioRef.current?.currentTime ?? 0) > 3.0 && skipDebounceTimerRef.current === null) {
      seek(0);
      return;
    }
    const last = historyRef.current.pop();
    if (last !== undefined && last >= 0 && last < list.length) {
      playTrackAt(last, undefined, false, 0, SKIP_DEBOUNCE_MS);
      return;
    }
    const prevIdx = (indexRef.current ?? 0) - 1;
    if (prevIdx >= 0) {
      playTrackAt(prevIdx, undefined, false, 0, SKIP_DEBOUNCE_MS);
    } else if (repeatRef.current === 'all') {
      playTrackAt(list.length - 1, undefined, false, 0, SKIP_DEBOUNCE_MS);
    } else {
      seek(0);
    }
  }, [playTrackAt, seek]);

  mediaActionsRef.current = {
    resume,
    pause,
    previousTrack,
    nextTrack,
    seek,
  };

  const toggleShuffle = useCallback(() => {
    setIsShuffle((prev) => !prev);
  }, []);

  const cycleRepeatMode = useCallback(() => {
    setRepeatMode((prev) => (prev === 'off' ? 'all' : prev === 'all' ? 'one' : 'off'));
  }, []);

  const setPlaybackRate = useCallback(
    (rate: number) => {
      rateRef.current = rate;
      setPlaybackRateState(rate);
      if (audioRef.current) {
        audioRef.current.playbackRate = rate;
      }
      syncMediaSessionPosition(
        audioRef.current?.currentTime ?? 0,
        authoritativeDurationRef.current || (audioRef.current?.duration ?? 0),
        rate
      );
    },
    [syncMediaSessionPosition]
  );

  const setAutoplayEnabled = useCallback((enabled: boolean) => {
    localStorage.setItem(AUTOPLAY_KEY, String(enabled));
    autoplayRef.current = enabled;
    setIsAutoplayEnabledState(enabled);
  }, []);

  const setAudioQuality = useCallback(
    (quality: AudioQuality) => {
      if (audioQualityRef.current === quality) return;
      setStoredAudioQuality(quality);
      audioQualityRef.current = quality;
      setAudioQualityState(quality);

      const idx = indexRef.current;
      const list = queueRef.current;
      if (idx !== null && list[idx]) {
        // Re-prefetch upcoming 2 tracks at the newly selected quality
        prefetchUpcomingQueueTracks(list, idx, quality);
        // Reload active online stream at current playback position
        if (!activeBlobUrlRef.current) {
          const resumeAt = audioRef.current?.currentTime ?? 0;
          playTrackAt(idx, list, false, resumeAt);
        }
      }
    },
    [playTrackAt]
  );

  const toggleAudioQuality = useCallback(() => {
    setAudioQuality(audioQualityRef.current === 'high' ? 'saver' : 'high');
  }, [setAudioQuality]);

  const setSponsorBlockEnabled = useCallback((enabled: boolean) => {
    localStorage.setItem(SPONSORBLOCK_KEY, String(enabled));
    sponsorEnabledRef.current = enabled;
    setIsSponsorBlockEnabledState(enabled);
  }, []);

  // -------------------------------------------------------------------------
  // Sleep Timer
  // -------------------------------------------------------------------------

  const cancelSleepTimer = useCallback(() => {
    setSleepTimerRemaining(null);
    setStopAfterCurrentTrack(false);
    stopAfterRef.current = false;
  }, []);

  const showAirPlayPicker = useCallback(async (): Promise<boolean> => {
    const audio = audioRef.current as
      | (HTMLAudioElement & {
          webkitShowPlaybackTargetPicker?: () => void;
          remote?: { prompt: () => Promise<void> };
        })
      | null;
    if (!audio) return false;
    if (typeof audio.webkitShowPlaybackTargetPicker === 'function') {
      try {
        audio.webkitShowPlaybackTargetPicker();
        return true;
      } catch {
        // fall through
      }
    }
    if (audio.remote && typeof audio.remote.prompt === 'function') {
      try {
        await audio.remote.prompt();
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }, []);

  const setSleepTimer = useCallback((minutes: number) => {
    setStopAfterCurrentTrack(false);
    stopAfterRef.current = false;
    setSleepTimerRemaining(minutes * 60);
  }, []);

  const setSleepTimerEndOfTrack = useCallback(() => {
    setSleepTimerRemaining(null);
    setStopAfterCurrentTrack(true);
    stopAfterRef.current = true;
  }, []);

  useEffect(() => {
    if (sleepTimerRemaining === null) return;
    const timer = window.setInterval(() => {
      setSleepTimerRemaining((prev) => {
        if (prev === null) return null;
        if (prev <= 1) {
          pause();
          return null;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [sleepTimerRemaining !== null, pause]);

  // -------------------------------------------------------------------------
  // Audio Element Event Listeners, Network Recovery & CarPlay Lifecycle
  // -------------------------------------------------------------------------

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

    // Hydrate CarPlay / Lock Screen metadata immediately if persisted state exists
    const initialIdx = indexRef.current;
    if (initialIdx !== null && queueRef.current[initialIdx]) {
      syncMediaSessionMetadata(queueRef.current[initialIdx]);
      syncMediaSessionPlaybackState(false);
    }

    const handleTrackFinish = () => {
      if (finishHandledRef.current) return;
      finishHandledRef.current = true;
      if (stopAfterRef.current) {
        stopAfterRef.current = false;
        setStopAfterCurrentTrack(false);
        pause();
        seek(0);
        return;
      }
      nextTrack(false);
    };

    const scheduleNetworkRetry = () => {
      const idx = indexRef.current;
      if (idx === null || !shouldPlayRef.current || activeBlobUrlRef.current) return;
      const track = queueRef.current[idx];
      if (!track) return;

      clearStallAndRetryTimers();
      const { shouldRetry, delayMs, attempt } = errorGuardRef.current.registerRetry();

      if (!shouldRetry) {
        shouldPlayRef.current = false;
        isBufferingRef.current = false;
        setIsBuffering(false);
        setIsLoading(false);
        setIsPlaying(false);
        audio.pause();
        syncMediaSessionPlaybackState(false);
        persistPlaybackSnapshot(false);
        setErrorMessage(formatAudioErrorMessage(track.title ?? 'Bài hát', audio.error));
        return;
      }

      const resumeAt = savedTimeRef.current || (Number.isFinite(audio.currentTime) ? audio.currentTime : 0);
      isBufferingRef.current = true;
      setIsBuffering(true);
      setIsLoading(true);
      syncMediaSessionPosition(
        resumeAt,
        authoritativeDurationRef.current || (Number.isFinite(audio.duration) ? audio.duration : 0),
        0
      );

      retryTimerRef.current = window.setTimeout(() => {
        retryTimerRef.current = null;
        if (!shouldPlayRef.current || indexRef.current !== idx) return;
        playTrackAt(idx, undefined, attempt >= 2, resumeAt, 0);
      }, delayMs);
    };

    const enterBufferingState = () => {
      if (!audio.getAttribute('src')) return;
      isBufferingRef.current = true;
      setIsBuffering(true);
      setIsLoading(true);
      const effDur =
        authoritativeDurationRef.current > 0
          ? authoritativeDurationRef.current
          : Number.isFinite(audio.duration)
            ? audio.duration
            : 0;
      syncMediaSessionPosition(savedTimeRef.current, effDur, 0);

      if (shouldPlayRef.current && stallTimerRef.current === null && retryTimerRef.current === null) {
        stallTimerRef.current = window.setTimeout(() => {
          stallTimerRef.current = null;
          if (isBufferingRef.current && shouldPlayRef.current) {
            scheduleNetworkRetry();
          }
        }, STALL_RECOVERY_DELAY_MS);
      }
    };

    const onTimeUpdate = () => {
      // Strictly never advance timeline while buffering or paused
      if (isBufferingRef.current || audio.paused) return;

      const t = audio.currentTime;
      if (Number.isFinite(t) && t >= 0) {
        savedTimeRef.current = t;
        setCurrentTime(t);

        if (Date.now() - lastPersistStampRef.current >= PERSIST_INTERVAL_MS) {
          persistPlaybackSnapshot(true);
        }

        // SponsorBlock auto-skip check
        if (sponsorEnabledRef.current && !audio.paused && sponsorSegmentsRef.current.length > 0) {
          const effDur =
            authoritativeDurationRef.current > 0
              ? authoritativeDurationRef.current
              : Number.isFinite(audio.duration)
                ? audio.duration
                : 0;
          for (const seg of sponsorSegmentsRef.current) {
            const fits = seg.videoDuration <= 0 || effDur <= 0 || Math.abs(seg.videoDuration - effDur) < 3.0;
            if (fits && t >= seg.start && t < seg.end - 0.4) {
              if (!skippedStartsRef.current.has(seg.start)) {
                skippedStartsRef.current.add(seg.start);
                seek(seg.end);
                setSponsorBlockNotice('Đã bỏ qua đoạn không phải nhạc');
                window.setTimeout(() => setSponsorBlockNotice(null), 2500);
              }
              break;
            }
          }
        }

        // Guard against overshooting authoritative duration
        const authDur = authoritativeDurationRef.current;
        if (authDur > 1 && t >= authDur - 0.35 && !audio.paused) {
          handleTrackFinish();
          return;
        }
      }

      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        const authDur = authoritativeDurationRef.current;
        const resolved = authDur > 1 && audio.duration > authDur + 5 ? authDur : audio.duration;
        setDuration(resolved);
        syncMediaSessionPosition(audio.currentTime, resolved, rateRef.current);
      }
    };

    const onLoadedMetadata = () => {
      const idx = indexRef.current;
      if (idx !== null && queueRef.current[idx]) {
        syncMediaSessionMetadata(queueRef.current[idx]);
      }
      bindMediaSessionHandlers();
      if (pendingSeekRef.current !== null && pendingSeekRef.current > 0) {
        const target = pendingSeekRef.current;
        pendingSeekRef.current = null;
        try {
          audio.currentTime = target;
        } catch {
          // ignore
        }
      }
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        const authDur = authoritativeDurationRef.current;
        const resolved = authDur > 1 && audio.duration > authDur + 5 ? authDur : audio.duration;
        setDuration(resolved);
        syncMediaSessionPosition(
          audio.currentTime,
          resolved,
          isBufferingRef.current ? 0 : rateRef.current
        );
      }
    };

    const onPlaying = () => {
      clearStallAndRetryTimers();
      errorGuardRef.current.reset();
      isBufferingRef.current = false;
      setIsBuffering(false);
      setIsPlaying(true);
      setIsLoading(false);
      const idx = indexRef.current;
      if (idx !== null && queueRef.current[idx]) {
        syncMediaSessionMetadata(queueRef.current[idx]);
      }
      bindMediaSessionHandlers();
      syncMediaSessionPlaybackState(true);
      const effDur =
        authoritativeDurationRef.current > 0
          ? authoritativeDurationRef.current
          : Number.isFinite(audio.duration)
            ? audio.duration
            : 0;
      syncMediaSessionPosition(audio.currentTime, effDur, rateRef.current);
      persistPlaybackSnapshot(true);
      if (idx !== null) {
        prefetchUpcoming(queueRef.current, idx);
      }
    };

    const onPause = () => {
      setIsPlaying(false);
      syncMediaSessionPlaybackState(false);
    };

    const onLoadStart = () => {
      if (!audio.getAttribute('src')) return;
      isBufferingRef.current = true;
      setIsBuffering(true);
      setIsLoading(true);
    };
    const onWaiting = () => enterBufferingState();
    const onStalled = () => enterBufferingState();
    const onCanPlay = () => {
      clearStallAndRetryTimers();
      isBufferingRef.current = false;
      setIsBuffering(false);
      setIsLoading(false);
      if (pendingSeekRef.current !== null && pendingSeekRef.current > 0) {
        const target = pendingSeekRef.current;
        pendingSeekRef.current = null;
        try {
          audio.currentTime = target;
        } catch {
          // ignore
        }
      }
      if (shouldPlayRef.current && audio.paused) {
        audio.play().catch(() => {});
      }
    };
    const onEnded = () => handleTrackFinish();

    const onError = () => {
      // Ignore errors triggered while intentionally clearing <audio src>
      if (!audio.getAttribute('src')) return;
      scheduleNetworkRetry();
    };

    // Auto-recover when 4G/Wi-Fi returns after dead zone
    const handleNetworkRecovered = () => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      const idx = indexRef.current;
      if (idx === null || !shouldPlayRef.current || activeBlobUrlRef.current) return;
      if (isBufferingRef.current || audio.paused || audio.error || audio.readyState < 3) {
        clearStallAndRetryTimers();
        errorGuardRef.current.reset();
        const resumeAt = savedTimeRef.current || (Number.isFinite(audio.currentTime) ? audio.currentTime : 0);
        playTrackAt(idx, undefined, false, resumeAt, 0);
      }
    };

    // CarPlay / iOS suspend & wake lifecycle
    const handlePageSuspend = () => {
      const playingNow = shouldPlayRef.current || !audio.paused;
      persistPlaybackSnapshot(playingNow);
    };

    const handlePageWake = () => {
      bindMediaSessionHandlers();
      const idx = indexRef.current;
      if (idx !== null && queueRef.current[idx]) {
        syncMediaSessionMetadata(queueRef.current[idx]);
      }
      const persisted = loadPersistedPlaybackState();
      const wantsResume = shouldPlayRef.current || Boolean(persisted?.wasPlayingBeforeSuspend);
      if (wantsResume && (audio.paused || !audio.getAttribute('src') || audio.error || audio.readyState === 0)) {
        mediaActionsRef.current.resume();
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        handlePageSuspend();
      } else if (document.visibilityState === 'visible') {
        handlePageWake();
      }
    };

    audio.addEventListener('timeupdate', onTimeUpdate);
    audio.addEventListener('loadedmetadata', onLoadedMetadata);
    audio.addEventListener('playing', onPlaying);
    audio.addEventListener('pause', onPause);
    audio.addEventListener('loadstart', onLoadStart);
    audio.addEventListener('waiting', onWaiting);
    audio.addEventListener('stalled', onStalled);
    audio.addEventListener('canplay', onCanPlay);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('error', onError);

    window.addEventListener('online', handleNetworkRecovered);
    window.addEventListener('pagehide', handlePageSuspend);
    window.addEventListener('pageshow', handlePageWake);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    const netConn = (
      navigator as Navigator & {
        connection?: EventTarget & { addEventListener?: EventTarget['addEventListener']; removeEventListener?: EventTarget['removeEventListener'] };
      }
    ).connection;
    netConn?.addEventListener?.('change', handleNetworkRecovered);

    bindMediaSessionHandlers();

    return () => {
      clearSkipDebounceTimer();
      clearStallAndRetryTimers();
      audio.removeEventListener('timeupdate', onTimeUpdate);
      audio.removeEventListener('loadedmetadata', onLoadedMetadata);
      audio.removeEventListener('playing', onPlaying);
      audio.removeEventListener('pause', onPause);
      audio.removeEventListener('loadstart', onLoadStart);
      audio.removeEventListener('waiting', onWaiting);
      audio.removeEventListener('stalled', onStalled);
      audio.removeEventListener('canplay', onCanPlay);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('error', onError);

      window.removeEventListener('online', handleNetworkRecovered);
      window.removeEventListener('pagehide', handlePageSuspend);
      window.removeEventListener('pageshow', handlePageWake);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      netConn?.removeEventListener?.('change', handleNetworkRecovered);
    };
  }, [
    bindMediaSessionHandlers,
    clearSkipDebounceTimer,
    clearStallAndRetryTimers,
    nextTrack,
    pause,
    persistPlaybackSnapshot,
    playTrackAt,
    prefetchUpcoming,
    previousTrack,
    resume,
    seek,
    syncMediaSessionMetadata,
    syncMediaSessionPlaybackState,
    syncMediaSessionPosition,
  ]);

  return (
    <PlayerContext.Provider
      value={{
        queue,
        currentIndex,
        currentTrack,
        isPlaying,
        isLoading,
        isBuffering,
        currentTime,
        duration,
        isShuffle,
        repeatMode,
        playbackRate,
        audioQuality,
        isAutoplayEnabled,
        isSponsorBlockEnabled,
        isRadioMode,
        isFetchingRadio,
        sleepTimerRemaining,
        stopAfterCurrentTrack,
        sponsorBlockNotice,
        errorMessage,
        playSingleTrackWithRadio,
        playPlaylist,
        selectTrackAt,
        playNext,
        appendToQueue,
        moveQueueItem,
        removeQueueItem,
        stopAndClear,
        togglePlayPause,
        resume,
        pause,
        seek,
        nextTrack,
        previousTrack,
        toggleShuffle,
        cycleRepeatMode,
        setPlaybackRate,
        setAudioQuality,
        toggleAudioQuality,
        setAutoplayEnabled,
        setSponsorBlockEnabled,
        setSleepTimer,
        setSleepTimerEndOfTrack,
        cancelSleepTimer,
        showAirPlayPicker,
        clearError: () => setErrorMessage(null),
      }}
    >
      {children}
    </PlayerContext.Provider>
  );
};

export function usePlayer(): PlayerContextValue {
  const ctx = useContext(PlayerContext);
  if (!ctx) {
    throw new Error('usePlayer must be used within PlayerProvider');
  }
  return ctx;
}
