import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { AD_FREQUENCY_SONGS, AD_SKIP_FREQUENCY, AudioAd, pickRandomAudioAd } from '../config/ads';
import {
  abortPendingPrefetches,
  fetchRadioTracks,
  fetchSponsorBlockSegments,
  getAudioStreamProxyUrl,
  getCachedDirectAudioInfo,
  invalidateDirectAudioCache,
  prefetchBatchDirectStreams,
  recordPickedTrack,
  resolveDirectAudioStream,
  resolveSpotifyTrackToYouTube,
  sendDeviceHeartbeat,
  sendDeviceOfflineBeacon,
} from '../services/api';
import { detachTrack } from '../services/libraryStore';
import { getOfflineBlobUrl, hasOfflineTrackSync } from '../services/offlineStore';
import { useEntitlement } from './EntitlementContext';
import {
  AUTO_DOWNGRADE_STALL_MS,
  AudioErrorGuard,
  PERSIST_INTERVAL_MS,
  SKIP_DEBOUNCE_MS,
  STALL_RECOVERY_DELAY_MS,
  SponsorBlockSegmentItem,
  TrackSponsorTimeline,
  TransitionMode,
  addStoredRecentPlayedId,
  clampCrossfadeSeconds,
  clearPersistedPlaybackState,
  computeSponsorTimeline,
  detectNetworkQuality,
  formatAudioErrorMessage,
  getNetworkConnection,
  getNextTransitionMode,
  getStoredAudioQuality,
  getStoredAudioQualityMode,
  getStoredCrossfadeSeconds,
  getStoredRecentPlayedIds,
  getStoredSkipsSinceLastAd,
  getStoredSongsSinceLastAd,
  getStoredSponsorBlockEnabled,
  getStoredTransitionMode,
  isIOSHardwareVolumeLocked,
  loadPersistedPlaybackState,
  prefetchUpcomingQueueTracks,
  rampAudioVolume,
  releaseInactiveAudioDeck,
  resetAudioElement,
  savePersistedPlaybackState,
  setStoredAudioQuality,
  setStoredAudioQualityMode,
  setStoredCrossfadeSeconds,
  setStoredSkipsSinceLastAd,
  setStoredSongsSinceLastAd,
  setStoredSponsorBlockEnabled,
  setStoredTransitionMode,
  shouldUseFastStartSaverQuality,
} from '../store/playerStore';
import { AudioQuality, AudioQualityMode, RepeatMode, Track } from '../types/music';
import { getAdPlaybackUrl, preloadAudioAds } from '../utils/adPreloader';
import { getThumbnailFallback } from '../utils/time';

interface PlayerProgressValue {
  currentTime: number;
  duration: number;
}

interface PlayerContextValue {
  queue: Track[];
  currentIndex: number | null;
  currentTrack: Track | null;
  isPlaying: boolean;
  isLoading: boolean;
  isBuffering: boolean;
  duration: number;
  isShuffle: boolean;
  repeatMode: RepeatMode;
  playbackRate: number;
  qualityMode: AudioQualityMode;
  audioQuality: AudioQuality;
  transitionMode: TransitionMode;
  crossfadeSeconds: number;
  sponsorBlockEnabled: boolean;
  isPlayingAd: boolean;
  currentAd: AudioAd | null;
  songsSinceLastAd: number;
  isRadioMode: boolean;
  isFetchingRadio: boolean;
  sleepTimerRemaining: number | null;
  stopAfterCurrentTrack: boolean;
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
  setQualityMode: (mode: AudioQualityMode) => void;
  cycleQualityMode: () => void;
  setAudioQuality: (quality: AudioQuality) => void;
  toggleAudioQuality: () => void;
  setTransitionMode: (mode: TransitionMode) => void;
  cycleTransitionMode: () => void;
  setCrossfadeSeconds: (seconds: number) => void;
  setSponsorBlockEnabled: (enabled: boolean) => void;
  setSleepTimer: (minutes: number) => void;
  setSleepTimerEndOfTrack: () => void;
  cancelSleepTimer: () => void;
  showAirPlayPicker: () => Promise<boolean>;
  getAudioElement: () => HTMLAudioElement | null;
  getAnalyserNode: () => AnalyserNode | null;
  clearError: () => void;
}

const PlayerContext = createContext<PlayerContextValue | null>(null);
const PlayerProgressContext = createContext<PlayerProgressValue>({ currentTime: 0, duration: 0 });

export const PlayerProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const {
    entitlement,
    canUseAutoMix,
    canUseHighQuality,
    maxCrossfadeSeconds,
    maxQueueLength,
    openUpgradeModal,
  } = useEntitlement();
  const entitlementPlanRef = useRef(entitlement.plan);
  const isFreePlanRef = useRef(
    entitlement.plan === 'FREE' || Boolean(entitlement.hasAds ?? entitlement.has_ads)
  );
  const canUseAutoMixRef = useRef(canUseAutoMix);
  const canUseHighQualityRef = useRef(canUseHighQuality);
  const maxCrossfadeRef = useRef(maxCrossfadeSeconds);
  const maxQueueLengthRef = useRef(maxQueueLength);
  entitlementPlanRef.current = entitlement.plan;
  isFreePlanRef.current =
    entitlement.plan === 'FREE' || Boolean(entitlement.hasAds ?? entitlement.has_ads);
  canUseAutoMixRef.current = canUseAutoMix;
  canUseHighQualityRef.current = canUseHighQuality;
  maxCrossfadeRef.current = maxCrossfadeSeconds;
  maxQueueLengthRef.current = maxQueueLength;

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
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [qualityMode, setQualityModeState] = useState<AudioQualityMode>(() =>
    getStoredAudioQualityMode()
  );
  const [audioQuality, setAudioQualityState] = useState<AudioQuality>(() => {
    const q = getStoredAudioQuality();
    setStoredAudioQuality(q);
    return q;
  });
  const [deckEpoch, setDeckEpoch] = useState(0);
  const [transitionMode, setTransitionModeState] = useState<TransitionMode>(() =>
    getStoredTransitionMode()
  );
  const [crossfadeSeconds, setCrossfadeSecondsState] = useState<number>(() =>
    getStoredCrossfadeSeconds()
  );
  const [sponsorBlockEnabled, setSponsorBlockEnabledState] = useState<boolean>(() =>
    getStoredSponsorBlockEnabled()
  );
  const [isPlayingAd, setIsPlayingAd] = useState(false);
  const [currentAd, setCurrentAd] = useState<AudioAd | null>(null);
  const [songsSinceLastAd, setSongsSinceLastAdState] = useState<number>(() =>
    getStoredSongsSinceLastAd()
  );
  const sponsorBlockEnabledRef = useRef<boolean>(sponsorBlockEnabled);
  const sponsorOutroAtRef = useRef<number | null>(null);
  const sponsorIntroSkippedRef = useRef<boolean>(false);
  const activeSponsorRawRef = useRef<SponsorBlockSegmentItem[]>([]);
  const activeSponsorTimelineRef = useRef<TrackSponsorTimeline | null>(null);
  const skippedSegmentIdsRef = useRef<Set<string>>(new Set());
  const isMidSkippingRef = useRef<boolean>(false);
  const midSkipRafRef = useRef<number | null>(null);
  const isCrossfadingRef = useRef<boolean>(false);
  const nextDeckSponsorRawRef = useRef<SponsorBlockSegmentItem[]>([]);
  const nextDeckSponsorTimelineRef = useRef<TrackSponsorTimeline | null>(null);
  const nextDeckPreSeekedRef = useRef<boolean>(false);
  const nextDeckSponsorAbortRef = useRef<AbortController | null>(null);
  const isPlayingAdRef = useRef<boolean>(false);
  const currentAdRef = useRef<AudioAd | null>(null);
  const songsSinceLastAdRef = useRef<number>(songsSinceLastAd);
  const skipsSinceLastAdRef = useRef<number>(getStoredSkipsSinceLastAd());
  const lastAdIdRef = useRef<string | null>(null);
  const pendingAfterAdRef = useRef<{ idx: number; queue?: Track[] } | null>(null);
  const adPlayWatchdogRef = useRef<number | null>(null);
  const rampAfterAdRef = useRef<boolean>(false);
  const songCountedForCurrentRef = useRef<boolean>(false);
  sponsorBlockEnabledRef.current = sponsorBlockEnabled;

  const clearAdWatchdog = useCallback(() => {
    if (adPlayWatchdogRef.current !== null) {
      window.clearTimeout(adPlayWatchdogRef.current);
      adPlayWatchdogRef.current = null;
    }
  }, []);

  // Strictly enforce FREE-tier limits whenever entitlement loads or downgrades (e.g. upon logout)
  useEffect(() => {
    if (!canUseAutoMix) {
      if (transitionModeRef.current !== 'off') {
        transitionModeRef.current = 'off';
        setTransitionModeState('off');
        setStoredTransitionMode('off');
      }
      if (sponsorBlockEnabledRef.current) {
        sponsorBlockEnabledRef.current = false;
        setSponsorBlockEnabledState(false);
        setStoredSponsorBlockEnabled(false);
        sponsorOutroAtRef.current = null;
        activeSponsorRawRef.current = [];
        activeSponsorTimelineRef.current = null;
        nextDeckSponsorRawRef.current = [];
        nextDeckSponsorTimelineRef.current = null;
        skippedSegmentIdsRef.current.clear();
      }
    }
    if (crossfadeSecondsRef.current > maxCrossfadeSeconds) {
      const capped = Math.max(1, maxCrossfadeSeconds);
      crossfadeSecondsRef.current = capped;
      setCrossfadeSecondsState(capped);
      setStoredCrossfadeSeconds(capped);
    }
    if (!canUseHighQuality) {
      if (qualityModeRef.current !== 'saver') {
        qualityModeRef.current = 'saver';
        setQualityModeState('saver');
        setStoredAudioQualityMode('saver');
      }
      if (audioQualityRef.current !== 'saver') {
        audioQualityRef.current = 'saver';
        setAudioQualityState('saver');
        setStoredAudioQuality('saver');
      }
    }
  }, [canUseAutoMix, canUseHighQuality, maxCrossfadeSeconds]);

  // Silently preload ad MP3s into RAM Blob URLs for FREE users so ads start in 0ms
  useEffect(() => {
    if (!isFreePlanRef.current) return;
    const timer = window.setTimeout(() => {
      preloadAudioAds();
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [entitlement.plan, entitlement.hasAds, entitlement.has_ads]);

  // Cold-start / post-reload restore: prefetch URL & auto-resume if playback was active before reload
  // (with safe iOS NotAllowedError fallback so loading spinner NEVER gets stuck)
  useEffect(() => {
    const saved = initialPersisted.current;
    if (!saved) return;
    const savedTrack = saved.lastQueue[saved.lastIndex];
    if (!savedTrack?.videoID) return;

    let cancelled = false;
    let gestureResumeCleanup: (() => void) | null = null;

    // Never show a stuck spinner during background restore
    isBufferingRef.current = false;
    setIsLoading(false);
    setIsBuffering(false);

    const quality = audioQualityRef.current;
    const wantsAutoResume = Boolean(saved.wasPlayingBeforeSuspend);

    const attemptAutoResumeWithUrl = (streamUrl: string) => {
      if (cancelled) return;
      const audio = audioRef.current;
      // Do not overwrite if user has already started playing or switched tracks
      if (!audio || playRequestIdRef.current > 0) return;
      if (audio.getAttribute('src')) return;

      activeStreamModeRef.current = 'direct';
      audio.removeAttribute('crossorigin');
      audio.preload = 'auto';
      audio.src = streamUrl;
      if (saved.lastPosition > 0) {
        pendingSeekRef.current = saved.lastPosition;
        try {
          audio.currentTime = saved.lastPosition;
        } catch {
          // will apply on loadedmetadata/canplay
        }
      }

      if (!wantsAutoResume) {
        shouldPlayRef.current = false;
        setIsPlaying(false);
        return;
      }

      const tryPlayNow = () => {
        if (cancelled || playRequestIdRef.current > 0 || audioRef.current !== audio) return;
        shouldPlayRef.current = true;
        audio
          .play()
          .then(() => {
            if (cancelled) return;
            isBufferingRef.current = false;
            setIsBuffering(false);
            setIsLoading(false);
            setIsPlaying(true);
            syncMediaSessionMetadata(savedTrack);
            syncMediaSessionPlaybackState(true);
          })
          .catch((err) => {
            if (cancelled) return;
            // iOS Safari blocks autoplay without a user gesture -> clear spinner cleanly & resume on first tap
            shouldPlayRef.current = false;
            isBufferingRef.current = false;
            setIsBuffering(false);
            setIsLoading(false);
            setIsPlaying(false);
            syncMediaSessionPlaybackState(false);

            if (err?.name === 'NotAllowedError') {
              const resumeOnFirstTap = () => {
                gestureResumeCleanup?.();
                gestureResumeCleanup = null;
                if (cancelled || playRequestIdRef.current > 0 || audioRef.current !== audio) return;
                if (!audio.paused) return;
                shouldPlayRef.current = true;
                audio
                  .play()
                  .then(() => {
                    isBufferingRef.current = false;
                    setIsBuffering(false);
                    setIsLoading(false);
                    setIsPlaying(true);
                    syncMediaSessionMetadata(savedTrack);
                    syncMediaSessionPlaybackState(true);
                  })
                  .catch(() => {
                    shouldPlayRef.current = false;
                    setIsPlaying(false);
                    setIsLoading(false);
                    setIsBuffering(false);
                  });
              };
              window.addEventListener('pointerdown', resumeOnFirstTap, { once: true, passive: true });
              window.addEventListener('touchstart', resumeOnFirstTap, { once: true, passive: true });
              gestureResumeCleanup = () => {
                window.removeEventListener('pointerdown', resumeOnFirstTap);
                window.removeEventListener('touchstart', resumeOnFirstTap);
              };
            }
          });
      };

      // Wait until metadata/canplay is ready before auto-playing so it resumes smoothly without stutter
      if (audio.readyState >= 2) {
        tryPlayNow();
      } else {
        audio.addEventListener('canplay', tryPlayNow, { once: true });
        audio.load();
      }
    };

    const cached = getCachedDirectAudioInfo(savedTrack.videoID, quality);
    if (cached?.stream_url) {
      attemptAutoResumeWithUrl(cached.stream_url);
    } else {
      resolveDirectAudioStream(savedTrack.videoID, { quality })
        .then((info) => {
          if (info?.stream_url) {
            attemptAutoResumeWithUrl(info.stream_url);
          }
        })
        .catch(() => {});
    }

    // Also silently warm the next 2 tracks in the restored queue
    const nextIds = [
      saved.lastQueue[saved.lastIndex + 1]?.videoID,
      saved.lastQueue[saved.lastIndex + 2]?.videoID,
    ].filter((id): id is string => Boolean(id));
    if (nextIds.length > 0) {
      window.setTimeout(() => {
        void prefetchBatchDirectStreams(nextIds, quality);
      }, 1200);
    }

    return () => {
      cancelled = true;
      gestureResumeCleanup?.();
    };
  }, []);

  const updateSongsSinceLastAd = useCallback((next: number) => {
    const safe = Math.max(0, Math.floor(next));
    songsSinceLastAdRef.current = safe;
    setSongsSinceLastAdState(safe);
    setStoredSongsSinceLastAd(safe);
  }, []);

  const updateSkipsSinceLastAd = useCallback((next: number) => {
    const safe = Math.max(0, Math.floor(next));
    skipsSinceLastAdRef.current = safe;
    setStoredSkipsSinceLastAd(safe);
  }, []);

  const setSponsorBlockEnabled = useCallback(
    (enabled: boolean) => {
      if (enabled && !canUseAutoMixRef.current) {
        openUpgradeModal(
          'Tự bỏ qua đoạn không có nhạc (SponsorBlock) là tính năng dành cho BinMusic Pro. Nâng cấp Pro hoặc nhập License Key để mở khóa.'
        );
        return;
      }
      sponsorBlockEnabledRef.current = enabled;
      setSponsorBlockEnabledState(enabled);
      setStoredSponsorBlockEnabled(enabled);
      if (!enabled) {
        sponsorOutroAtRef.current = null;
        activeSponsorRawRef.current = [];
        activeSponsorTimelineRef.current = null;
        nextDeckSponsorRawRef.current = [];
        nextDeckSponsorTimelineRef.current = null;
        skippedSegmentIdsRef.current.clear();
      }
    },
    [openUpgradeModal]
  );

  // Persistent Dual-Deck HTMLAudioElements (deckA <-> deckB) for zero-stutter AutoMix/Crossfade handoff
  const deckARef = useRef<HTMLAudioElement | null>(null);
  const deckBRef = useRef<HTMLAudioElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const nextDeckRef = useRef<HTMLAudioElement | null>(null);
  const nextDeckVideoIdRef = useRef<string | null>(null);
  const nextDeckStartedRef = useRef(false);
  const nextDeckFadeDurationRef = useRef(0);
  const nextDeckFadeStartAtRef = useRef(0);
  const nextDeckTempoNudgeRef = useRef(1);
  const outroEnergyAvgRef = useRef(0);
  const outroEnergySamplesRef = useRef(0);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const nextGainNodeRef = useRef<GainNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const mediaSourceRef = useRef<MediaElementAudioSourceNode | null>(null);
  const nextMediaSourceRef = useRef<MediaElementAudioSourceNode | null>(null);
  const corsDisabledRef = useRef(false);
  const activeStreamModeRef = useRef<'offline' | 'direct' | 'proxy'>('direct');
  const nextDeckModeRef = useRef<'offline' | 'direct' | 'proxy'>('direct');
  const directFailedKeysRef = useRef<Set<string>>(new Set());
  const transitionModeRef = useRef<TransitionMode>(transitionMode);
  const crossfadeSecondsRef = useRef<number>(crossfadeSeconds);
  const crossfadeIncomingRef = useRef(false);
  const nextDeckFadeRafRef = useRef<number | null>(null);
  const tempoEaseUntilRef = useRef(0);
  const iosVolumeLockedRef = useRef<boolean>(isIOSHardwareVolumeLocked());

  transitionModeRef.current = transitionMode;
  crossfadeSecondsRef.current = crossfadeSeconds;

  const cancelFadeRaf = useCallback(() => {
    if (nextDeckFadeRafRef.current !== null) {
      window.cancelAnimationFrame(nextDeckFadeRafRef.current);
      nextDeckFadeRafRef.current = null;
    }
  }, []);

  const cancelMidSkipRaf = useCallback(() => {
    if (midSkipRafRef.current !== null) {
      window.cancelAnimationFrame(midSkipRafRef.current);
      midSkipRafRef.current = null;
    }
    isMidSkippingRef.current = false;
  }, []);

  const applyDeckGain = useCallback((which: 'active' | 'next', level: number) => {
    const clamped = Math.max(0.0, Math.min(1, level));
    const gainNode = which === 'active' ? gainNodeRef.current : nextGainNodeRef.current;
    const ctx = audioCtxRef.current;
    if (gainNode && ctx && ctx.state === 'running') {
      try {
        gainNode.gain.cancelScheduledValues(ctx.currentTime);
        gainNode.gain.setValueAtTime(clamped, ctx.currentTime);
      } catch {
        // fallback below
      }
    }
    const el = which === 'active' ? audioRef.current : nextDeckRef.current;
    if (el && !iosVolumeLockedRef.current) {
      try {
        el.volume = clamped;
      } catch {
        // iOS Safari hardware volume is read-only
      }
    }
  }, []);

  const applyOutputGain = useCallback(
    (level: number) => {
      applyDeckGain('active', level);
    },
    [applyDeckGain]
  );

  const stopAndResetNextDeck = useCallback(() => {
    cancelFadeRaf();
    isCrossfadingRef.current = false;
    nextDeckStartedRef.current = false;
    nextDeckVideoIdRef.current = null;
    nextDeckFadeDurationRef.current = 0;
    nextDeckFadeStartAtRef.current = 0;
    nextDeckTempoNudgeRef.current = 1;
    outroEnergyAvgRef.current = 0;
    outroEnergySamplesRef.current = 0;
    nextDeckSponsorAbortRef.current?.abort();
    nextDeckSponsorAbortRef.current = null;
    nextDeckSponsorRawRef.current = [];
    nextDeckSponsorTimelineRef.current = null;
    nextDeckPreSeekedRef.current = false;
    if (nextDeckRef.current) {
      releaseInactiveAudioDeck(nextDeckRef.current);
      applyDeckGain('next', 0);
    }
  }, [applyDeckGain, cancelFadeRaf]);

  /**
   * 120ms micro-fade down -> seek past mid-track non-music segment -> 120ms micro-fade up
   * Avoids harsh audio pop/stutter when skipping mid-track SponsorBlock segments.
   */
  const runMidSegmentMicroFade = useCallback(
    (audio: HTMLAudioElement, targetTime: number) => {
      cancelMidSkipRaf();
      isMidSkippingRef.current = true;
      const FADE_MS = 120;

      // On iOS without running Web Audio GainNode, volume is hardware-locked — seek directly
      const hasControllableGain =
        !iosVolumeLockedRef.current ||
        Boolean(gainNodeRef.current && audioCtxRef.current?.state === 'running');

      if (!hasControllableGain) {
        try {
          audio.currentTime = targetTime;
          savedTimeRef.current = targetTime;
          setCurrentTime(targetTime);
        } catch {
          // ignore seek error
        }
        isMidSkippingRef.current = false;
        return;
      }

      const fadeOutStart = performance.now();
      const stepDown = (now: number) => {
        if (!isMidSkippingRef.current || audioRef.current !== audio || isCrossfadingRef.current) {
          isMidSkippingRef.current = false;
          midSkipRafRef.current = null;
          return;
        }
        const p = Math.min(1, (now - fadeOutStart) / FADE_MS);
        applyDeckGain('active', Math.cos(p * Math.PI * 0.5));
        if (p < 1) {
          midSkipRafRef.current = window.requestAnimationFrame(stepDown);
          return;
        }

        // At volume 0: perform the seek cleanly
        try {
          audio.currentTime = targetTime;
          savedTimeRef.current = targetTime;
          setCurrentTime(targetTime);
        } catch {
          // ignore seek error
        }

        const fadeInStart = performance.now();
        const stepUp = (nowIn: number) => {
          if (!isMidSkippingRef.current || audioRef.current !== audio || isCrossfadingRef.current) {
            isMidSkippingRef.current = false;
            midSkipRafRef.current = null;
            return;
          }
          const pIn = Math.min(1, (nowIn - fadeInStart) / FADE_MS);
          applyDeckGain('active', Math.sin(pIn * Math.PI * 0.5));
          if (pIn < 1) {
            midSkipRafRef.current = window.requestAnimationFrame(stepUp);
          } else {
            applyDeckGain('active', 1);
            isMidSkippingRef.current = false;
            midSkipRafRef.current = null;
          }
        };
        midSkipRafRef.current = window.requestAnimationFrame(stepUp);
      };
      midSkipRafRef.current = window.requestAnimationFrame(stepDown);
    },
    [applyDeckGain, cancelMidSkipRaf]
  );

  const setTransitionMode = useCallback(
    (mode: TransitionMode) => {
      if (mode === 'automix' && !canUseAutoMixRef.current) {
        openUpgradeModal(
          'AutoMix DJ thông minh là tính năng BinMusic Pro. Nâng cấp Pro hoặc nhập License Key để mở khóa (bản Free hỗ trợ Đan xen tối đa 3 giây).'
        );
        return;
      }
      transitionModeRef.current = mode;
      setTransitionModeState(mode);
      setStoredTransitionMode(mode);
      if (mode === 'off') {
        crossfadeIncomingRef.current = false;
        stopAndResetNextDeck();
        applyOutputGain(1);
      }
    },
    [applyOutputGain, openUpgradeModal, stopAndResetNextDeck]
  );

  const cycleTransitionMode = useCallback(() => {
    const next = getNextTransitionMode(transitionModeRef.current);
    if (next === 'automix' && !canUseAutoMixRef.current) {
      openUpgradeModal(
        'AutoMix DJ là tính năng dành cho gói Pro. Bản Free hỗ trợ Đan xen cơ bản tối đa 3 giây.'
      );
      setTransitionMode('crossfade');
      return;
    }
    setTransitionMode(next);
  }, [openUpgradeModal, setTransitionMode]);

  const setCrossfadeSeconds = useCallback(
    (seconds: number) => {
      const limit = maxCrossfadeRef.current;
      const requested = clampCrossfadeSeconds(seconds);
      if (requested > limit) {
        openUpgradeModal(
          `Bản Free hỗ trợ Đan xen tối đa ${limit} giây. Nâng cấp BinMusic Pro để mở khóa Đan xen 1–12 giây & AutoMix DJ.`
        );
        const capped = Math.min(requested, limit);
        crossfadeSecondsRef.current = capped;
        setCrossfadeSecondsState(capped);
        setStoredCrossfadeSeconds(capped);
        return;
      }
      crossfadeSecondsRef.current = requested;
      setCrossfadeSecondsState(requested);
      setStoredCrossfadeSeconds(requested);
    },
    [openUpgradeModal]
  );

  if (!deckARef.current && typeof Audio !== 'undefined') {
    const createDeck = () => {
      const el = new Audio();
      // Default to metadata so idle standby deck never competes for iOS hardware decoder or bandwidth
      el.preload = 'metadata';
      // Do not set crossOrigin by default so direct googlevideo.com streams play on client IP without CORS block.
      // crossOrigin='anonymous' is only applied when falling back to same-origin proxy streams on desktop.
      el.setAttribute('playsinline', 'true');
      el.setAttribute('webkit-playsinline', 'true');
      return el;
    };
    deckARef.current = createDeck();
    deckBRef.current = createDeck();
    audioRef.current = deckARef.current;
    nextDeckRef.current = deckBRef.current;
  }

  const getAnalyserNode = useCallback((): AnalyserNode | null => {
    // CRITICAL FOR iOS / CarPlay & Direct Client-IP Streaming:
    // 1. Never attach AudioContext.createMediaElementSource on iOS (iOS suspends AudioContext on lock screen).
    // 2. Never attach createMediaElementSource while playing direct googlevideo.com URLs (missing CORS headers would mute audio).
    if (iosVolumeLockedRef.current || activeStreamModeRef.current !== 'proxy') return null;

    const deckA = deckARef.current;
    const deckB = deckBRef.current;
    if (!deckA || corsDisabledRef.current) return null;

    if (analyserRef.current && audioCtxRef.current) {
      if (audioCtxRef.current.state === 'suspended') {
        audioCtxRef.current.resume().catch(() => {});
      }
      return analyserRef.current;
    }

    try {
      const AudioCtxCtor =
        window.AudioContext ||
        (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtxCtor) return null;

      const ctx = new AudioCtxCtor();
      const gainA = ctx.createGain();
      gainA.gain.value = 1;
      const gainB = ctx.createGain();
      gainB.gain.value = 1;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.68;

      const sourceA = ctx.createMediaElementSource(deckA);
      sourceA.connect(gainA);
      gainA.connect(analyser);

      if (deckB) {
        const sourceB = ctx.createMediaElementSource(deckB);
        sourceB.connect(gainB);
        gainB.connect(analyser);
        nextMediaSourceRef.current = sourceB;
      }

      analyser.connect(ctx.destination);

      audioCtxRef.current = ctx;
      const aIsActive = audioRef.current === deckA;
      gainNodeRef.current = aIsActive ? gainA : gainB;
      nextGainNodeRef.current = aIsActive ? gainB : gainA;
      analyserRef.current = analyser;
      mediaSourceRef.current = sourceA;

      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }
      return analyser;
    } catch {
      return null;
    }
  }, []);

  // Mutable refs for event handlers so audio callbacks never read stale closures
  const queueRef = useRef<Track[]>(queue);
  const indexRef = useRef<number | null>(currentIndex);
  const shuffleRef = useRef(false);
  const repeatRef = useRef<RepeatMode>('off');
  const rateRef = useRef(1.0);
  const qualityModeRef = useRef<AudioQualityMode>(qualityMode);
  const audioQualityRef = useRef<AudioQuality>(audioQuality);
  const autoDowngradedRef = useRef(false);
  const smoothTracksSinceDowngradeRef = useRef(0);
  const autoDowngradeTimerRef = useRef<number | null>(null);
  const recentPlayedIdsRef = useRef<string[]>(getStoredRecentPlayedIds());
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
  const lastPausedAtRef = useRef<number>(0);
  const carplayResumeWatchdogRef = useRef<number | null>(null);
  const authoritativeDurationRef = useRef<number>(duration);
  const finishHandledRef = useRef(false);
  const errorGuardRef = useRef(new AudioErrorGuard());
  const historyRef = useRef<number[]>([]);
  const radioAbortRef = useRef<AbortController | null>(null);
  const activeStreamAbortRef = useRef<AbortController | null>(null);
  const activeSponsorAbortRef = useRef<AbortController | null>(null);
  const nextPrefetchTimerRef = useRef<number | null>(null);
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
    if (autoDowngradeTimerRef.current !== null) {
      window.clearTimeout(autoDowngradeTimerRef.current);
      autoDowngradeTimerRef.current = null;
    }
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
  qualityModeRef.current = qualityMode;
  audioQualityRef.current = audioQuality;

  const applyEffectiveQuality = useCallback((nextQuality: AudioQuality) => {
    audioQualityRef.current = nextQuality;
    setStoredAudioQuality(nextQuality);
    setAudioQualityState(nextQuality);
  }, []);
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

  const syncAdMediaSessionMetadata = useCallback((ad: AudioAd) => {
    if (!('mediaSession' in navigator)) return;
    const artworkSrc = ad.cover.startsWith('http')
      ? ad.cover
      : `${window.location.origin}${ad.cover.startsWith('/') ? ad.cover : `/${ad.cover}`}`;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: ad.title,
        artist: ad.subtitle,
        album: 'BinMusic',
        artwork: [
          { src: artworkSrc, sizes: '192x192', type: 'image/png' },
          { src: artworkSrc, sizes: '512x512', type: 'image/png' },
        ],
      });
    } catch {
      // ignore on unsupported browsers
    }
  }, []);

  const bindMediaSessionHandlers = useCallback(() => {
    if (!('mediaSession' in navigator)) return;
    const adLocked = isPlayingAdRef.current;
    const handlers: Array<[MediaSessionAction, MediaSessionActionHandler | null]> = [
      ['play', () => mediaActionsRef.current.resume()],
      ['pause', () => mediaActionsRef.current.pause()],
      ['previoustrack', adLocked ? null : () => mediaActionsRef.current.previousTrack()],
      ['nexttrack', adLocked ? null : () => mediaActionsRef.current.nextTrack(true)],
      [
        'seekto',
        adLocked
          ? null
          : (details) => {
              if (typeof details.seekTime === 'number') {
                mediaActionsRef.current.seek(details.seekTime);
              }
            },
      ],
      // Explicitly clear seekbackward/seekforward so iOS Lock Screen & CarPlay show Previous (⏮) and Next (⏭) instead of ±10s
      ['seekbackward', null],
      ['seekforward', null],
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
  // Prefetching next track (client localStorage + RAM cache after 6s of stable playback)
  // -------------------------------------------------------------------------

  const cancelScheduledPrefetch = useCallback(() => {
    if (nextPrefetchTimerRef.current !== null) {
      window.clearTimeout(nextPrefetchTimerRef.current);
      nextPrefetchTimerRef.current = null;
    }
  }, []);

  const prefetchUpcoming = useCallback(
    (list: Track[], activeIdx: number) => {
      cancelScheduledPrefetch();
      const upcomingYtIds: string[] = [];
      const upcomingSpotifyTracks: Array<{ index: number; track: Track }> = [];
      for (let offset = 1; offset <= 2; offset++) {
        const targetIdx = activeIdx + offset;
        const item = list[targetIdx];
        if (!item?.videoID) continue;
        if (
          item.videoID.startsWith('dz_track_') ||
          item.videoID.startsWith('sp_') ||
          item.needsResolve
        ) {
          upcomingSpotifyTracks.push({ index: targetIdx, track: item });
        } else if (!upcomingYtIds.includes(item.videoID)) {
          upcomingYtIds.push(item.videoID);
        }
      }
      if (!upcomingYtIds.length && !upcomingSpotifyTracks.length) return;
      const activeQuality = audioQualityRef.current;
      // Wait 5s of stable playback before prefetching the next 2 tracks (supports Spotify -> YouTube auto-resolve!)
      nextPrefetchTimerRef.current = window.setTimeout(() => {
        nextPrefetchTimerRef.current = null;
        if (!shouldPlayRef.current || isPlayingAdRef.current) return;
        if (upcomingYtIds.length) {
          void prefetchBatchDirectStreams(upcomingYtIds, activeQuality);
        }
        for (const { index: spIdx, track: spTrack } of upcomingSpotifyTracks) {
          resolveSpotifyTrackToYouTube(spTrack, activeQuality)
            .then((resolved) => {
              if (!resolved?.youtube_video_id) return;
              const ytId = resolved.youtube_video_id;
              const updatedQueue = [...queueRef.current];
              if (updatedQueue[spIdx] && updatedQueue[spIdx].videoID === spTrack.videoID) {
                updatedQueue[spIdx] = {
                  ...updatedQueue[spIdx],
                  videoID: ytId,
                  needsResolve: false,
                };
                queueRef.current = updatedQueue;
                setQueue(updatedQueue);
              }
            })
            .catch(() => {});
        }
      }, 5000);
    },
    [cancelScheduledPrefetch]
  );

  // -------------------------------------------------------------------------
  // Core Playback Engine
  // -------------------------------------------------------------------------

  const extendAutoplayIfNeeded = useCallback(
    (list: Track[], idx: number) => {
      // Always auto-append vibe-matched tracks when <= 3 tracks remain (unless Repeat One/All is active)
      if (repeatRef.current !== 'off' || fetchingRadioRef.current) {
        return;
      }
      const remaining = list.length - 1 - idx;
      if (remaining > 3 || list.length === 0) return;
      if (list.length === 1 && radioModeRef.current) return;

      const seed = list[list.length - 1];
      fetchingRadioRef.current = true;
      setIsFetchingRadio(true);

      const excludeSet = new Set<string>([
        ...list.map((t) => t.videoID),
        ...recentPlayedIdsRef.current,
      ]);

      fetchRadioTracks(seed, Array.from(excludeSet), 15)
        .then((related) => {
          if (!related.length) return;
          setQueue((prev) => {
            const existing = new Set([
              ...prev.map((t) => t.videoID),
              ...recentPlayedIdsRef.current,
            ]);
            const fresh = related.filter((t) => !existing.has(t.videoID)).map(detachTrack);
            if (!fresh.length) return prev;
            const updated = [...prev, ...fresh];
            queueRef.current = updated;
            persistPlaybackSnapshot();
            return updated;
          });
        })
        .catch(() => {})
        .finally(() => {
          fetchingRadioRef.current = false;
          setIsFetchingRadio(false);
        });
    },
    [persistPlaybackSnapshot]
  );

  const playTrackAt = useCallback(
    (
      idx: number,
      targetQueue?: Track[],
      forceCacheBust = false,
      resumeSeconds = 0,
      debounceMs = 0,
      skipAdCheck = false,
      userSkipped = false
    ) => {
      const activeQueue = targetQueue ?? queueRef.current;
      if (idx < 0 || idx >= activeQueue.length) return;

      // Immediately abort any in-flight stream / sponsorblock requests from previous track
      activeStreamAbortRef.current?.abort();
      activeStreamAbortRef.current = null;
      activeSponsorAbortRef.current?.abort();
      activeSponsorAbortRef.current = null;
      cancelScheduledPrefetch();

      // Count previous song (>30s listen) and rapid skips for FREE plan ad insertion
      if (
        !skipAdCheck &&
        !forceCacheBust &&
        resumeSeconds <= 0 &&
        !isPlayingAdRef.current
      ) {
        if (!songCountedForCurrentRef.current && savedTimeRef.current > 30) {
          songCountedForCurrentRef.current = true;
          updateSongsSinceLastAd(songsSinceLastAdRef.current + 1);
        }
        if (userSkipped && isFreePlanRef.current) {
          updateSkipsSinceLastAd(skipsSinceLastAdRef.current + 1);
        }
        console.debug(
          `[AdEngine] plan=${entitlementPlanRef.current}, hasAds=${isFreePlanRef.current}, songsSinceLastAd=${songsSinceLastAdRef.current}/${AD_FREQUENCY_SONGS}, skipsSinceLastAd=${skipsSinceLastAdRef.current}/${AD_SKIP_FREQUENCY}`
        );
      }

      // Spotify-style Audio Ad insertion for FREE plan after every AD_FREQUENCY_SONGS tracks or AD_SKIP_FREQUENCY skips
      if (
        !skipAdCheck &&
        !forceCacheBust &&
        resumeSeconds <= 0 &&
        isFreePlanRef.current &&
        !isPlayingAdRef.current &&
        (songsSinceLastAdRef.current >= AD_FREQUENCY_SONGS ||
          skipsSinceLastAdRef.current >= AD_SKIP_FREQUENCY)
      ) {
        const ad = pickRandomAudioAd(lastAdIdRef.current);
        lastAdIdRef.current = ad.id;
        pendingAfterAdRef.current = { idx, queue: activeQueue };
        updateSongsSinceLastAd(0);
        updateSkipsSinceLastAd(0);

        const reqId = ++playRequestIdRef.current;
        clearSkipDebounceTimer();
        clearStallAndRetryTimers();
        clearAdWatchdog();
        abortPendingPrefetches();
        stopAndResetNextDeck();

        isPlayingAdRef.current = true;
        currentAdRef.current = ad;
        setIsPlayingAd(true);
        setCurrentAd(ad);
        finishHandledRef.current = false;
        shouldPlayRef.current = true;
        savedTimeRef.current = 0;
        setCurrentTime(0);
        setDuration(0);
        authoritativeDurationRef.current = 0;
        indexRef.current = idx;
        setCurrentIndex(idx);
        isBufferingRef.current = true;
        setIsBuffering(true);
        setIsLoading(true);
        setErrorMessage(null);
        syncAdMediaSessionMetadata(ad);
        bindMediaSessionHandlers();

        // Leverage the 12-15s ad window to prefetch the upcoming pending track into client RAM + localStorage cache
        const pendingTrack = activeQueue[idx];
        const activeQuality = audioQualityRef.current;
        if (pendingTrack?.videoID) {
          resolveDirectAudioStream(pendingTrack.videoID, { quality: activeQuality }).catch(() => {});
          prefetchUpcomingQueueTracks(activeQueue, idx, activeQuality);
        }

        const audio = audioRef.current;
        if (activeBlobUrlRef.current) {
          URL.revokeObjectURL(activeBlobUrlRef.current);
          activeBlobUrlRef.current = null;
        }
        resetAudioElement(audio, 'auto');

        const fallbackToPendingTrack = () => {
          clearAdWatchdog();
          if (playRequestIdRef.current !== reqId || !isPlayingAdRef.current) return;
          isPlayingAdRef.current = false;
          currentAdRef.current = null;
          setIsPlayingAd(false);
          setCurrentAd(null);
          rampAfterAdRef.current = true;
          const pending = pendingAfterAdRef.current;
          pendingAfterAdRef.current = null;
          if (pending) {
            playTrackAt(pending.idx, pending.queue, false, 0, 0, true);
          } else {
            playTrackAt(idx, activeQueue, false, 0, 0, true);
          }
        };

        if (!audio) {
          fallbackToPendingTrack();
          return;
        }

        // Reuse the SAME <audio> element for iOS Safari lock-screen / CarPlay autoplay continuity
        const adPlaybackUrl = getAdPlaybackUrl(ad.src);
        activeStreamModeRef.current = 'proxy';
        audio.removeAttribute('crossorigin');
        audio.muted = false;
        audio.preload = 'auto';
        audio.playbackRate = 1.0;
        if (!iosVolumeLockedRef.current) {
          try {
            audio.volume = 0;
          } catch {
            // ignore
          }
        }
        audio.src = adPlaybackUrl;

        // 2-second safety watchdog: if ad fails to start playing within 2s, skip straight to pending track
        adPlayWatchdogRef.current = window.setTimeout(() => {
          adPlayWatchdogRef.current = null;
          if (playRequestIdRef.current !== reqId || !isPlayingAdRef.current) return;
          if (audio.paused || audio.readyState < 2 || audio.error) {
            fallbackToPendingTrack();
          }
        }, 2000);

        audio
          .play()
          .then(() => {
            if (playRequestIdRef.current !== reqId) return;
            clearAdWatchdog();
            rampAudioVolume(audio, 0, 1, 150);
            setIsPlaying(true);
            isBufferingRef.current = false;
            setIsBuffering(false);
            setIsLoading(false);
            syncAdMediaSessionMetadata(ad);
            bindMediaSessionHandlers();
            syncMediaSessionPlaybackState(true);
          })
          .catch((err) => {
            if (playRequestIdRef.current !== reqId) return;
            if (err?.name === 'AbortError') return;
            fallbackToPendingTrack();
          });
        return;
      }

      // Leaving ad mode if a track is explicitly started
      clearAdWatchdog();
      if (isPlayingAdRef.current) {
        isPlayingAdRef.current = false;
        currentAdRef.current = null;
        setIsPlayingAd(false);
        setCurrentAd(null);
        pendingAfterAdRef.current = null;
      }
      // Ensure ad MP3s are preloaded in background once a FREE user starts listening
      if (isFreePlanRef.current) {
        preloadAudioAds();
      }
      songCountedForCurrentRef.current = false;

      const track = activeQueue[idx];
      if (track?.videoID) {
        recentPlayedIdsRef.current = addStoredRecentPlayedId(track.videoID);
      }
      const reqId = ++playRequestIdRef.current;
      clearSkipDebounceTimer();
      clearStallAndRetryTimers();
      abortPendingPrefetches();

      finishHandledRef.current = false;
      shouldPlayRef.current = true;
      cancelMidSkipRaf();
      sponsorOutroAtRef.current = null;
      sponsorIntroSkippedRef.current = resumeSeconds > 0;
      activeSponsorRawRef.current = [];
      activeSponsorTimelineRef.current = null;
      skippedSegmentIdsRef.current.clear();

      if (!forceCacheBust && resumeSeconds <= 0) {
        errorGuardRef.current.reset();
        savedTimeRef.current = 0;
        setCurrentTime(0);
        setDuration(track.duration > 0 ? track.duration : 0);
        authoritativeDurationRef.current = track.duration > 0 ? track.duration : 0;

        // Auto mode: prioritize 48k fast-start on slow mobile networks; upgrade back to 128k when strong & stable
        if (qualityModeRef.current === 'auto') {
          const fastSaver = shouldUseFastStartSaverQuality('auto');
          const netRecommended = fastSaver ? 'saver' : detectNetworkQuality();
          if (netRecommended === 'saver' && audioQualityRef.current !== 'saver') {
            applyEffectiveQuality('saver');
          } else if (
            netRecommended === 'high' &&
            audioQualityRef.current === 'saver' &&
            (!autoDowngradedRef.current || smoothTracksSinceDowngradeRef.current >= 1)
          ) {
            autoDowngradedRef.current = false;
            smoothTracksSinceDowngradeRef.current = 0;
            applyEffectiveQuality('high');
          }
        }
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
      // Immediately release standby deck & abort old <audio> stream so iOS hardware decoder and 4G bandwidth are freed
      stopAndResetNextDeck();
      if (activeBlobUrlRef.current) {
        URL.revokeObjectURL(activeBlobUrlRef.current);
        activeBlobUrlRef.current = null;
      }
      resetAudioElement(audio, 'auto');

      const startAudioSrc = (src: string, mode: 'offline' | 'direct' | 'proxy') => {
        const isOfflineLocal = mode === 'offline';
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
        activeStreamModeRef.current = mode;
        pendingSeekRef.current = resumeSeconds > 0 ? resumeSeconds : null;
        if (mode === 'proxy' && !iosVolumeLockedRef.current && !corsDisabledRef.current) {
          audio.crossOrigin = 'anonymous';
        } else {
          audio.removeAttribute('crossorigin');
        }
        audio.muted = false;
        const shouldRampIn = rampAfterAdRef.current;
        rampAfterAdRef.current = false;
        if (shouldRampIn && !iosVolumeLockedRef.current) {
          try {
            audio.volume = 0;
          } catch {
            // ignore
          }
        } else if (!iosVolumeLockedRef.current) {
          audio.volume = 1.0;
        }
        audio.preload = 'auto';
        audio.src = src;
        audio.playbackRate = rateRef.current;
        if (mode === 'proxy') {
          // Initialize & resume Web Audio AnalyserNode only on CORS-enabled same-origin proxy streams
          getAnalyserNode();
          if (audioCtxRef.current?.state === 'suspended') {
            audioCtxRef.current.resume().catch(() => {});
          }
        }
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
            if (shouldRampIn) {
              rampAudioVolume(audio, 0, 1, 150);
            }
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
            // iOS Safari autoplay policy rejection -> immediately release loading spinner and wait for user tap
            if (err?.name === 'NotAllowedError') {
              shouldPlayRef.current = false;
              isBufferingRef.current = false;
              setIsBuffering(false);
              setIsLoading(false);
              setIsPlaying(false);
              syncMediaSessionPlaybackState(false);
              return;
            }
            if (mode === 'direct') {
              // Browser rejected direct stream (e.g. NotSupportedError / IP-bound 403) -> fallback to Mac mini proxy
              const streamKey = `${track.videoID}_${audioQualityRef.current}`;
              directFailedKeysRef.current.add(streamKey);
              invalidateDirectAudioCache(track.videoID, audioQualityRef.current);
              const proxyUrl = getAudioStreamProxyUrl(track.videoID, {
                retry: false,
                quality: audioQualityRef.current,
              });
              startAudioSrc(proxyUrl, 'proxy');
              return;
            }
            isBufferingRef.current = false;
            setIsBuffering(false);
            setIsLoading(false);
            setIsPlaying(false);
            syncMediaSessionPlaybackState(false);
          });
      };

      const startDirectOrProxyFallback = () => {
        const activeQuality = audioQualityRef.current;
        const streamKey = `${track.videoID}_${activeQuality}`;
        const mustUseProxy =
          directFailedKeysRef.current.has(streamKey) || Boolean(mediaSourceRef.current);

        if (mustUseProxy) {
          const proxyUrl = getAudioStreamProxyUrl(track.videoID, {
            retry: forceCacheBust,
            cacheBust: forceCacheBust ? Date.now() : undefined,
            quality: activeQuality,
          });
          startAudioSrc(proxyUrl, 'proxy');
          return;
        }

        // Synchronous 0ms fast-path when direct stream URL is already prefetched in RAM/localStorage
        // (essential for seamless ad -> next track handoff on iOS Safari lock screen)
        if (!forceCacheBust) {
          const cachedDirect = getCachedDirectAudioInfo(track.videoID, activeQuality);
          if (cachedDirect?.stream_url) {
            if (track.duration <= 0 && cachedDirect.duration > 0) {
              authoritativeDurationRef.current = cachedDirect.duration;
              setDuration(cachedDirect.duration);
            }
            startAudioSrc(cachedDirect.stream_url, 'direct');
            return;
          }
        }

        const streamController = new AbortController();
        activeStreamAbortRef.current = streamController;

        resolveDirectAudioStream(track.videoID, {
          quality: activeQuality,
          refresh: forceCacheBust,
          signal: streamController.signal,
        })
          .then((info) => {
            if (playRequestIdRef.current !== reqId || streamController.signal.aborted) return;
            if (info?.stream_url) {
              if (track.duration <= 0 && info.duration > 0) {
                authoritativeDurationRef.current = info.duration;
                setDuration(info.duration);
              }
              startAudioSrc(info.stream_url, 'direct');
              return;
            }
            directFailedKeysRef.current.add(streamKey);
            const proxyUrl = getAudioStreamProxyUrl(track.videoID, {
              retry: forceCacheBust,
              cacheBust: forceCacheBust ? Date.now() : undefined,
              quality: activeQuality,
            });
            startAudioSrc(proxyUrl, 'proxy');
          })
          .catch((err) => {
            if (
              playRequestIdRef.current !== reqId ||
              streamController.signal.aborted ||
              err?.name === 'AbortError'
            ) {
              return;
            }
            directFailedKeysRef.current.add(streamKey);
            const proxyUrl = getAudioStreamProxyUrl(track.videoID, {
              retry: forceCacheBust,
              cacheBust: forceCacheBust ? Date.now() : undefined,
              quality: activeQuality,
            });
            startAudioSrc(proxyUrl, 'proxy');
          });
      };

      const executeStreamLoad = () => {
        if (playRequestIdRef.current !== reqId) return;

        // If this is an unresolved Deezer (dz_track_...) or Spotify (sp_...) track, transparently map it to YouTube first
        if (
          track.videoID.startsWith('dz_track_') ||
          track.videoID.startsWith('sp_') ||
          track.needsResolve
        ) {
          const resolveController = new AbortController();
          activeStreamAbortRef.current = resolveController;
          resolveSpotifyTrackToYouTube(track, audioQualityRef.current, resolveController.signal)
            .then((resolved) => {
              if (playRequestIdRef.current !== reqId || resolveController.signal.aborted) return;
              if (!resolved?.youtube_video_id) {
                isBufferingRef.current = false;
                setIsBuffering(false);
                setIsLoading(false);
                setIsPlaying(false);
                setErrorMessage('Không tìm thấy bản phát phù hợp trên YouTube cho bài hát này.');
                return;
              }
              const ytId = resolved.youtube_video_id;
              const patchedTrack: Track = { ...track, videoID: ytId, needsResolve: false };
              const updatedQueue = [...queueRef.current];
              if (updatedQueue[idx] && updatedQueue[idx].videoID === track.videoID) {
                updatedQueue[idx] = patchedTrack;
                queueRef.current = updatedQueue;
                setQueue(updatedQueue);
              }
              // Re-dispatch immediately with resolved YouTube videoID (stream_url is already warmed in cache!)
              playTrackAt(idx, updatedQueue, forceCacheBust, resumeSeconds, 0, true);
            })
            .catch(() => {
              if (playRequestIdRef.current !== reqId) return;
              isBufferingRef.current = false;
              setIsBuffering(false);
              setIsLoading(false);
              setIsPlaying(false);
            });
          return;
        }

        if (!forceCacheBust && hasOfflineTrackSync(track.videoID)) {
          getOfflineBlobUrl(track.videoID)
            .then((blobUrl) => {
              if (playRequestIdRef.current !== reqId) {
                if (blobUrl) URL.revokeObjectURL(blobUrl);
                return;
              }
              if (blobUrl) {
                startAudioSrc(blobUrl, 'offline');
                return;
              }
              startDirectOrProxyFallback();
            })
            .catch(() => {
              startDirectOrProxyFallback();
            });
        } else {
          startDirectOrProxyFallback();
        }

        // Non-blocking SponsorBlock lookup AFTER stream load is dispatched (Pro-only, aborted on next skip)
        if (sponsorBlockEnabledRef.current && canUseAutoMixRef.current && track?.videoID) {
          const sponsorController = new AbortController();
          activeSponsorAbortRef.current = sponsorController;
          fetchSponsorBlockSegments(track.videoID, sponsorController.signal)
            .then((sb) => {
              if (
                playRequestIdRef.current !== reqId ||
                sponsorController.signal.aborted ||
                !sponsorBlockEnabledRef.current ||
                !canUseAutoMixRef.current
              ) {
                return;
              }
              activeSponsorRawRef.current = sb.segments || [];
              const curAudio = audioRef.current;
              const rawAudioDur =
                curAudio && Number.isFinite(curAudio.duration) && curAudio.duration > 0
                  ? curAudio.duration
                  : 0;
              const knownDur =
                authoritativeDurationRef.current > 1
                  ? authoritativeDurationRef.current
                  : rawAudioDur > 0
                    ? rawAudioDur
                    : track.duration || 0;
              const timeline = computeSponsorTimeline(sb.segments, knownDur);
              activeSponsorTimelineRef.current = timeline;

              if (timeline.hasOutroCut && timeline.effectiveEnd > 15) {
                sponsorOutroAtRef.current = timeline.effectiveEnd;
              } else if (sb.outroStartAt && sb.outroStartAt > 20) {
                sponsorOutroAtRef.current = sb.outroStartAt;
              }

              const startSeekTo = timeline.effectiveStart > 0 ? timeline.effectiveStart : 0;
              if (
                !sponsorIntroSkippedRef.current &&
                startSeekTo > 0 &&
                resumeSeconds <= 0 &&
                !isCrossfadingRef.current
              ) {
                sponsorIntroSkippedRef.current = true;
                if (curAudio && curAudio.readyState >= 1) {
                  if (curAudio.currentTime < startSeekTo - 0.5) {
                    try {
                      curAudio.currentTime = startSeekTo;
                      savedTimeRef.current = startSeekTo;
                      setCurrentTime(startSeekTo);
                    } catch {
                      pendingSeekRef.current = startSeekTo;
                    }
                  }
                } else {
                  pendingSeekRef.current = startSeekTo;
                }
              }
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
      cancelScheduledPrefetch,
      clearSkipDebounceTimer,
      clearStallAndRetryTimers,
      extendAutoplayIfNeeded,
      persistPlaybackSnapshot,
      syncMediaSessionMetadata,
      syncMediaSessionPlaybackState,
      syncMediaSessionPosition,
      updateSkipsSinceLastAd,
      updateSongsSinceLastAd,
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
      recordPickedTrack(detached);
      const nextQueue = [detached];
      queueRef.current = nextQueue;
      historyRef.current = [];
      radioModeRef.current = true;

      setQueue(nextQueue);
      setIsRadioMode(true);
      playTrackAt(0, nextQueue);

      setIsFetchingRadio(true);
      fetchingRadioRef.current = true;
      const excludeForRadio = Array.from(
        new Set([detached.videoID, ...recentPlayedIdsRef.current])
      );
      fetchRadioTracks(detached, excludeForRadio, 20)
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
      if (isPlayingAdRef.current) return;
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
      const limit = maxQueueLengthRef.current;
      if (limit !== null && queueRef.current.length >= limit) {
        openUpgradeModal(
          `Bản Free giới hạn tối đa ${limit} bài trong hàng chờ. Nâng cấp BinMusic Pro để mở khóa hàng chờ không giới hạn.`
        );
        return;
      }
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
    [openUpgradeModal, playTrackAt]
  );

  const appendToQueue = useCallback(
    (track: Track) => {
      const limit = maxQueueLengthRef.current;
      if (limit !== null && queueRef.current.length >= limit) {
        openUpgradeModal(
          `Bản Free giới hạn tối đa ${limit} bài trong hàng chờ. Nâng cấp BinMusic Pro để mở khóa hàng chờ không giới hạn.`
        );
        return;
      }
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
    [openUpgradeModal, playTrackAt]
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
      const curIdx = indexRef.current;
      const playingUid = curIdx !== null ? prev[curIdx]?.uid : undefined;
      const next = [...prev];
      const [moved] = next.splice(fromIndex, 1);
      next.splice(toIndex, 0, moved);
      queueRef.current = next;

      let resolvedIdx = curIdx;
      if (playingUid) {
        const found = next.findIndex((t) => t.uid === playingUid);
        if (found !== -1) resolvedIdx = found;
      } else if (curIdx !== null) {
        if (fromIndex === curIdx) {
          resolvedIdx = toIndex;
        } else if (fromIndex < curIdx && toIndex >= curIdx) {
          resolvedIdx = curIdx - 1;
        } else if (fromIndex > curIdx && toIndex <= curIdx) {
          resolvedIdx = curIdx + 1;
        }
      }

      if (resolvedIdx !== null && resolvedIdx !== curIdx) {
        indexRef.current = resolvedIdx;
        setCurrentIndex(resolvedIdx);
      }

      // Persist reordered queue immediately and prefetch updated upcoming tracks
      if (resolvedIdx !== null) {
        savePersistedPlaybackState({
          lastQueue: next,
          lastIndex: resolvedIdx,
          lastPosition: audioRef.current?.currentTime ?? savedTimeRef.current,
          wasPlayingBeforeSuspend: shouldPlayRef.current,
          updatedAt: Date.now(),
        });
        prefetchUpcomingQueueTracks(next, resolvedIdx, audioQualityRef.current);
      }
      return next;
    });
  }, []);

  const stopAndClear = useCallback(() => {
    clearSkipDebounceTimer();
    clearStallAndRetryTimers();
    clearAdWatchdog();
    cancelScheduledPrefetch();
    abortPendingPrefetches();
    activeStreamAbortRef.current?.abort();
    activeStreamAbortRef.current = null;
    activeSponsorAbortRef.current?.abort();
    activeSponsorAbortRef.current = null;
    radioAbortRef.current?.abort();
    shouldPlayRef.current = false;
    isPlayingAdRef.current = false;
    currentAdRef.current = null;
    pendingAfterAdRef.current = null;
    setIsPlayingAd(false);
    setCurrentAd(null);
    isBufferingRef.current = false;
    savedTimeRef.current = 0;
    pendingSeekRef.current = null;
    if (activeBlobUrlRef.current) {
      URL.revokeObjectURL(activeBlobUrlRef.current);
      activeBlobUrlRef.current = null;
    }
    resetAudioElement(audioRef.current);
    stopAndResetNextDeck();
    applyOutputGain(1);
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
    if ('mediaSession' in navigator) {
      try {
        navigator.mediaSession.metadata = null;
        navigator.mediaSession.playbackState = 'none';
      } catch {
        // ignore
      }
    }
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
    const pausedDurationMs = lastPausedAtRef.current > 0 ? Date.now() - lastPausedAtRef.current : 0;
    const isStaleAfterLongPark = pausedDurationMs > 10 * 60 * 1000 && !activeBlobUrlRef.current;
    const hasValidSrc =
      !isStaleAfterLongPark &&
      Boolean(audio.getAttribute('src')) &&
      !audio.error &&
      audio.networkState !== HTMLMediaElement.NETWORK_NO_SOURCE &&
      audio.readyState > 0;

    if (!hasValidSrc) {
      const resumeAt = savedTimeRef.current || audio.currentTime || 0;
      playTrackAt(idx, queueRef.current, isStaleAfterLongPark, resumeAt, 0);
      return;
    }

    getAnalyserNode();
    if (audioCtxRef.current?.state === 'suspended') {
      audioCtxRef.current.resume().catch(() => {});
    }

    const timeBeforePlay = Number.isFinite(audio.currentTime) ? audio.currentTime : savedTimeRef.current;
    if (carplayResumeWatchdogRef.current !== null) {
      window.clearTimeout(carplayResumeWatchdogRef.current);
      carplayResumeWatchdogRef.current = null;
    }

    audio
      .play()
      .then(() => {
        setIsPlaying(true);
        syncMediaSessionPlaybackState(true);
        persistPlaybackSnapshot(true);
        // CarPlay short-stop watchdog: if TCP socket died silently while parked, reload stream at saved position after 2.5s
        if (!activeBlobUrlRef.current) {
          carplayResumeWatchdogRef.current = window.setTimeout(() => {
            carplayResumeWatchdogRef.current = null;
            const curAudio = audioRef.current;
            if (!curAudio || !shouldPlayRef.current || curAudio.paused) return;
            const nowPos = Number.isFinite(curAudio.currentTime) ? curAudio.currentTime : 0;
            if (Math.abs(nowPos - timeBeforePlay) < 0.05 && indexRef.current !== null) {
              playTrackAt(indexRef.current, queueRef.current, true, timeBeforePlay, 0);
            }
          }, 2500);
        }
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
    clearAdWatchdog();
    cancelScheduledPrefetch();
    isBufferingRef.current = false;
    setIsBuffering(false);
    setIsLoading(false);
    if (audio) {
      audio.pause();
    }
    stopAndResetNextDeck();
    applyOutputGain(1);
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
      if (isPlayingAdRef.current) return;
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
      if (isPlayingAdRef.current) return;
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
          playTrackAt(pick, undefined, false, 0, skipDebounce, false, userInitiated);
          return;
        }
      }

      const nextIdx = (indexRef.current ?? -1) + 1;
      if (nextIdx < list.length) {
        playTrackAt(nextIdx, undefined, false, 0, skipDebounce, false, userInitiated);
      } else if (repeatRef.current === 'all') {
        playTrackAt(0, undefined, false, 0, skipDebounce, false, userInitiated);
      } else {
        // Always auto-append similar tracks when reaching end of queue
        const seed = list[list.length - 1];
        setIsLoading(true);
        setIsFetchingRadio(true);
        const excludeSet = new Set<string>([
          ...list.map((t) => t.videoID),
          ...recentPlayedIdsRef.current,
        ]);
        fetchRadioTracks(seed, Array.from(excludeSet), 15)
          .then((related) => {
            const existing = new Set([
              ...queueRef.current.map((t) => t.videoID),
              ...recentPlayedIdsRef.current,
            ]);
            const fresh = related.filter((t) => !existing.has(t.videoID)).map(detachTrack);
            if (fresh.length) {
              const startAt = queueRef.current.length;
              const updated = [...queueRef.current, ...fresh];
              queueRef.current = updated;
              setQueue(updated);
              playTrackAt(startAt, updated);
            } else if (userInitiated) {
              playTrackAt(0, undefined, false, 0, skipDebounce);
            } else {
              setIsLoading(false);
              pause();
              seek(0);
            }
          })
          .catch(() => {
            if (userInitiated) {
              playTrackAt(0, undefined, false, 0, skipDebounce);
            } else {
              setIsLoading(false);
              pause();
              seek(0);
            }
          })
          .finally(() => {
            setIsFetchingRadio(false);
          });
      }
    },
    [pause, playTrackAt, resume, seek]
  );

  const previousTrack = useCallback(() => {
    if (isPlayingAdRef.current) return;
    const list = queueRef.current;
    if (!list.length) return;
    if ((audioRef.current?.currentTime ?? 0) > 3.0 && skipDebounceTimerRef.current === null) {
      seek(0);
      return;
    }
    const last = historyRef.current.pop();
    if (last !== undefined && last >= 0 && last < list.length) {
      playTrackAt(last, undefined, false, 0, SKIP_DEBOUNCE_MS, false, true);
      return;
    }
    const prevIdx = (indexRef.current ?? 0) - 1;
    if (prevIdx >= 0) {
      playTrackAt(prevIdx, undefined, false, 0, SKIP_DEBOUNCE_MS, false, true);
    } else if (repeatRef.current === 'all') {
      playTrackAt(list.length - 1, undefined, false, 0, SKIP_DEBOUNCE_MS, false, true);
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

  const setQualityMode = useCallback(
    (mode: AudioQualityMode) => {
      if (!canUseHighQualityRef.current && mode !== 'saver') {
        openUpgradeModal(
          'Chất lượng âm thanh cao (HQ / Tự động) là tính năng dành cho BinMusic Pro. Bản Free sử dụng chất lượng tiêu chuẩn 4G (48k).'
        );
        return;
      }
      setStoredAudioQualityMode(mode);
      qualityModeRef.current = mode;
      setQualityModeState(mode);
      autoDowngradedRef.current = false;
      smoothTracksSinceDowngradeRef.current = 0;

      const nextEffective: AudioQuality = mode === 'auto' ? detectNetworkQuality() : mode;
      const changedEffective = nextEffective !== audioQualityRef.current;
      applyEffectiveQuality(nextEffective);

      if (audioCtxRef.current?.state === 'suspended') {
        audioCtxRef.current.resume().catch(() => {});
      }
      const idx = indexRef.current;
      const list = queueRef.current;
      if (idx !== null && list[idx]) {
        prefetchUpcomingQueueTracks(list, idx, nextEffective);
        if (changedEffective && !activeBlobUrlRef.current) {
          const resumeAt = audioRef.current?.currentTime ?? savedTimeRef.current;
          playTrackAt(idx, list, false, resumeAt, 0);
        }
      }
    },
    [applyEffectiveQuality, openUpgradeModal, playTrackAt]
  );

  const cycleQualityMode = useCallback(() => {
    if (!canUseHighQualityRef.current) {
      openUpgradeModal(
        'Chất lượng âm thanh cao (HQ / Tự động) là tính năng dành cho BinMusic Pro. Nâng cấp Pro hoặc nhập License Key để mở khóa.'
      );
      return;
    }
    const cur = qualityModeRef.current;
    const next: AudioQualityMode = cur === 'auto' ? 'high' : cur === 'high' ? 'saver' : 'auto';
    setQualityMode(next);
  }, [openUpgradeModal, setQualityMode]);

  const setAudioQuality = useCallback(
    (quality: AudioQuality) => {
      setQualityMode(quality);
    },
    [setQualityMode]
  );

  const toggleAudioQuality = useCallback(() => {
    cycleQualityMode();
  }, [cycleQualityMode]);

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
      syncMediaSessionPlaybackState(!audio.paused);
    }

    const handleTrackFinish = () => {
      if (finishHandledRef.current) return;
      finishHandledRef.current = true;

      // Audio Ad finished -> exit ad mode and play the prefetched pending next track seamlessly
      if (isPlayingAdRef.current) {
        clearAdWatchdog();
        isPlayingAdRef.current = false;
        currentAdRef.current = null;
        setIsPlayingAd(false);
        setCurrentAd(null);
        rampAfterAdRef.current = true;
        const pending = pendingAfterAdRef.current;
        pendingAfterAdRef.current = null;
        if (pending) {
          playTrackAt(pending.idx, pending.queue, false, 0, 0, true);
        } else if (indexRef.current !== null) {
          playTrackAt(indexRef.current, queueRef.current, false, 0, 0, true);
        }
        return;
      }

      if (!songCountedForCurrentRef.current) {
        songCountedForCurrentRef.current = true;
        updateSongsSinceLastAd(songsSinceLastAdRef.current + 1);
      }

      if (qualityModeRef.current === 'auto' && autoDowngradedRef.current) {
        smoothTracksSinceDowngradeRef.current += 1;
      }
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
      if (audioCtxRef.current?.state === 'suspended') {
        audioCtxRef.current.resume().catch(() => {});
      }
      const idx = indexRef.current;
      if (idx === null || !shouldPlayRef.current || activeBlobUrlRef.current) return;
      const track = queueRef.current[idx];
      if (!track) return;

      clearStallAndRetryTimers();
      const resumeAt = savedTimeRef.current || (Number.isFinite(audio.currentTime) ? audio.currentTime : 0);

      // Immediate zero-delay fallback from Direct client-IP stream to Mac mini Proxy if browser cannot play direct URL
      if (activeStreamModeRef.current === 'direct') {
        const streamKey = `${track.videoID}_${audioQualityRef.current}`;
        directFailedKeysRef.current.add(streamKey);
        invalidateDirectAudioCache(track.videoID, audioQualityRef.current);
        playTrackAt(idx, undefined, false, resumeAt, 0);
        return;
      }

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
        // If CORS caused a media load error on attempt 1, drop crossOrigin automatically so audio never goes silent
        if (attempt === 1 && audio.error && audio.crossOrigin === 'anonymous' && !mediaSourceRef.current) {
          corsDisabledRef.current = true;
          audio.removeAttribute('crossorigin');
        }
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

      // Auto mode: if stalling > 3.5s on 128k, downgrade to 48k immediately at savedTime
      if (
        qualityModeRef.current === 'auto' &&
        audioQualityRef.current === 'high' &&
        shouldPlayRef.current &&
        !activeBlobUrlRef.current &&
        autoDowngradeTimerRef.current === null
      ) {
        autoDowngradeTimerRef.current = window.setTimeout(() => {
          autoDowngradeTimerRef.current = null;
          if (audioCtxRef.current?.state === 'suspended') {
        audioCtxRef.current.resume().catch(() => {});
      }
      const idx = indexRef.current;
          if (
            idx !== null &&
            isBufferingRef.current &&
            shouldPlayRef.current &&
            qualityModeRef.current === 'auto' &&
            audioQualityRef.current === 'high' &&
            !activeBlobUrlRef.current
          ) {
            clearStallAndRetryTimers();
            autoDowngradedRef.current = true;
            smoothTracksSinceDowngradeRef.current = 0;
            applyEffectiveQuality('saver');
            const resumeAt =
              savedTimeRef.current || (Number.isFinite(audio.currentTime) ? audio.currentTime : 0);
            prefetchUpcomingQueueTracks(queueRef.current, idx, 'saver');
            playTrackAt(idx, undefined, false, resumeAt, 0);
          }
        }, AUTO_DOWNGRADE_STALL_MS);
      }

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

        if (isPlayingAdRef.current) {
          if (Number.isFinite(audio.duration) && audio.duration > 0) {
            setDuration(audio.duration);
          }
          return;
        }

        if (Date.now() - lastPersistStampRef.current >= PERSIST_INTERVAL_MS) {
          persistPlaybackSnapshot(true);
        }

        // Guard against overshooting authoritative duration + AutoMix/Crossfade synced to SponsorBlock effectiveStart/effectiveEnd
        const authDur = authoritativeDurationRef.current;
        const rawDur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
        const baseDur = authDur > 1 && (rawDur <= 0 || rawDur > authDur + 5) ? authDur : rawDur;
        const isSponsorProActive = sponsorBlockEnabledRef.current && canUseAutoMixRef.current;
        const activeTimeline = isSponsorProActive ? activeSponsorTimelineRef.current : null;

        // 1. Mid-track SponsorBlock micro-fade skip (strictly disabled while crossfading!)
        if (
          isSponsorProActive &&
          !isCrossfadingRef.current &&
          !nextDeckStartedRef.current &&
          !isMidSkippingRef.current &&
          activeTimeline &&
          activeTimeline.midSegments.length > 0
        ) {
          for (const seg of activeTimeline.midSegments) {
            if (
              t >= seg.start &&
              t < seg.end - 0.5 &&
              !skippedSegmentIdsRef.current.has(seg.id)
            ) {
              skippedSegmentIdsRef.current.add(seg.id);
              runMidSegmentMicroFade(audio, seg.end);
              return;
            }
          }
        }

        const sbOutro =
          isSponsorProActive && activeTimeline?.hasOutroCut && activeTimeline.effectiveEnd > 15
            ? activeTimeline.effectiveEnd
            : isSponsorProActive &&
                sponsorOutroAtRef.current !== null &&
                sponsorOutroAtRef.current > 20 &&
                (baseDur <= 0 || sponsorOutroAtRef.current < baseDur - 1.5)
              ? sponsorOutroAtRef.current
              : null;
        const effectiveEnd = sbOutro !== null ? sbOutro : baseDur;
        const mode = transitionModeRef.current;
        const cfSec = clampCrossfadeSeconds(crossfadeSecondsRef.current);
        const curIdx = indexRef.current;
        const curQueue = queueRef.current;
        const upcomingTrack =
          curIdx !== null && curIdx + 1 < curQueue.length ? curQueue[curIdx + 1] : null;

        // Smoothly ease DJ playbackRate back to user's target playbackRate over first 3s of incoming track
        if (tempoEaseUntilRef.current > 0) {
          const nowMs = Date.now();
          if (nowMs >= tempoEaseUntilRef.current) {
            tempoEaseUntilRef.current = 0;
            audio.playbackRate = rateRef.current;
          } else {
            const leftRatio = (tempoEaseUntilRef.current - nowMs) / 3000;
            const startNudge = nextDeckTempoNudgeRef.current;
            const blended = rateRef.current * (1 + (startNudge - 1) * leftRatio);
            audio.playbackRate = Math.max(0.95, Math.min(1.05, blended));
          }
        }

        // Pause AutoMix/Crossfade at the ad boundary so music never overlaps the ad voiceover
        const nextTransitionIsAd =
          isFreePlanRef.current &&
          (songsSinceLastAdRef.current + (songCountedForCurrentRef.current ? 0 : 1) >=
            AD_FREQUENCY_SONGS ||
            skipsSinceLastAdRef.current >= AD_SKIP_FREQUENCY);

        if (
          mode !== 'off' &&
          !nextTransitionIsAd &&
          repeatRef.current !== 'one' &&
          upcomingTrack &&
          effectiveEnd > 16
        ) {
          const remaining = effectiveEnd - t;

          // Step A: Pre-buffer & pre-seek Deck B (~12s before effectiveEnd) with stream + SponsorBlock effectiveStart
          if (remaining <= 12.5 && remaining > 1.2 && nextDeckVideoIdRef.current !== upcomingTrack.videoID) {
            nextDeckVideoIdRef.current = upcomingTrack.videoID;
            nextDeckPreSeekedRef.current = false;
            nextDeckSponsorRawRef.current = [];
            nextDeckSponsorTimelineRef.current = null;
            nextDeckSponsorAbortRef.current?.abort();
            const nextSbController = new AbortController();
            nextDeckSponsorAbortRef.current = nextSbController;

            prefetchUpcomingQueueTracks(curQueue, curIdx!, audioQualityRef.current);
            if (!iosVolumeLockedRef.current && nextDeckRef.current) {
              const deck = nextDeckRef.current;
              const upcomingId = upcomingTrack.videoID;
              const upcomingDur = upcomingTrack.duration || 0;
              const upcomingQuality = audioQualityRef.current;
              const upcomingKey = `${upcomingId}_${upcomingQuality}`;

              const applyNextPreSeekIfReady = () => {
                if (nextDeckVideoIdRef.current !== upcomingId || nextDeckRef.current !== deck) return;
                if (nextDeckStartedRef.current) return;
                const rawSegs = nextDeckSponsorRawRef.current;
                const deckDur =
                  Number.isFinite(deck.duration) && deck.duration > 0 ? deck.duration : upcomingDur;
                const computed = computeSponsorTimeline(rawSegs, deckDur);
                nextDeckSponsorTimelineRef.current = computed;
                const targetStart = isSponsorProActive ? computed.effectiveStart : 0;
                if (deck.readyState >= 1) {
                  try {
                    if (Math.abs(deck.currentTime - targetStart) > 0.25) {
                      deck.currentTime = targetStart;
                    }
                    nextDeckPreSeekedRef.current = true;
                  } catch {
                    // will retry on play
                  }
                }
              };

              const loadNextDeckSrc = (src: string, streamMode: 'direct' | 'proxy') => {
                if (nextDeckVideoIdRef.current !== upcomingId || nextDeckRef.current !== deck) return;
                try {
                  deck.pause();
                  applyDeckGain('next', 0);
                  nextDeckModeRef.current = streamMode;
                  deck.preload = 'auto';
                  if (streamMode === 'proxy' && !corsDisabledRef.current) {
                    deck.crossOrigin = 'anonymous';
                  } else {
                    deck.removeAttribute('crossorigin');
                  }
                  const onNextReady = () => {
                    applyNextPreSeekIfReady();
                  };
                  deck.addEventListener('loadedmetadata', onNextReady, { once: true });
                  deck.src = src;
                  deck.load();
                } catch {
                  // ignore preload errors
                }
              };

              // Parallel: fetch next track's SponsorBlock timeline (Pro-only) so Deck B is pre-seeked past intro
              if (isSponsorProActive) {
                fetchSponsorBlockSegments(upcomingId, nextSbController.signal)
                  .then((sb) => {
                    if (
                      nextDeckVideoIdRef.current !== upcomingId ||
                      nextSbController.signal.aborted
                    ) {
                      return;
                    }
                    nextDeckSponsorRawRef.current = sb.segments || [];
                    applyNextPreSeekIfReady();
                  })
                  .catch(() => {});
              }

              if (directFailedKeysRef.current.has(upcomingKey) || Boolean(mediaSourceRef.current)) {
                loadNextDeckSrc(getAudioStreamProxyUrl(upcomingId, { quality: upcomingQuality }), 'proxy');
              } else {
                resolveDirectAudioStream(upcomingId, { quality: upcomingQuality })
                  .then((info) => {
                    if (info?.stream_url) {
                      loadNextDeckSrc(info.stream_url, 'direct');
                    } else {
                      loadNextDeckSrc(getAudioStreamProxyUrl(upcomingId, { quality: upcomingQuality }), 'proxy');
                    }
                  })
                  .catch(() => {
                    loadNextDeckSrc(getAudioStreamProxyUrl(upcomingId, { quality: upcomingQuality }), 'proxy');
                  });
              }
            }
          }

          // Step B: iOS Safari / CarPlay safety (native AVPlayer background & lock-screen audio)
          if (iosVolumeLockedRef.current) {
            if (remaining <= 0.25 && !audio.paused) {
              stopAndResetNextDeck();
              handleTrackFinish();
              return;
            }
          } else {
            // Desktop / Android: Full 60fps Dual-Deck AutoMix or Crossfade anchored to effectiveEnd
            let shouldStartBlend = false;
            let blendDuration = cfSec;

            if (mode === 'automix') {
              if (remaining <= 12 && analyserRef.current) {
                const bins = new Uint8Array(analyserRef.current.frequencyBinCount);
                analyserRef.current.getByteFrequencyData(bins);
                let sum = 0;
                const count = Math.min(48, bins.length);
                for (let i = 1; i < count; i++) sum += bins[i];
                const energy = count > 1 ? sum / ((count - 1) * 255) : 0;
                outroEnergySamplesRef.current += 1;
                outroEnergyAvgRef.current =
                  outroEnergySamplesRef.current === 1
                    ? energy
                    : outroEnergyAvgRef.current * 0.88 + energy * 0.12;

                const isOutroDip =
                  outroEnergySamplesRef.current >= 4 &&
                  outroEnergyAvgRef.current > 0.05 &&
                  energy < outroEnergyAvgRef.current * 0.48;

                if (remaining <= 7 && remaining >= 3 && isOutroDip) {
                  shouldStartBlend = true;
                  blendDuration = Math.max(3, Math.min(7, remaining));
                }
              }
              const defaultAutoMixSec = effectiveEnd > 210 ? 6 : effectiveEnd > 120 ? 4.5 : 3;
              if (!shouldStartBlend && remaining <= defaultAutoMixSec) {
                shouldStartBlend = true;
                blendDuration = defaultAutoMixSec;
              }
            } else if (mode === 'crossfade') {
              const safeCf = Math.min(cfSec, Math.max(1, effectiveEnd - 6));
              if (remaining <= safeCf) {
                shouldStartBlend = true;
                blendDuration = safeCf;
              }
            }

            // Wait until Deck B is buffered (readyState >= 3) so starting it has 0ms stutter
            if (
              shouldStartBlend &&
              !nextDeckStartedRef.current &&
              nextDeckRef.current &&
              nextDeckRef.current.readyState >= 3
            ) {
              cancelMidSkipRaf();
              isCrossfadingRef.current = true;
              nextDeckStartedRef.current = true;
              const fadeMs = Math.max(800, Math.min(blendDuration, Math.max(0.8, remaining - 0.1)) * 1000);
              nextDeckFadeDurationRef.current = fadeMs / 1000;
              nextDeckFadeStartAtRef.current = performance.now();
              const deck = nextDeckRef.current;
              const djNudge = mode === 'automix' ? 1.02 : 1.0;
              nextDeckTempoNudgeRef.current = djNudge;
              const capturedIdx = curIdx;
              const capturedQueue = curQueue;
              const capturedAutoMix = mode === 'automix';

              try {
                // Respect pre-seeked effectiveStart on Deck B instead of resetting to 0!
                const targetStart =
                  isSponsorProActive && nextDeckSponsorTimelineRef.current
                    ? nextDeckSponsorTimelineRef.current.effectiveStart
                    : 0;
                if (!nextDeckPreSeekedRef.current && Math.abs(deck.currentTime - targetStart) > 0.35) {
                  deck.currentTime = targetStart;
                }
                applyDeckGain('next', 0);
                deck.playbackRate = rateRef.current * djNudge;
                void deck.play().catch(() => {});
              } catch {
                // fallback if deck play blocked
              }

              // Smooth 60fps equal-power volume ramp via requestAnimationFrame + GainNode/volume
              cancelFadeRaf();
              const runFadeFrame = (now: number) => {
                if (!nextDeckStartedRef.current || !nextDeckRef.current || !audioRef.current) return;
                const elapsed = now - nextDeckFadeStartAtRef.current;
                const progress = Math.max(0, Math.min(1, elapsed / fadeMs));
                const outVol = Math.cos(progress * Math.PI * 0.5);
                const inVol = Math.sin(progress * Math.PI * 0.5);
                applyDeckGain('active', outVol);
                applyDeckGain('next', inVol);

                if (progress >= 1) {
                  nextDeckFadeRafRef.current = null;
                  const oldDeck = audioRef.current;
                  const newDeck = nextDeckRef.current;
                  const nextIdx =
                    capturedIdx !== null && capturedIdx + 1 < capturedQueue.length
                      ? capturedIdx + 1
                      : null;

                  if (nextIdx !== null && !newDeck.paused && newDeck.readyState >= 2) {
                    resetAudioElement(oldDeck);
                    audioRef.current = newDeck;
                    nextDeckRef.current = oldDeck;
                    activeStreamModeRef.current = nextDeckModeRef.current;
                    const oldGain = gainNodeRef.current;
                    gainNodeRef.current = nextGainNodeRef.current;
                    nextGainNodeRef.current = oldGain;

                    // Transfer precomputed SponsorBlock timeline from Deck B -> Active Deck
                    const promotedTrack = capturedQueue[nextIdx];
                    const newDur =
                      promotedTrack.duration > 0
                        ? promotedTrack.duration
                        : Number.isFinite(newDeck.duration) && newDeck.duration > 0
                          ? newDeck.duration
                          : 0;
                    activeSponsorRawRef.current = nextDeckSponsorRawRef.current;
                    const promotedTimeline =
                      activeSponsorRawRef.current.length > 0
                        ? computeSponsorTimeline(activeSponsorRawRef.current, newDur)
                        : nextDeckSponsorTimelineRef.current;
                    activeSponsorTimelineRef.current = promotedTimeline;
                    sponsorOutroAtRef.current =
                      promotedTimeline?.hasOutroCut && promotedTimeline.effectiveEnd > 15
                        ? promotedTimeline.effectiveEnd
                        : null;
                    sponsorIntroSkippedRef.current = true;
                    skippedSegmentIdsRef.current.clear();

                    nextDeckSponsorRawRef.current = [];
                    nextDeckSponsorTimelineRef.current = null;
                    nextDeckPreSeekedRef.current = false;
                    isCrossfadingRef.current = false;
                    nextDeckStartedRef.current = false;
                    nextDeckVideoIdRef.current = null;
                    nextDeckFadeDurationRef.current = 0;
                    nextDeckFadeStartAtRef.current = 0;
                    outroEnergyAvgRef.current = 0;
                    outroEnergySamplesRef.current = 0;
                    finishHandledRef.current = false;
                    applyDeckGain('active', 1);
                    applyDeckGain('next', 0);
                    if (capturedAutoMix) {
                      tempoEaseUntilRef.current = Date.now() + 3000;
                    } else {
                      newDeck.playbackRate = rateRef.current;
                    }

                    indexRef.current = nextIdx;
                    setCurrentIndex(nextIdx);
                    savedTimeRef.current = newDeck.currentTime || 0;
                    setCurrentTime(savedTimeRef.current);
                    authoritativeDurationRef.current =
                      promotedTrack.duration > 0 ? promotedTrack.duration : 0;
                    setDuration(newDur);
                    setIsPlaying(true);
                    setIsLoading(false);
                    setIsBuffering(false);
                    isBufferingRef.current = false;
                    syncMediaSessionMetadata(promotedTrack);
                    syncMediaSessionPlaybackState(true);
                    syncMediaSessionPosition(savedTimeRef.current, newDur, newDeck.playbackRate);
                    recordPickedTrack(promotedTrack);
                    prefetchUpcoming(capturedQueue, nextIdx);
                    persistPlaybackSnapshot(true);
                    setDeckEpoch((ep) => ep + 1);
                    return;
                  }

                  stopAndResetNextDeck();
                  applyDeckGain('active', 1);
                  handleTrackFinish();
                  return;
                }

                nextDeckFadeRafRef.current = window.requestAnimationFrame(runFadeFrame);
              };
              nextDeckFadeRafRef.current = window.requestAnimationFrame(runFadeFrame);
            } else if (!nextDeckStartedRef.current && !isMidSkippingRef.current) {
              applyDeckGain('active', 1);
            }
          }
        } else {
          if (nextDeckStartedRef.current) {
            stopAndResetNextDeck();
          }
          if (!isMidSkippingRef.current) {
            applyOutputGain(1);
          }
        }

        // Never allow SponsorBlock outro cut to abort an active crossfade!
        if (!isCrossfadingRef.current && !nextDeckStartedRef.current) {
          if (
            ((authDur > 1 && t >= authDur - 0.35) || (sbOutro !== null && t >= sbOutro - 0.3)) &&
            !audio.paused
          ) {
            stopAndResetNextDeck();
            handleTrackFinish();
            return;
          }
        }
      }

      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        const authDur = authoritativeDurationRef.current;
        const resolved = authDur > 1 && audio.duration > authDur + 5 ? authDur : audio.duration;
        setDuration(resolved);
        // Recompute SponsorBlock effectiveEnd with exact resolved audio duration
        if (
          sponsorBlockEnabledRef.current &&
          canUseAutoMixRef.current &&
          activeSponsorRawRef.current.length > 0
        ) {
          const recomputed = computeSponsorTimeline(activeSponsorRawRef.current, resolved);
          activeSponsorTimelineRef.current = recomputed;
          if (recomputed.hasOutroCut && recomputed.effectiveEnd > 15) {
            sponsorOutroAtRef.current = recomputed.effectiveEnd;
          }
        }
        syncMediaSessionPosition(audio.currentTime, resolved, rateRef.current);
      }
    };

    const onLoadedMetadata = () => {
      if (audioCtxRef.current?.state === 'suspended') {
        audioCtxRef.current.resume().catch(() => {});
      }
      const idx = indexRef.current;
      if (isPlayingAdRef.current && currentAdRef.current) {
        syncAdMediaSessionMetadata(currentAdRef.current);
      } else if (idx !== null && queueRef.current[idx]) {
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
        // Recompute SponsorBlock effectiveEnd with exact resolved audio duration
        if (
          sponsorBlockEnabledRef.current &&
          canUseAutoMixRef.current &&
          activeSponsorRawRef.current.length > 0
        ) {
          const recomputed = computeSponsorTimeline(activeSponsorRawRef.current, resolved);
          activeSponsorTimelineRef.current = recomputed;
          if (recomputed.hasOutroCut && recomputed.effectiveEnd > 15) {
            sponsorOutroAtRef.current = recomputed.effectiveEnd;
          }
        }
        syncMediaSessionPosition(
          audio.currentTime,
          resolved,
          isBufferingRef.current ? 0 : rateRef.current
        );
      }
    };

    const onPlaying = () => {
      clearStallAndRetryTimers();
      clearAdWatchdog();
      errorGuardRef.current.reset();
      isBufferingRef.current = false;
      setIsBuffering(false);
      setIsPlaying(true);
      setIsLoading(false);
      if (audioCtxRef.current?.state === 'suspended') {
        audioCtxRef.current.resume().catch(() => {});
      }
      const idx = indexRef.current;
      if (isPlayingAdRef.current && currentAdRef.current) {
        syncAdMediaSessionMetadata(currentAdRef.current);
      } else if (idx !== null && queueRef.current[idx]) {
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
      lastPausedAtRef.current = Date.now();
      if (carplayResumeWatchdogRef.current !== null) {
        window.clearTimeout(carplayResumeWatchdogRef.current);
        carplayResumeWatchdogRef.current = null;
      }
      isBufferingRef.current = false;
      setIsBuffering(false);
      setIsLoading(false);
      setIsPlaying(false);
      syncMediaSessionPlaybackState(false);
      // If paused externally by CarPlay / Bluetooth disconnect while user was playing, persist exact position immediately
      if (shouldPlayRef.current) {
        if (Number.isFinite(audio.currentTime) && audio.currentTime > 0) {
          savedTimeRef.current = audio.currentTime;
        }
        persistPlaybackSnapshot(true);
      }
    };

    const onLoadStart = () => {
      if (!audio.getAttribute('src') || !shouldPlayRef.current) return;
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
        audio.play().catch((err) => {
          if (err?.name === 'NotAllowedError') {
            shouldPlayRef.current = false;
            isBufferingRef.current = false;
            setIsBuffering(false);
            setIsLoading(false);
            setIsPlaying(false);
            syncMediaSessionPlaybackState(false);
          }
        });
      }
    };
    const onEnded = () => {
      isBufferingRef.current = false;
      setIsBuffering(false);
      setIsLoading(false);
      handleTrackFinish();
    };

    const onAbort = () => {
      if (!shouldPlayRef.current || !audio.getAttribute('src')) {
        isBufferingRef.current = false;
        setIsBuffering(false);
        setIsLoading(false);
      }
    };

    const onError = () => {
      // Ignore errors triggered while intentionally clearing <audio src>
      if (!audio.getAttribute('src')) {
        isBufferingRef.current = false;
        setIsBuffering(false);
        setIsLoading(false);
        return;
      }
      // Safe fallback: if an audio ad fails to load, skip immediately into the pending track
      if (isPlayingAdRef.current) {
        clearAdWatchdog();
        isPlayingAdRef.current = false;
        currentAdRef.current = null;
        setIsPlayingAd(false);
        setCurrentAd(null);
        rampAfterAdRef.current = true;
        const pending = pendingAfterAdRef.current;
        pendingAfterAdRef.current = null;
        if (pending) {
          playTrackAt(pending.idx, pending.queue, false, 0, 0, true);
        }
        return;
      }
      if (!shouldPlayRef.current) {
        isBufferingRef.current = false;
        setIsBuffering(false);
        setIsLoading(false);
        setIsPlaying(false);
        return;
      }
      scheduleNetworkRetry();
    };

    // Auto-recover & adapt quality when network changes or 4G/Wi-Fi returns
    const handleNetworkRecovered = () => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      if (audioCtxRef.current?.state === 'suspended') {
        audioCtxRef.current.resume().catch(() => {});
      }
      const idx = indexRef.current;

      // Adaptive quality update on connection change
      if (qualityModeRef.current === 'auto') {
        const recommended = detectNetworkQuality();
        if (recommended === 'saver' && audioQualityRef.current === 'high') {
          applyEffectiveQuality('saver');
          if (idx !== null) {
            prefetchUpcomingQueueTracks(queueRef.current, idx, 'saver');
            if (shouldPlayRef.current && isBufferingRef.current && !activeBlobUrlRef.current) {
              clearStallAndRetryTimers();
              const resumeAt =
                savedTimeRef.current || (Number.isFinite(audio.currentTime) ? audio.currentTime : 0);
              playTrackAt(idx, undefined, false, resumeAt, 0);
              return;
            }
          }
        } else if (recommended === 'high' && audioQualityRef.current === 'saver') {
          // Network is strong again: allow next track to smoothly upgrade back to 128k
          autoDowngradedRef.current = false;
          smoothTracksSinceDowngradeRef.current = 1;
          if (idx !== null) {
            prefetchUpcomingQueueTracks(queueRef.current, idx, 'high');
          }
        }
      }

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
      if (audioCtxRef.current?.state === 'suspended') {
        audioCtxRef.current.resume().catch(() => {});
      }
      const idx = indexRef.current;
      if (idx !== null && queueRef.current[idx]) {
        syncMediaSessionMetadata(queueRef.current[idx]);
      }
      // Only auto-resume on wake if the user actively initiated playback in this session
      // (never auto-play on cold reload without user gesture, which triggers iOS NotAllowedError)
      if (shouldPlayRef.current && (audio.paused || !audio.getAttribute('src') || audio.error || audio.readyState === 0)) {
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
    audio.addEventListener('abort', onAbort);

    window.addEventListener('online', handleNetworkRecovered);
    window.addEventListener('pagehide', handlePageSuspend);
    window.addEventListener('pageshow', handlePageWake);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    const netConn = getNetworkConnection();
    netConn?.addEventListener?.('change', handleNetworkRecovered);

    const unlockAudioCtx = () => {
      if (audioCtxRef.current?.state === 'suspended') {
        audioCtxRef.current.resume().catch(() => {});
      }
    };
    window.addEventListener('pointerdown', unlockAudioCtx, { passive: true });
    window.addEventListener('touchstart', unlockAudioCtx, { passive: true });

    bindMediaSessionHandlers();

    return () => {
      clearSkipDebounceTimer();
      clearStallAndRetryTimers();
      window.removeEventListener('pointerdown', unlockAudioCtx);
      window.removeEventListener('touchstart', unlockAudioCtx);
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
      audio.removeEventListener('abort', onAbort);

      window.removeEventListener('online', handleNetworkRecovered);
      window.removeEventListener('pagehide', handlePageSuspend);
      window.removeEventListener('pageshow', handlePageWake);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      netConn?.removeEventListener?.('change', handleNetworkRecovered);
    };
  }, [
    deckEpoch,
    applyDeckGain,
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
    stopAndResetNextDeck,
    syncMediaSessionMetadata,
    syncMediaSessionPlaybackState,
    syncMediaSessionPosition,
  ]);

  // Real-time lightweight presence heartbeat (every 25s + instant update on play/track change + offline sendBeacon)
  const liveTrackTitleRef = useRef<string | null>(null);
  const livePlayingRef = useRef<boolean>(false);
  liveTrackTitleRef.current = isPlayingAd && currentAd ? currentAd.title : currentTrack?.title ?? null;
  livePlayingRef.current = isPlaying;

  useEffect(() => {
    const pingNow = () => {
      if (document.hidden && !livePlayingRef.current) return;
      void sendDeviceHeartbeat({
        isPlaying: livePlayingRef.current,
        currentTrack: liveTrackTitleRef.current,
      });
    };

    pingNow();
    const timer = window.setInterval(pingNow, 60_000);
    const onOffline = () => sendDeviceOfflineBeacon();
    const onVisible = () => {
      if (!document.hidden) pingNow();
    };

    window.addEventListener('pagehide', onOffline);
    window.addEventListener('beforeunload', onOffline);
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener('pagehide', onOffline);
      window.removeEventListener('beforeunload', onOffline);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  useEffect(() => {
    if (document.hidden && !isPlaying) return;
    const t = window.setTimeout(() => {
      if (document.hidden && !livePlayingRef.current) return;
      void sendDeviceHeartbeat({
        isPlaying,
        currentTrack: isPlayingAd && currentAd ? currentAd.title : currentTrack?.title ?? null,
      });
    }, 500);
    return () => window.clearTimeout(t);
  }, [isPlaying, currentTrack?.videoID, isPlayingAd, currentAd?.id]);

  const getAudioElement = useCallback(() => audioRef.current, []);
  const clearError = useCallback(() => setErrorMessage(null), []);

  const playerContextValue = useMemo<PlayerContextValue>(
    () => ({
      queue,
      currentIndex,
      currentTrack,
      isPlaying,
      isLoading,
      isBuffering,
      duration,
      isShuffle,
      repeatMode,
      playbackRate,
      qualityMode,
      audioQuality,
      transitionMode,
      crossfadeSeconds,
      sponsorBlockEnabled: canUseAutoMix && sponsorBlockEnabled,
      isPlayingAd,
      currentAd,
      songsSinceLastAd,
      isRadioMode,
      isFetchingRadio,
      sleepTimerRemaining,
      stopAfterCurrentTrack,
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
      setQualityMode,
      cycleQualityMode,
      setAudioQuality,
      toggleAudioQuality,
      setTransitionMode,
      cycleTransitionMode,
      setCrossfadeSeconds,
      setSponsorBlockEnabled,
      setSleepTimer,
      setSleepTimerEndOfTrack,
      cancelSleepTimer,
      showAirPlayPicker,
      getAudioElement,
      getAnalyserNode,
      clearError,
    }),
    [
      queue,
      currentIndex,
      currentTrack,
      isPlaying,
      isLoading,
      isBuffering,
      duration,
      isShuffle,
      repeatMode,
      playbackRate,
      qualityMode,
      audioQuality,
      transitionMode,
      crossfadeSeconds,
      canUseAutoMix,
      sponsorBlockEnabled,
      isPlayingAd,
      currentAd,
      songsSinceLastAd,
      isRadioMode,
      isFetchingRadio,
      sleepTimerRemaining,
      stopAfterCurrentTrack,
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
      setQualityMode,
      cycleQualityMode,
      setAudioQuality,
      toggleAudioQuality,
      setTransitionMode,
      cycleTransitionMode,
      setCrossfadeSeconds,
      setSponsorBlockEnabled,
      setSleepTimer,
      setSleepTimerEndOfTrack,
      cancelSleepTimer,
      showAirPlayPicker,
      getAudioElement,
      getAnalyserNode,
      clearError,
    ]
  );

  const progressContextValue = useMemo<PlayerProgressValue>(
    () => ({ currentTime, duration }),
    [currentTime, duration]
  );

  return (
    <PlayerContext.Provider value={playerContextValue}>
      <PlayerProgressContext.Provider value={progressContextValue}>
        {children}
      </PlayerProgressContext.Provider>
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

export function usePlayerProgress(): PlayerProgressValue {
  return useContext(PlayerProgressContext);
}
