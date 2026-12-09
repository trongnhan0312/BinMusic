import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  fetchRadioTracks,
  fetchSponsorBlockSegments,
  getAudioStreamProxyUrl,
} from '../services/api';
import { detachTrack } from '../services/libraryStore';
import { getOfflineBlobUrl, hasOfflineTrackSync } from '../services/offlineStore';
import {
  AudioErrorGuard,
  formatAudioErrorMessage,
  getStoredAudioQuality,
  prefetchUpcomingQueueTracks,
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
  const [queue, setQueue] = useState<Track[]>([]);
  const [currentIndex, setCurrentIndex] = useState<number | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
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
  const queueRef = useRef<Track[]>([]);
  const indexRef = useRef<number | null>(null);
  const shuffleRef = useRef(false);
  const repeatRef = useRef<RepeatMode>('off');
  const rateRef = useRef(1.0);
  const audioQualityRef = useRef<AudioQuality>(audioQuality);
  const autoplayRef = useRef(isAutoplayEnabled);
  const sponsorEnabledRef = useRef(isSponsorBlockEnabled);
  const stopAfterRef = useRef(false);
  const radioModeRef = useRef(false);
  const fetchingRadioRef = useRef(false);
  const authoritativeDurationRef = useRef<number>(0);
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
      // Clear skip-interval defaults first so iOS Lock Screen & CarPlay show Previous/Next track
      ['seekbackward', null],
      ['seekforward', null],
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
    (idx: number, targetQueue?: Track[], forceCacheBust = false, resumeSeconds = 0) => {
      const activeQueue = targetQueue ?? queueRef.current;
      if (idx < 0 || idx >= activeQueue.length) return;

      const track = activeQueue[idx];
      const reqId = ++playRequestIdRef.current;
      finishHandledRef.current = false;
      if (!forceCacheBust) {
        errorGuardRef.current.reset();
        setCurrentTime(0);
        setDuration(track.duration > 0 ? track.duration : 0);
        authoritativeDurationRef.current = track.duration > 0 ? track.duration : 0;
        sponsorSegmentsRef.current = [];
        skippedStartsRef.current = new Set();
      }

      indexRef.current = idx;
      setCurrentIndex(idx);
      setIsLoading(true);
      setErrorMessage(null);
      syncMediaSessionMetadata(track);
      bindMediaSessionHandlers();

      const audio = audioRef.current;
      const startAudioSrc = (src: string, isOfflineLocal: boolean) => {
        if (!audio || playRequestIdRef.current !== reqId) return;
        if (activeBlobUrlRef.current && activeBlobUrlRef.current !== src) {
          URL.revokeObjectURL(activeBlobUrlRef.current);
          activeBlobUrlRef.current = null;
        }
        if (isOfflineLocal) {
          activeBlobUrlRef.current = src;
        }
        audio.muted = false;
        audio.volume = 1.0;
        audio.src = src;
        audio.playbackRate = rateRef.current;
        if (resumeSeconds > 0) {
          audio.currentTime = resumeSeconds;
        }
        audio
          .play()
          .then(() => {
            if (playRequestIdRef.current !== reqId) return;
            setIsPlaying(true);
            if (audio.readyState >= 3) {
              setIsLoading(false);
            }
            syncMediaSessionMetadata(track);
            bindMediaSessionHandlers();
            syncMediaSessionPlaybackState(true);
          })
          .catch((err) => {
            if (playRequestIdRef.current !== reqId) return;
            if (err?.name === 'AbortError') return;
            setIsLoading(false);
            setIsPlaying(false);
            syncMediaSessionPlaybackState(false);
          });
      };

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
    },
    [
      extendAutoplayIfNeeded,
      bindMediaSessionHandlers,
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
    radioAbortRef.current?.abort();
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    queueRef.current = [];
    indexRef.current = null;
    setQueue([]);
    setCurrentIndex(null);
    setIsPlaying(false);
    setIsLoading(false);
    setCurrentTime(0);
    setDuration(0);
    setIsRadioMode(false);
    setIsFetchingRadio(false);
    syncMediaSessionPlaybackState(false);
  }, [syncMediaSessionPlaybackState]);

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
    if (!audio || indexRef.current === null) return;
    audio
      .play()
      .then(() => {
        setIsPlaying(true);
        syncMediaSessionPlaybackState(true);
      })
      .catch(() => {});
  }, [syncMediaSessionPlaybackState]);

  const pause = useCallback(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.pause();
    setIsPlaying(false);
    syncMediaSessionPlaybackState(false);
  }, [syncMediaSessionPlaybackState]);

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
      setCurrentTime(clamped);
      if (audio) {
        try {
          audio.currentTime = clamped;
        } catch {
          // ignore if metadata not yet loaded
        }
      }
      syncMediaSessionPosition(clamped, activeDur, rateRef.current);
    },
    [syncMediaSessionPosition]
  );

  const nextTrack = useCallback(
    (userInitiated = true) => {
      const list = queueRef.current;
      if (!list.length) return;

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
          playTrackAt(pick);
          return;
        }
      }

      const nextIdx = (indexRef.current ?? -1) + 1;
      if (nextIdx < list.length) {
        playTrackAt(nextIdx);
      } else if (repeatRef.current === 'all') {
        playTrackAt(0);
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
        playTrackAt(0);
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
    if ((audioRef.current?.currentTime ?? 0) > 3.0) {
      seek(0);
      return;
    }
    const last = historyRef.current.pop();
    if (last !== undefined && last >= 0 && last < list.length) {
      playTrackAt(last);
      return;
    }
    const prevIdx = (indexRef.current ?? 0) - 1;
    if (prevIdx >= 0) {
      playTrackAt(prevIdx);
    } else if (repeatRef.current === 'all') {
      playTrackAt(list.length - 1);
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
  // Audio Element Event Listeners & MediaSession Action Handlers
  // -------------------------------------------------------------------------

  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;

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

    const onTimeUpdate = () => {
      const t = audio.currentTime;
      if (Number.isFinite(t) && t >= 0) {
        setCurrentTime(t);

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
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        const authDur = authoritativeDurationRef.current;
        const resolved = authDur > 1 && audio.duration > authDur + 5 ? authDur : audio.duration;
        setDuration(resolved);
        syncMediaSessionPosition(audio.currentTime, resolved, rateRef.current);
      }
    };

    const onPlaying = () => {
      errorGuardRef.current.reset();
      setIsPlaying(true);
      setIsLoading(false);
      const idx = indexRef.current;
      if (idx !== null && queueRef.current[idx]) {
        syncMediaSessionMetadata(queueRef.current[idx]);
      }
      bindMediaSessionHandlers();
      syncMediaSessionPlaybackState(true);
      if (idx !== null) {
        prefetchUpcoming(queueRef.current, idx);
      }
    };

    const onPause = () => {
      setIsPlaying(false);
      syncMediaSessionPlaybackState(false);
    };

    const onLoadStart = () => setIsLoading(true);
    const onWaiting = () => setIsLoading(true);
    const onCanPlay = () => setIsLoading(false);
    const onEnded = () => handleTrackFinish();

    const onError = () => {
      const idx = indexRef.current;
      if (idx === null) return;
      const track = queueRef.current[idx];
      const decision = errorGuardRef.current.registerError();

      if (decision === 'retry') {
        playTrackAt(idx, undefined, true, audio.currentTime);
      } else {
        // Stop playback & report clear error instead of infinite-skipping across the queue
        audio.pause();
        setIsLoading(false);
        setIsPlaying(false);
        syncMediaSessionPlaybackState(false);
        setErrorMessage(formatAudioErrorMessage(track?.title ?? 'Bài hát', audio.error));
      }
    };

    audio.addEventListener('timeupdate', onTimeUpdate);
    audio.addEventListener('loadedmetadata', onLoadedMetadata);
    audio.addEventListener('playing', onPlaying);
    audio.addEventListener('pause', onPause);
    audio.addEventListener('loadstart', onLoadStart);
    audio.addEventListener('waiting', onWaiting);
    audio.addEventListener('canplay', onCanPlay);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('error', onError);

    bindMediaSessionHandlers();

    return () => {
      audio.removeEventListener('timeupdate', onTimeUpdate);
      audio.removeEventListener('loadedmetadata', onLoadedMetadata);
      audio.removeEventListener('playing', onPlaying);
      audio.removeEventListener('pause', onPause);
      audio.removeEventListener('loadstart', onLoadStart);
      audio.removeEventListener('waiting', onWaiting);
      audio.removeEventListener('canplay', onCanPlay);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('error', onError);
    };
  }, [
    bindMediaSessionHandlers,
    nextTrack,
    pause,
    playTrackAt,
    prefetchUpcoming,
    previousTrack,
    resume,
    seek,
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
