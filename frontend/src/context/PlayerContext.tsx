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
  getAudioCorsProxyUrl,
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
import {
  cacheTrackAudioInBackground,
  getLruAudioBlobUrl,
  hasLruCachedAudioSync,
} from '../services/lruAudioCache';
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
  cancelPendingVoiceRestore,
  clampCrossfadeSeconds,
  clearPersistedPlaybackState,
  computeSponsorTimeline,
  detectNetworkQuality,
  formatAudioErrorMessage,
  getNetworkConnection,
  getNextTransitionMode,
  getPersistentAudioDecks,
  getPreResolvedStreamSync,
  getStoredAudioQuality,
  getStoredAudioQualityMode,
  getStoredCrossfadeSeconds,
  getStoredRecentPlayedIds,
  getStoredSkipsSinceLastAd,
  getStoredSongsSinceLastAd,
  getStoredSponsorBlockEnabled,
  getStoredTransitionMode,
  getVoiceCooldownRemainingMs,
  invalidatePreResolvedStream,
  isIOSHardwareVolumeLocked,
  isRecentPostVoiceWindow,
  loadPersistedPlaybackState,
  prefetchUpcomingQueueTracks,
  rampAudioVolume,
  resetAudioElement,
  savePersistedPlaybackState,
  scheduleMediaSessionPlaybackSync,
  selectPlayableStreamUrl,
  setBrowserAudioSessionType,
  setPreResolvedStream,
  setStoredAudioQuality,
  setStoredAudioQualityMode,
  setStoredCrossfadeSeconds,
  setStoredSkipsSinceLastAd,
  setStoredSongsSinceLastAd,
  setStoredSponsorBlockEnabled,
  setStoredTransitionMode,
  shouldUseFastStartSaverQuality,
  syncMediaSessionPlaybackState as syncStoreMediaSessionPlaybackState,
  unlockPersistentAudioDecks,
  webAudioEngine,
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
  const isDeckPromotingRef = useRef<boolean>(false);
  const isSwitchingTrackRef = useRef<boolean>(false);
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
      webAudioEngine.setAutoMixEnabled(false);
      if (webAudioEngine.isAttached()) {
        void webAudioEngine.rebuildAudioEngine({
          attachWebAudio: false,
          reason: 'free-tier-downgrade',
        });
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
    } else {
      webAudioEngine.setAutoMixEnabled(transitionModeRef.current !== 'off');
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
  const analyserRef = useRef<AnalyserNode | null>(null);
  const mediaSourceRef = useRef<MediaElementAudioSourceNode | null>(null);
  const corsDisabledRef = useRef(false);
  const activeStreamModeRef = useRef<'offline' | 'direct' | 'proxy'>('direct');
  const nextDeckModeRef = useRef<'offline' | 'direct' | 'proxy'>('direct');
  const directFailedKeysRef = useRef<Set<string>>(new Set());
  const transitionModeRef = useRef<TransitionMode>(transitionMode);
  const crossfadeSecondsRef = useRef<number>(crossfadeSeconds);
  const crossfadeIncomingRef = useRef(false);
  const nextDeckFadeRafRef = useRef<number | null>(null);
  const nextDeckLockScreenTimerRef = useRef<number | null>(null);
  const outroSilenceStreakRef = useRef(0);
  const tempoEaseUntilRef = useRef(0);
  const iosVolumeLockedRef = useRef<boolean>(isIOSHardwareVolumeLocked());

  transitionModeRef.current = transitionMode;
  crossfadeSecondsRef.current = crossfadeSeconds;

  const cancelFadeRaf = useCallback(() => {
    if (nextDeckFadeRafRef.current !== null) {
      window.cancelAnimationFrame(nextDeckFadeRafRef.current);
      nextDeckFadeRafRef.current = null;
    }
    if (nextDeckLockScreenTimerRef.current !== null) {
      window.clearTimeout(nextDeckLockScreenTimerRef.current);
      nextDeckLockScreenTimerRef.current = null;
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
    const el = which === 'active' ? audioRef.current : nextDeckRef.current;
    const controlledByWebAudio = webAudioEngine.setDeckGain(el, clamped);
    if (!controlledByWebAudio && el && !iosVolumeLockedRef.current) {
      try {
        el.volume = clamped;
      } catch {
        // iOS Safari hardware volume is read-only
      }
    }
  }, []);

  const applyDeckHighPass = useCallback((which: 'active' | 'next', freqHz: number) => {
    const el = which === 'active' ? audioRef.current : nextDeckRef.current;
    webAudioEngine.setDeckHighPass(el, freqHz);
  }, []);

  const applyOutputGain = useCallback(
    (level: number) => {
      applyDeckGain('active', level);
      applyDeckHighPass('active', 20);
    },
    [applyDeckGain, applyDeckHighPass]
  );

  const stopAndResetNextDeck = useCallback(() => {
    cancelFadeRaf();
    isCrossfadingRef.current = false;
    webAudioEngine.setCrossfading(false);
    nextDeckStartedRef.current = false;
    nextDeckVideoIdRef.current = null;
    nextDeckFadeDurationRef.current = 0;
    nextDeckFadeStartAtRef.current = 0;
    nextDeckTempoNudgeRef.current = 1;
    outroEnergyAvgRef.current = 0;
    outroEnergySamplesRef.current = 0;
    outroSilenceStreakRef.current = 0;
    nextDeckSponsorAbortRef.current?.abort();
    nextDeckSponsorAbortRef.current = null;
    nextDeckSponsorRawRef.current = [];
    nextDeckSponsorTimelineRef.current = null;
    nextDeckPreSeekedRef.current = false;
    applyDeckHighPass('active', 20);
    if (nextDeckRef.current) {
      // Only pause standby deck if it was actually loaded/playing; never call .load() to avoid flipping CarPlay icon
      if (!nextDeckRef.current.paused) {
        try {
          nextDeckRef.current.pause();
        } catch {
          // ignore
        }
      }
      applyDeckGain('next', 0);
      applyDeckHighPass('next', 20);
    }
  }, [applyDeckGain, applyDeckHighPass, cancelFadeRaf]);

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

  const isWebAudioAutoMixRequired = useCallback((): boolean => {
    return canUseAutoMixRef.current && transitionModeRef.current !== 'off';
  }, []);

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
      const needsWebAudio = canUseAutoMixRef.current && mode !== 'off';
      webAudioEngine.setAutoMixEnabled(needsWebAudio);
      if (mode === 'off') {
        crossfadeIncomingRef.current = false;
        stopAndResetNextDeck();
        applyOutputGain(1);
        if (webAudioEngine.isAttached()) {
          void webAudioEngine.rebuildAudioEngine({
            attachWebAudio: false,
            reason: 'automix-disabled',
          });
        }
      } else if (needsWebAudio && !webAudioEngine.isAttached()) {
        // Only attach immediately if no direct non-CORS stream is currently playing;
        // otherwise WebAudio attaches seamlessly on the next CORS-ready track load.
        const curAudio = audioRef.current;
        const hasActiveDirectNonCors =
          Boolean(curAudio?.getAttribute('src')) &&
          activeStreamModeRef.current === 'direct' &&
          curAudio?.getAttribute('crossorigin') !== 'anonymous';
        if (!hasActiveDirectNonCors && deckARef.current && deckBRef.current && !corsDisabledRef.current) {
          const ok = webAudioEngine.ensureGraph(deckARef.current, deckBRef.current);
          if (ok) {
            audioCtxRef.current = webAudioEngine.getContext();
            analyserRef.current = webAudioEngine.getAnalyser();
          }
        }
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

  if (!deckARef.current) {
    const persistentDecks = getPersistentAudioDecks();
    if (persistentDecks) {
      deckARef.current = persistentDecks.deckA;
      deckBRef.current = persistentDecks.deckB;
      audioRef.current = persistentDecks.deckA;
      nextDeckRef.current = persistentDecks.deckB;
    }
  }

  const ensureWebAudioGraph = useCallback((): boolean => {
    const needsWebAudio = isWebAudioAutoMixRequired();
    webAudioEngine.setAutoMixEnabled(needsWebAudio);
    if (!needsWebAudio) {
      audioCtxRef.current = webAudioEngine.getContext();
      analyserRef.current = webAudioEngine.getAnalyser();
      return false;
    }
    const deckA = deckARef.current;
    const deckB = deckBRef.current;
    if (!deckA || !deckB || corsDisabledRef.current) return false;
    const ok = webAudioEngine.ensureGraph(deckA, deckB);
    if (ok) {
      audioCtxRef.current = webAudioEngine.getContext();
      analyserRef.current = webAudioEngine.getAnalyser();
    }
    return ok;
  }, [isWebAudioAutoMixRequired]);

  const getAnalyserNode = useCallback((): AnalyserNode | null => {
    if (!isWebAudioAutoMixRequired()) {
      return null;
    }
    if (!webAudioEngine.isAttached()) {
      ensureWebAudioGraph();
    }
    if (webAudioEngine.isAttached()) {
      void webAudioEngine.resumeContext();
    }
    return webAudioEngine.getAnalyser();
  }, [ensureWebAudioGraph, isWebAudioAutoMixRequired]);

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
  const voiceResumeTimerRef = useRef<number | null>(null);
  const stallTimerRef = useRef<number | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const lastPersistStampRef = useRef<number>(0);
  const lastPausedAtRef = useRef<number>(0);
  const carplayResumeWatchdogRef = useRef<number | null>(null);
  const pausedByDeviceDisconnectRef = useRef<boolean>(false);
  const knownOutputDeviceIdsRef = useRef<Set<string> | null>(null);
  const deviceReconnectTimerRef = useRef<number | null>(null);
  const authoritativeDurationRef = useRef<number>(duration);
  const finishHandledRef = useRef(false);
  const errorGuardRef = useRef(new AudioErrorGuard());
  const historyRef = useRef<number[]>([]);
  const radioAbortRef = useRef<AbortController | null>(null);
  const activeStreamAbortRef = useRef<AbortController | null>(null);
  const activeSponsorAbortRef = useRef<AbortController | null>(null);
  const lruCacheTimerRef = useRef<number | null>(null);
  const lruCacheAbortRef = useRef<AbortController | null>(null);
  const nextPrefetchTimerRef = useRef<number | null>(null);
  const playRequestIdRef = useRef(0);
  const activeBlobUrlRef = useRef<string | null>(null);
  const mediaActionsRef = useRef<{
    resume: (fromMediaSession?: boolean) => void;
    pause: () => void;
    previousTrack: (fromMediaSession?: boolean) => void;
    nextTrack: (userInitiated?: boolean, fromMediaSession?: boolean) => void;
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
    if (voiceResumeTimerRef.current !== null) {
      window.clearTimeout(voiceResumeTimerRef.current);
      voiceResumeTimerRef.current = null;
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
      [
        'play',
        () => {
          // Zero-Await synchronous resume in the same CarPlay / Bluetooth AVRCP 'play' tick!
          setBrowserAudioSessionType('playback');
          void webAudioEngine.resumeContext({ force: true });
          mediaActionsRef.current.resume(true);
        },
      ],
      ['pause', () => mediaActionsRef.current.pause()],
      ['previoustrack', adLocked ? null : () => mediaActionsRef.current.previousTrack(true)],
      ['nexttrack', adLocked ? null : () => mediaActionsRef.current.nextTrack(true, true)],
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
    if (lruCacheTimerRef.current !== null) {
      window.clearTimeout(lruCacheTimerRef.current);
      lruCacheTimerRef.current = null;
    }
    lruCacheAbortRef.current?.abort();
    lruCacheAbortRef.current = null;
  }, []);

  const prefetchUpcoming = useCallback(
    (list: Track[], activeIdx: number) => {
      cancelScheduledPrefetch();
      const upcomingYtIds: string[] = [];
      const upcomingSpotifyTracks: Array<{ index: number; track: Track }> = [];
      for (let offset = 1; offset <= 4; offset++) {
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
      // Wait >5s (5200ms) into the new track before prefetching queue JSON so the first 5s have 100% bandwidth
      nextPrefetchTimerRef.current = window.setTimeout(() => {
        nextPrefetchTimerRef.current = null;
        if (!shouldPlayRef.current || isPlayingAdRef.current) return;
        if (upcomingYtIds.length) {
          prefetchBatchDirectStreams(upcomingYtIds, activeQuality)
            .then((streams) => {
              for (const [vid, info] of Object.entries(streams)) {
                const url = info.stream_url || info.url;
                if (url) {
                  setPreResolvedStream(vid, activeQuality, {
                    url,
                    duration: info.duration,
                    corsOk: Boolean(info.cors_ok),
                  });
                }
              }
            })
            .catch(() => {});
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
      }, 5200);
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
      radioAbortRef.current?.abort();
      const radioController = new AbortController();
      radioAbortRef.current = radioController;

      const excludeSet = new Set<string>([
        ...list.map((t) => t.videoID),
        ...recentPlayedIdsRef.current,
      ]);

      fetchRadioTracks(seed, Array.from(excludeSet), 15, radioController.signal)
        .then((related) => {
          if (radioController.signal.aborted || !related.length) return;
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
            prefetchUpcomingQueueTracks(updated, indexRef.current ?? idx, audioQualityRef.current);
            return updated;
          });
        })
        .catch(() => {})
        .finally(() => {
          if (!radioController.signal.aborted) {
            fetchingRadioRef.current = false;
            setIsFetchingRadio(false);
          }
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
      userSkipped = false,
      fromMediaSession = false
    ) => {
      const activeQueue = targetQueue ?? queueRef.current;
      if (idx < 0 || idx >= activeQueue.length) return;

      // Immediately abort any in-flight stream / sponsorblock / radio requests from previous track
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
      isSwitchingTrackRef.current = true;
      webAudioEngine.setSwitchingTrack(true);
      // Immediately release standby deck & pause old <audio> stream WITHOUT wiping src/calling empty load(),
      // so iOS Safari / Apple CarPlay never tears down the active Now Playing media session between tracks.
      stopAndResetNextDeck();
      if (activeBlobUrlRef.current) {
        URL.revokeObjectURL(activeBlobUrlRef.current);
        activeBlobUrlRef.current = null;
      }
      if (audio && !audio.paused) {
        try {
          audio.pause();
        } catch {
          // ignore
        }
      }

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

        // Explicitly restore iOS AVAudioSessionCategoryPlayback (CarPlay Main Audio) before resuming WebAudio / <audio>
        cancelPendingVoiceRestore();
        setBrowserAudioSessionType('playback');
        unlockPersistentAudioDecks(audio);
        const webAudioReady = ensureWebAudioGraph();
        webAudioEngine.setActiveDeck(audio);
        webAudioEngine.setPlaybackActive(true);
        if (webAudioReady && !corsDisabledRef.current) {
          audio.crossOrigin = 'anonymous';
        } else if (mode === 'proxy' && !corsDisabledRef.current) {
          audio.crossOrigin = 'anonymous';
        } else {
          audio.removeAttribute('crossorigin');
        }
        audio.muted = false;
        const shouldRampIn = rampAfterAdRef.current;
        rampAfterAdRef.current = false;
        applyDeckHighPass('active', 20);
        if (shouldRampIn) {
          applyDeckGain('active', 0);
        } else {
          applyDeckGain('active', 1.0);
        }
        audio.preload = 'auto';
        audio.src = src;
        audio.playbackRate = rateRef.current;
        if (webAudioReady) {
          void webAudioEngine.resumeContext({ force: true });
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
            isSwitchingTrackRef.current = false;
            webAudioEngine.setSwitchingTrack(false);
            if (webAudioEngine.isAttached()) {
              void webAudioEngine.resumeContext({ force: true });
              if (shouldRampIn) {
                applyDeckGain('active', 1.0);
              } else {
                webAudioEngine.restoreDeckGainSmooth(audio, 1.0, 0.05);
              }
              // Start keep-alive oscillator ONLY after play() resolves on CarPlay Main Audio
              webAudioEngine.startKeepAlive();
            } else if (shouldRampIn) {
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
            const effDur = authoritativeDurationRef.current || track.duration || 0;
            syncMediaSessionPlaybackState(true);
            syncMediaSessionPosition(
              resumeSeconds > 0 ? resumeSeconds : 0,
              effDur,
              rateRef.current
            );
            scheduleMediaSessionPlaybackSync(audio, effDur);
          })
          .catch((err) => {
            if (playRequestIdRef.current !== reqId) return;
            if (err?.name === 'AbortError') return;
            if (mode === 'direct' && err?.name !== 'NotAllowedError') {
              // Browser rejected direct stream (e.g. CORS / IP-bound 403) -> fallback to lightweight CORS proxy
              const streamKey = `${track.videoID}_${audioQualityRef.current}`;
              directFailedKeysRef.current.add(streamKey);
              invalidateDirectAudioCache(track.videoID, audioQualityRef.current);
              invalidatePreResolvedStream(track.videoID, audioQualityRef.current);
              const proxyUrl = getAudioCorsProxyUrl(track.videoID, {
                retry: false,
                quality: audioQualityRef.current,
              });
              startAudioSrc(proxyUrl, 'proxy');
              return;
            }
            isSwitchingTrackRef.current = false;
            webAudioEngine.setSwitchingTrack(false);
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
        const requireCors =
          webAudioEngine.isAttached() ||
          (isWebAudioAutoMixRequired() && !corsDisabledRef.current);
        const mustUseProxy = directFailedKeysRef.current.has(streamKey);

        if (mustUseProxy) {
          const proxyUrl = getAudioCorsProxyUrl(track.videoID, {
            retry: forceCacheBust,
            cacheBust: forceCacheBust ? Date.now() : undefined,
            quality: activeQuality,
          });
          startAudioSrc(proxyUrl, 'proxy');
          return;
        }

        // ZERO-AWAIT SYNC FAST-PATH (0ms): essential for CarPlay / Bluetooth / iOS Lock Screen skips
        // so targetDeck.src = cachedUrl && targetDeck.play() runs in the exact same event tick.
        if (!forceCacheBust) {
          const preResolved = getPreResolvedStreamSync(track.videoID, activeQuality);
          if (preResolved?.url) {
            if (track.duration <= 0 && preResolved.duration > 0) {
              authoritativeDurationRef.current = preResolved.duration;
              setDuration(preResolved.duration);
            }
            const chosen = selectPlayableStreamUrl(
              track.videoID,
              activeQuality,
              preResolved.url,
              preResolved.corsOk,
              requireCors
            );
            startAudioSrc(chosen.src, chosen.mode);
            return;
          }
          const cachedDirect = getCachedDirectAudioInfo(track.videoID, activeQuality);
          if (cachedDirect?.stream_url) {
            setPreResolvedStream(track.videoID, activeQuality, {
              url: cachedDirect.stream_url,
              duration: cachedDirect.duration,
              corsOk: Boolean(cachedDirect.cors_ok),
            });
            if (track.duration <= 0 && cachedDirect.duration > 0) {
              authoritativeDurationRef.current = cachedDirect.duration;
              setDuration(cachedDirect.duration);
            }
            const chosen = selectPlayableStreamUrl(
              track.videoID,
              activeQuality,
              cachedDirect.stream_url,
              Boolean(cachedDirect.cors_ok),
              requireCors
            );
            startAudioSrc(chosen.src, chosen.mode);
            return;
          }
        }

        // On CarPlay / Lock Screen (MediaSession, hidden tab, or iOS right after voice search),
        // NEVER await a JSON fetch before .play() because iOS gesture/audio-session activation expires.
        if (
          fromMediaSession ||
          document.hidden ||
          (iosVolumeLockedRef.current && isRecentPostVoiceWindow())
        ) {
          const syncProxyUrl = getAudioCorsProxyUrl(track.videoID, {
            retry: forceCacheBust,
            cacheBust: forceCacheBust ? Date.now() : undefined,
            quality: activeQuality,
          });
          startAudioSrc(syncProxyUrl, 'proxy');
          return;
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
            const resolvedUrl = info?.stream_url || info?.url;
            if (resolvedUrl) {
              setPreResolvedStream(track.videoID, activeQuality, {
                url: resolvedUrl,
                duration: info.duration,
                corsOk: Boolean(info.cors_ok),
              });
              if (track.duration <= 0 && info.duration > 0) {
                authoritativeDurationRef.current = info.duration;
                setDuration(info.duration);
              }
              const chosen = selectPlayableStreamUrl(
                track.videoID,
                activeQuality,
                resolvedUrl,
                Boolean(info.cors_ok),
                requireCors
              );
              startAudioSrc(chosen.src, chosen.mode);
              return;
            }
            directFailedKeysRef.current.add(streamKey);
            const proxyUrl = getAudioCorsProxyUrl(track.videoID, {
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
            const proxyUrl = getAudioCorsProxyUrl(track.videoID, {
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
        } else if (!forceCacheBust && hasLruCachedAudioSync(track.videoID)) {
          getLruAudioBlobUrl(track.videoID)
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
              // Guard against late SponsorBlock intro seeks: ONLY seek if activeDeck.currentTime < 1.5s
              // so slow API responses never cause a 2s-5s stutter/jump!
              if (
                !sponsorIntroSkippedRef.current &&
                startSeekTo > 0 &&
                resumeSeconds <= 0 &&
                !isCrossfadingRef.current
              ) {
                sponsorIntroSkippedRef.current = true;
                if (curAudio && curAudio.readyState >= 1) {
                  if (curAudio.currentTime < 1.5 && curAudio.currentTime < startSeekTo - 0.5) {
                    try {
                      curAudio.currentTime = startSeekTo;
                      savedTimeRef.current = startSeekTo;
                      setCurrentTime(startSeekTo);
                    } catch {
                      pendingSeekRef.current = startSeekTo;
                    }
                  }
                } else if (!curAudio || curAudio.currentTime < 1.5) {
                  pendingSeekRef.current = startSeekTo;
                }
              }
            })
            .catch(() => {});
        }

        extendAutoplayIfNeeded(activeQueue, idx);
      };

      const voiceCooldownMs = getVoiceCooldownRemainingMs();
      const effectiveDelayMs = Math.max(debounceMs, voiceCooldownMs);
      if (effectiveDelayMs > 0) {
        skipDebounceTimerRef.current = window.setTimeout(() => {
          skipDebounceTimerRef.current = null;
          executeStreamLoad();
        }, effectiveDelayMs);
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
      fetchRadioTracks(detached, excludeForRadio, 20, controller.signal)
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
      prefetchUpcomingQueueTracks(detached, resolvedStart, audioQualityRef.current);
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
        if (indexRef.current !== null) {
          prefetchUpcomingQueueTracks(updated, indexRef.current, audioQualityRef.current);
        }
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
        } else if (indexRef.current !== null) {
          prefetchUpcomingQueueTracks(updated, indexRef.current, audioQualityRef.current);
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
    isSwitchingTrackRef.current = false;
    webAudioEngine.setSwitchingTrack(false);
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
    webAudioEngine.setPlaybackActive(false);
    webAudioEngine.stopKeepAlive();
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

  const resume = useCallback(
    (fromMediaSession = false) => {
      const audio = audioRef.current;
      if (!audio) return;
      pausedByDeviceDisconnectRef.current = false;
      shouldPlayRef.current = true;
      webAudioEngine.markUserPaused(false);

      // If iOS / Apple CarPlay is still tearing down the Speech/HFP voice channel,
      // defer resume cleanly until cooldown finishes so CarPlay never disconnects.
      const voiceCooldownMs = getVoiceCooldownRemainingMs();
      if (voiceCooldownMs > 0) {
        if (voiceResumeTimerRef.current !== null) {
          window.clearTimeout(voiceResumeTimerRef.current);
        }
        voiceResumeTimerRef.current = window.setTimeout(() => {
          voiceResumeTimerRef.current = null;
          if (shouldPlayRef.current) {
            mediaActionsRef.current.resume(fromMediaSession);
          }
        }, voiceCooldownMs);
        return;
      }

      // CarPlay / Bluetooth cold wake: restore last queue & position from localStorage if memory was cleared
      if (indexRef.current === null || !queueRef.current.length) {
        const saved = loadPersistedPlaybackState();
        if (saved) {
          queueRef.current = saved.lastQueue;
          setQueue(saved.lastQueue);
          playTrackAt(
            saved.lastIndex,
            saved.lastQueue,
            false,
            saved.lastPosition,
            0,
            false,
            false,
            fromMediaSession
          );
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
        // Pass fromMediaSession so CarPlay / Bluetooth reconnect uses Zero-Await Sync Play!
        playTrackAt(
          idx,
          queueRef.current,
          isStaleAfterLongPark,
          resumeAt,
          0,
          false,
          false,
          fromMediaSession
        );
        return;
      }

      cancelPendingVoiceRestore();
      setBrowserAudioSessionType('playback');
      unlockPersistentAudioDecks(audio);
      ensureWebAudioGraph();
      webAudioEngine.setActiveDeck(audio);
      webAudioEngine.setPlaybackActive(true);
      if (!isCrossfadingRef.current) {
        webAudioEngine.enforceStandardDeckGains(audio);
      }

      const timeBeforePlay = Number.isFinite(audio.currentTime) ? audio.currentTime : savedTimeRef.current;
      if (carplayResumeWatchdogRef.current !== null) {
        window.clearTimeout(carplayResumeWatchdogRef.current);
        carplayResumeWatchdogRef.current = null;
      }

      const startPlayback = () => {
        if (!shouldPlayRef.current || audioRef.current !== audio) return;
        audio
          .play()
          .then(() => {
            if (webAudioEngine.isAttached()) {
              void webAudioEngine.resumeContext({ force: true });
              if (!isCrossfadingRef.current) {
                webAudioEngine.enforceStandardDeckGains(audio);
              }
              webAudioEngine.startKeepAlive();
            }
            setIsPlaying(true);
            syncMediaSessionPlaybackState(true);
            scheduleMediaSessionPlaybackSync(audio, authoritativeDurationRef.current);
            persistPlaybackSnapshot(true);
            // CarPlay short-stop watchdog: if TCP socket died silently while parked, reload stream at saved position after 2.5s
            if (!activeBlobUrlRef.current) {
              carplayResumeWatchdogRef.current = window.setTimeout(() => {
                carplayResumeWatchdogRef.current = null;
                const curAudio = audioRef.current;
                if (!curAudio || !shouldPlayRef.current || curAudio.paused) return;
                const nowPos = Number.isFinite(curAudio.currentTime) ? curAudio.currentTime : 0;
                if (Math.abs(nowPos - timeBeforePlay) < 0.05 && indexRef.current !== null) {
                  playTrackAt(
                    indexRef.current,
                    queueRef.current,
                    true,
                    timeBeforePlay,
                    0,
                    false,
                    false,
                    fromMediaSession
                  );
                }
              }, 2500);
            }
          })
          .catch((err) => {
            if (err?.name === 'AbortError') return;
            // Never wipe <audio> or reload stream on iOS autoplay gesture rejection
            if (err?.name === 'NotAllowedError') {
              shouldPlayRef.current = false;
              isBufferingRef.current = false;
              setIsBuffering(false);
              setIsLoading(false);
              setIsPlaying(false);
              webAudioEngine.setPlaybackActive(false);
              syncMediaSessionPlaybackState(false);
              return;
            }
            // Stream expired or audio session interrupted (e.g. car ignition cycled) -> reload at saved position
            const resumeAt = savedTimeRef.current || audio.currentTime || 0;
            playTrackAt(idx, queueRef.current, true, resumeAt, 0, false, false, fromMediaSession);
          });
      };

      const ctx = webAudioEngine.getContext();
      if (ctx && (ctx.state as string) !== 'running') {
        if (fromMediaSession || document.hidden) {
          // On CarPlay / Bluetooth lock-screen reconnect, call audio.play() synchronously in the same tick!
          void webAudioEngine.resumeContext({ force: true });
          startPlayback();
        } else {
          void webAudioEngine.resumeContext({ force: true }).finally(() => {
            if (!isCrossfadingRef.current) {
              webAudioEngine.enforceStandardDeckGains(audio);
            }
            startPlayback();
          });
        }
      } else {
        startPlayback();
      }
    },
    [ensureWebAudioGraph, persistPlaybackSnapshot, playTrackAt, syncMediaSessionPlaybackState]
  );

  const pause = useCallback(() => {
    const audio = audioRef.current;
    pausedByDeviceDisconnectRef.current = false;
    shouldPlayRef.current = false;
    webAudioEngine.markUserPaused(true);
    isSwitchingTrackRef.current = false;
    webAudioEngine.setSwitchingTrack(false);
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
    webAudioEngine.setPlaybackActive(false);
    webAudioEngine.stopKeepAlive();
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
    (userInitiated = true, fromMediaSession = false) => {
      if (isPlayingAdRef.current) return;
      const list = queueRef.current;
      if (!list.length) return;
      // Zero-Await 0ms on CarPlay / Lock Screen; 180ms debounce on foreground rapid UI taps
      const skipDebounce =
        userInitiated && !fromMediaSession && !document.hidden ? SKIP_DEBOUNCE_MS : 0;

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
          playTrackAt(pick, undefined, false, 0, skipDebounce, false, userInitiated, fromMediaSession);
          return;
        }
      }

      const nextIdx = (indexRef.current ?? -1) + 1;
      if (nextIdx < list.length) {
        playTrackAt(nextIdx, undefined, false, 0, skipDebounce, false, userInitiated, fromMediaSession);
      } else if (repeatRef.current === 'all') {
        playTrackAt(0, undefined, false, 0, skipDebounce, false, userInitiated, fromMediaSession);
      } else {
        // Always auto-append similar tracks when reaching end of queue
        const seed = list[list.length - 1];
        radioAbortRef.current?.abort();
        const radioController = new AbortController();
        radioAbortRef.current = radioController;
        setIsLoading(true);
        setIsFetchingRadio(true);
        const excludeSet = new Set<string>([
          ...list.map((t) => t.videoID),
          ...recentPlayedIdsRef.current,
        ]);
        fetchRadioTracks(seed, Array.from(excludeSet), 15, radioController.signal)
          .then((related) => {
            if (radioController.signal.aborted) return;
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
              playTrackAt(startAt, updated, false, 0, 0, false, userInitiated, fromMediaSession);
            } else if (userInitiated) {
              playTrackAt(0, undefined, false, 0, skipDebounce, false, true, fromMediaSession);
            } else {
              setIsLoading(false);
              pause();
              seek(0);
            }
          })
          .catch(() => {
            if (radioController.signal.aborted) return;
            if (userInitiated) {
              playTrackAt(0, undefined, false, 0, skipDebounce, false, true, fromMediaSession);
            } else {
              setIsLoading(false);
              pause();
              seek(0);
            }
          })
          .finally(() => {
            if (!radioController.signal.aborted) {
              setIsFetchingRadio(false);
            }
          });
      }
    },
    [pause, playTrackAt, resume, seek]
  );

  const previousTrack = useCallback(
    (fromMediaSession = false) => {
      if (isPlayingAdRef.current) return;
      const list = queueRef.current;
      if (!list.length) return;
      const skipDebounce = !fromMediaSession && !document.hidden ? SKIP_DEBOUNCE_MS : 0;
      if ((audioRef.current?.currentTime ?? 0) > 3.0 && skipDebounceTimerRef.current === null) {
        seek(0);
        return;
      }
      const last = historyRef.current.pop();
      if (last !== undefined && last >= 0 && last < list.length) {
        playTrackAt(last, undefined, false, 0, skipDebounce, false, true, fromMediaSession);
        return;
      }
      const prevIdx = (indexRef.current ?? 0) - 1;
      if (prevIdx >= 0) {
        playTrackAt(prevIdx, undefined, false, 0, skipDebounce, false, true, fromMediaSession);
      } else if (repeatRef.current === 'all') {
        playTrackAt(list.length - 1, undefined, false, 0, skipDebounce, false, true, fromMediaSession);
      } else {
        seek(0);
      }
    },
    [playTrackAt, seek]
  );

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

      void webAudioEngine.resumeContext();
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
      void webAudioEngine.resumeContext();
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

    const hasSufficientBufferedAhead = (): boolean => {
      try {
        if (audio.readyState >= 3) return true;
        const ct = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
        for (let i = 0; i < audio.buffered.length; i++) {
          const start = audio.buffered.start(i);
          const end = audio.buffered.end(i);
          if (ct >= start - 0.5 && end - ct >= 1.5) {
            return true;
          }
        }
      } catch {
        // ignore
      }
      return false;
    };

    const enterBufferingState = (fromStalledEvent = false) => {
      if (!audio.getAttribute('src')) return;
      // On iOS Safari, 'stalled' fires routinely when Safari pauses downloading after buffering a 1MB chunk.
      // Never enter buffering or trigger a track reload if audio still has buffered playback data!
      if (fromStalledEvent && hasSufficientBufferedAhead()) {
        return;
      }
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
          void webAudioEngine.resumeContext();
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
      // If audio is actively advancing with future data, clear any stale buffering flag immediately
      if (isBufferingRef.current && !audio.paused && audio.readyState >= 3) {
        clearStallAndRetryTimers();
        isBufferingRef.current = false;
        setIsBuffering(false);
        setIsLoading(false);
      }
      // Strictly never advance timeline while buffering or paused
      if (isBufferingRef.current || audio.paused) return;

      // Self-heal CarPlay / Lock Screen Play/Pause icon if iOS drifted while activeDeck is actually playing
      if ('mediaSession' in navigator && navigator.mediaSession.playbackState !== 'playing') {
        try {
          navigator.mediaSession.playbackState = 'playing';
        } catch {
          // ignore
        }
      }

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

          // Step A: Pre-buffer & pre-seek Deck B at effectiveEnd - 15s (never during first 5s of active track!)
          if (
            t >= 5.0 &&
            remaining <= 15.0 &&
            remaining > 1.2 &&
            nextDeckVideoIdRef.current !== upcomingTrack.videoID
          ) {
            nextDeckVideoIdRef.current = upcomingTrack.videoID;
            nextDeckPreSeekedRef.current = false;
            nextDeckSponsorRawRef.current = [];
            nextDeckSponsorTimelineRef.current = null;
            outroSilenceStreakRef.current = 0;
            nextDeckSponsorAbortRef.current?.abort();
            const nextSbController = new AbortController();
            nextDeckSponsorAbortRef.current = nextSbController;

            prefetchUpcomingQueueTracks(curQueue, curIdx!, audioQualityRef.current);
            if (nextDeckRef.current) {
              const deck = nextDeckRef.current;
              const upcomingId = upcomingTrack.videoID;
              const upcomingDur = upcomingTrack.duration || 0;
              const upcomingQuality = audioQualityRef.current;
              const upcomingKey = `${upcomingId}_${upcomingQuality}`;
              const requireCors =
                webAudioEngine.isAttached() ||
                (isWebAudioAutoMixRequired() && !corsDisabledRef.current);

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
                  applyDeckHighPass('next', 20);
                  nextDeckModeRef.current = streamMode;
                  deck.preload = 'auto';
                  if (requireCors && !corsDisabledRef.current) {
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

              const preResolvedNext = getPreResolvedStreamSync(upcomingId, upcomingQuality);
              if (directFailedKeysRef.current.has(upcomingKey)) {
                loadNextDeckSrc(getAudioCorsProxyUrl(upcomingId, { quality: upcomingQuality }), 'proxy');
              } else if (preResolvedNext?.url) {
                const chosen = selectPlayableStreamUrl(
                  upcomingId,
                  upcomingQuality,
                  preResolvedNext.url,
                  preResolvedNext.corsOk,
                  requireCors
                );
                loadNextDeckSrc(chosen.src, chosen.mode);
              } else {
                resolveDirectAudioStream(upcomingId, { quality: upcomingQuality })
                  .then((info) => {
                    const resolvedUrl = info?.stream_url || info?.url || null;
                    if (resolvedUrl) {
                      setPreResolvedStream(upcomingId, upcomingQuality, {
                        url: resolvedUrl,
                        duration: info.duration,
                        corsOk: Boolean(info.cors_ok),
                      });
                    }
                    const chosen = selectPlayableStreamUrl(
                      upcomingId,
                      upcomingQuality,
                      resolvedUrl,
                      Boolean(info?.cors_ok),
                      requireCors
                    );
                    loadNextDeckSrc(chosen.src, chosen.mode);
                  })
                  .catch(() => {
                    loadNextDeckSrc(getAudioCorsProxyUrl(upcomingId, { quality: upcomingQuality }), 'proxy');
                  });
              }
            }
          }

          // Step B: Full Web Audio API AutoMix / Crossfade on BOTH iOS & Desktop (no iOS volume lock limitation!)
          const canControlGain = webAudioEngine.isAttached() || !iosVolumeLockedRef.current;
          if (!canControlGain) {
            if (remaining <= 0.25 && !audio.paused) {
              stopAndResetNextDeck();
              handleTrackFinish();
              return;
            }
          } else {
            let shouldStartBlend = false;
            let blendDuration = Math.max(4, Math.min(8, cfSec));

            if (mode === 'automix') {
              // Smart Tail Trim: analyze RMS amplitude over the last 12 seconds to detect quiet/silent outro
              if (remaining <= 12) {
                const liveRms = webAudioEngine.getCurrentRMS();
                if (liveRms !== null) {
                  outroEnergySamplesRef.current += 1;
                  outroEnergyAvgRef.current =
                    outroEnergySamplesRef.current === 1
                      ? liveRms
                      : outroEnergyAvgRef.current * 0.86 + liveRms * 0.14;

                  const isQuietTail =
                    liveRms < 0.024 ||
                    (outroEnergySamplesRef.current >= 4 &&
                      outroEnergyAvgRef.current > 0.035 &&
                      liveRms < outroEnergyAvgRef.current * 0.42);

                  if (isQuietTail) {
                    outroSilenceStreakRef.current += 1;
                  } else {
                    outroSilenceStreakRef.current = 0;
                  }

                  // Sustained silence/outro detected -> pull AutoMix start point earlier to eliminate dead air
                  if (outroSilenceStreakRef.current >= 2 && remaining <= 10.5 && remaining >= 2.2) {
                    shouldStartBlend = true;
                    blendDuration = Math.max(4, Math.min(8, remaining));
                  }
                }
              }
              const defaultAutoMixSec = Math.max(
                4.5,
                Math.min(
                  10,
                  Math.max(cfSec, effectiveEnd > 210 ? 7.5 : effectiveEnd > 120 ? 6 : 4.5)
                )
              );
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

            // Wait until Deck B is buffered (readyState >= 2) so starting it has 0ms stutter
            if (
              shouldStartBlend &&
              !nextDeckStartedRef.current &&
              nextDeckRef.current &&
              nextDeckRef.current.readyState >= 2
            ) {
              cancelMidSkipRaf();
              ensureWebAudioGraph();
              webAudioEngine.resumeContext();
              webAudioEngine.startKeepAlive();
              isCrossfadingRef.current = true;
              webAudioEngine.setCrossfading(true);
              nextDeckStartedRef.current = true;
              const fadeMs = Math.max(1200, Math.min(blendDuration, Math.max(1.2, remaining - 0.1)) * 1000);
              nextDeckFadeDurationRef.current = fadeMs / 1000;
              nextDeckFadeStartAtRef.current = performance.now();
              const outDeck = audioRef.current!;
              const inDeck = nextDeckRef.current;
              // Keep pitch-accurate 1.0x playbackRate like Apple Music (no artificial vocal speed wobble)
              const djNudge = 1.0;
              nextDeckTempoNudgeRef.current = djNudge;
              const capturedIdx = curIdx;
              const capturedQueue = curQueue;
              const capturedAutoMix = mode === 'automix';

              const completeDeckPromotion = () => {
                cancelFadeRaf();
                const oldDeck = audioRef.current;
                const newDeck = nextDeckRef.current;
                const nextIdx =
                  capturedIdx !== null && capturedIdx + 1 < capturedQueue.length
                    ? capturedIdx + 1
                    : null;

                if (oldDeck && newDeck && nextIdx !== null && !newDeck.paused && newDeck.readyState >= 2) {
                  isDeckPromotingRef.current = true;
                  // 35ms micro-ramp to 0 before pausing oldDeck for zero pop/click (never call oldDeck.load()!)
                  webAudioEngine.fadeOutDeckBeforePause(oldDeck, 35);
                  window.setTimeout(() => {
                    try {
                      if (audioRef.current !== oldDeck) {
                        oldDeck.pause();
                      }
                    } catch {
                      // ignore
                    } finally {
                      isDeckPromotingRef.current = false;
                    }
                  }, 40);
                  audioRef.current = newDeck;
                  nextDeckRef.current = oldDeck;
                  webAudioEngine.setActiveDeck(newDeck);
                  activeStreamModeRef.current = nextDeckModeRef.current;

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
                  webAudioEngine.setCrossfading(false);
                  nextDeckStartedRef.current = false;
                  nextDeckVideoIdRef.current = null;
                  nextDeckFadeDurationRef.current = 0;
                  nextDeckFadeStartAtRef.current = 0;
                  outroEnergyAvgRef.current = 0;
                  outroEnergySamplesRef.current = 0;
                  outroSilenceStreakRef.current = 0;
                  finishHandledRef.current = false;
                  applyDeckGain('active', 1);
                  applyDeckHighPass('active', 20);
                  applyDeckGain('next', 0);
                  applyDeckHighPass('next', 20);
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
                  // Re-assert MediaSession playbackState='playing' + positionState 300ms after oldDeck.pause()
                  window.setTimeout(() => {
                    if (audioRef.current === newDeck && !newDeck.paused) {
                      syncMediaSessionPlaybackState(true);
                      syncMediaSessionPosition(
                        Number.isFinite(newDeck.currentTime) ? newDeck.currentTime : 0,
                        newDur,
                        newDeck.playbackRate
                      );
                    }
                  }, 300);
                  scheduleMediaSessionPlaybackSync(newDeck, newDur);
                  recordPickedTrack(promotedTrack);
                  prefetchUpcoming(capturedQueue, nextIdx);
                  persistPlaybackSnapshot(true);
                  setDeckEpoch((ep) => ep + 1);
                  return;
                }

                stopAndResetNextDeck();
                applyDeckGain('active', 1);
                applyDeckHighPass('active', 20);
                handleTrackFinish();
              };

              const targetStart =
                isSponsorProActive && nextDeckSponsorTimelineRef.current
                  ? nextDeckSponsorTimelineRef.current.effectiveStart
                  : 0;

              try {
                if (!nextDeckPreSeekedRef.current && Math.abs(inDeck.currentTime - targetStart) > 0.35) {
                  inDeck.currentTime = targetStart;
                }
                applyDeckGain('next', 0);
                applyDeckHighPass('next', 20);
                inDeck.playbackRate = rateRef.current * djNudge;
                void inDeck.play().catch(() => {});
              } catch {
                // fallback if deck play blocked
              }

              cancelFadeRaf();

              // Wait until Deck B is genuinely outputting audio (readyState >= 3 && currentTime > targetStart + 0.05)
              // before triggering the 64-point hardware setValueCurveAtTime Equal-Power + Bass Swap fade!
              const startHardwareOrRafFade = () => {
                if (!nextDeckStartedRef.current || nextDeckRef.current !== inDeck || audioRef.current !== outDeck) {
                  return;
                }
                const liveRemaining = Math.max(0.8, effectiveEnd - (outDeck.currentTime || t) - 0.1);
                const actualFadeMs = Math.max(1000, Math.min(fadeMs, liveRemaining * 1000));
                nextDeckFadeStartAtRef.current = performance.now();

                if (webAudioEngine.isAttached()) {
                  const scheduled = webAudioEngine.scheduleHardwareAutoMixCurve(
                    outDeck,
                    inDeck,
                    actualFadeMs / 1000,
                    capturedAutoMix
                  );
                  if (scheduled) {
                    nextDeckLockScreenTimerRef.current = window.setTimeout(() => {
                      nextDeckLockScreenTimerRef.current = null;
                      completeDeckPromotion();
                    }, actualFadeMs);
                    return;
                  }
                }

                // Fallback RAF Equal-Power fade when Web Audio is not attached (desktop/Android native volume)
                const runFadeFrame = (now: number) => {
                  if (!nextDeckStartedRef.current || !nextDeckRef.current || !audioRef.current) return;
                  const elapsed = now - nextDeckFadeStartAtRef.current;
                  const progress = Math.max(0, Math.min(1, elapsed / actualFadeMs));
                  applyDeckGain('active', Math.cos(progress * Math.PI * 0.5));
                  applyDeckGain('next', Math.sin(progress * Math.PI * 0.5));
                  if (progress >= 1) {
                    completeDeckPromotion();
                    return;
                  }
                  nextDeckFadeRafRef.current = window.requestAnimationFrame(runFadeFrame);
                };
                nextDeckFadeRafRef.current = window.requestAnimationFrame(runFadeFrame);
              };

              const waitStartedAt = performance.now();
              const waitForDeckBAudioReady = () => {
                if (!nextDeckStartedRef.current || nextDeckRef.current !== inDeck || audioRef.current !== outDeck) {
                  return;
                }
                const isEmittingAudio =
                  !inDeck.paused &&
                  inDeck.readyState >= 3 &&
                  inDeck.currentTime > targetStart + 0.05;
                const timedOut = performance.now() - waitStartedAt >= 2000;
                if (isEmittingAudio || timedOut) {
                  startHardwareOrRafFade();
                } else {
                  nextDeckLockScreenTimerRef.current = window.setTimeout(waitForDeckBAudioReady, 40);
                }
              };
              waitForDeckBAudioReady();
            } else if (!nextDeckStartedRef.current && !isMidSkippingRef.current) {
              applyDeckGain('active', 1);
              applyDeckHighPass('active', 20);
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
        if (
          !audio.paused &&
          !audio.ended &&
          audio.readyState >= 2 &&
          'mediaSession' in navigator &&
          navigator.mediaSession.playbackState !== 'playing'
        ) {
          syncStoreMediaSessionPlaybackState(audio, resolved);
        }
      }
    };

    const onLoadedMetadata = () => {
      void webAudioEngine.resumeContext();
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

    const onPlay = () => {
      if (audioRef.current !== audio) return;
      setIsPlaying(true);
      syncMediaSessionPlaybackState(true);
      scheduleMediaSessionPlaybackSync(audio, authoritativeDurationRef.current);
      if (
        webAudioEngine.isVoiceSessionActive() ||
        getVoiceCooldownRemainingMs() > 0 ||
        webAudioEngine.isRecoveringFromInterruption()
      ) {
        return;
      }
      setBrowserAudioSessionType('playback');
      void webAudioEngine.resumeContext({ force: true });
      if (!isCrossfadingRef.current) {
        webAudioEngine.enforceStandardDeckGains(audio);
      }
    };

    const onPlaying = () => {
      if (audioRef.current !== audio) return;
      isSwitchingTrackRef.current = false;
      webAudioEngine.setSwitchingTrack(false);
      clearStallAndRetryTimers();
      clearAdWatchdog();
      errorGuardRef.current.reset();
      isBufferingRef.current = false;
      setIsBuffering(false);
      setIsPlaying(true);
      setIsLoading(false);
      if (
        !webAudioEngine.isVoiceSessionActive() &&
        getVoiceCooldownRemainingMs() === 0 &&
        !webAudioEngine.isRecoveringFromInterruption()
      ) {
        setBrowserAudioSessionType('playback');
        void webAudioEngine.resumeContext({ force: true });
        if (!isCrossfadingRef.current) {
          webAudioEngine.enforceStandardDeckGains(audio);
        }
        if (webAudioEngine.isAttached()) {
          webAudioEngine.startKeepAlive();
        }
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
      scheduleMediaSessionPlaybackSync(audio, effDur);
      persistPlaybackSnapshot(true);
      if (idx !== null) {
        prefetchUpcoming(queueRef.current, idx);
        // Silently cache current track into 12-track IndexedDB Auto-LRU after 10s of stable playback
        const playingTrack = queueRef.current[idx];
        if (
          playingTrack?.videoID &&
          !isPlayingAdRef.current &&
          !activeBlobUrlRef.current &&
          !hasOfflineTrackSync(playingTrack.videoID) &&
          !hasLruCachedAudioSync(playingTrack.videoID)
        ) {
          if (lruCacheTimerRef.current !== null) {
            window.clearTimeout(lruCacheTimerRef.current);
          }
          const cacheVid = playingTrack.videoID;
          const cacheQual = audioQualityRef.current;
          lruCacheTimerRef.current = window.setTimeout(() => {
            lruCacheTimerRef.current = null;
            if (!shouldPlayRef.current || isPlayingAdRef.current) return;
            const cur = indexRef.current !== null ? queueRef.current[indexRef.current] : null;
            if (!cur || cur.videoID !== cacheVid) return;
            lruCacheAbortRef.current?.abort();
            const ctrl = new AbortController();
            lruCacheAbortRef.current = ctrl;
            void cacheTrackAudioInBackground(cacheVid, cacheQual, ctrl.signal);
          }, 10_000);
        }
      }
    };

    const onPause = () => {
      // ONLY process pause when deck === activeDeck AND !isCrossfading AND !isSwitchingTrack (and not promoting/rebinding)
      if (
        audioRef.current !== audio ||
        isCrossfadingRef.current ||
        isSwitchingTrackRef.current ||
        isDeckPromotingRef.current ||
        webAudioEngine.isRebindingOutput()
      ) {
        if (audioRef.current && !audioRef.current.paused) {
          scheduleMediaSessionPlaybackSync(audioRef.current, authoritativeDurationRef.current);
        }
        return;
      }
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
    const onWaiting = () => enterBufferingState(false);
    const onStalled = () => enterBufferingState(true);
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
      void webAudioEngine.resumeContext();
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
      if (webAudioEngine.isVoiceSessionActive() || getVoiceCooldownRemainingMs() > 0) {
        return;
      }
      void webAudioEngine.resumeContext();
      const idx = indexRef.current;
      if (idx !== null && queueRef.current[idx]) {
        syncMediaSessionMetadata(queueRef.current[idx]);
      }
      // Only auto-resume on wake if the user actively initiated playback in this session,
      // NOT if playback was paused because the user exited the car / disconnected Bluetooth!
      if (
        !pausedByDeviceDisconnectRef.current &&
        !webAudioEngine.isRecoveringFromInterruption() &&
        shouldPlayRef.current &&
        (audio.paused || !audio.getAttribute('src') || audio.error || audio.readyState === 0)
      ) {
        mediaActionsRef.current.resume();
      }
    };

    // Bluetooth / CarPlay hardware audio output connect & disconnect listener
    const mediaDevices = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    const readOutputDeviceIds = async (): Promise<Set<string> | null> => {
      if (!mediaDevices || typeof mediaDevices.enumerateDevices !== 'function') return null;
      try {
        const devices = await mediaDevices.enumerateDevices();
        const ids = new Set<string>();
        for (const d of devices) {
          if (d.kind === 'audiooutput' && d.deviceId) {
            ids.add(d.deviceId);
          }
        }
        return ids;
      } catch {
        return null;
      }
    };

    if (knownOutputDeviceIdsRef.current === null) {
      void readOutputDeviceIds().then((ids) => {
        if (ids && knownOutputDeviceIdsRef.current === null) {
          knownOutputDeviceIdsRef.current = ids;
        }
      });
    }

    const handleAudioDeviceChange = () => {
      if (webAudioEngine.isVoiceSessionActive() || getVoiceCooldownRemainingMs() > 0) return;
      void readOutputDeviceIds().then((currentIds) => {
        if (!currentIds) return;
        const prevIds = knownOutputDeviceIdsRef.current;
        knownOutputDeviceIdsRef.current = currentIds;
        if (!prevIds) return;

        let added = false;
        let removed = false;
        for (const id of currentIds) {
          if (!prevIds.has(id)) added = true;
        }
        for (const id of prevIds) {
          if (!currentIds.has(id)) removed = true;
        }

        const activeEl = audioRef.current;
        if (removed && !added) {
          // CarPlay / Bluetooth disconnected -> pause immediately & remember so reconnect auto-resumes
          if (activeEl && (!activeEl.paused || shouldPlayRef.current)) {
            if (Number.isFinite(activeEl.currentTime) && activeEl.currentTime > 0) {
              savedTimeRef.current = activeEl.currentTime;
            }
            pausedByDeviceDisconnectRef.current = true;
            shouldPlayRef.current = false;
            webAudioEngine.markUserPaused(true);
            webAudioEngine.setPlaybackActive(false);
            webAudioEngine.stopKeepAlive();
            try {
              activeEl.pause();
            } catch {
              // ignore
            }
            setIsPlaying(false);
            syncMediaSessionPlaybackState(false);
            persistPlaybackSnapshot(true);
          }
          return;
        }

        if (added) {
          // CarPlay / Bluetooth connected -> auto-resume if paused by disconnect or previously playing
          const saved = loadPersistedPlaybackState();
          const shouldAutoResume =
            pausedByDeviceDisconnectRef.current ||
            (Boolean(activeEl?.paused) && Boolean(saved?.wasPlayingBeforeSuspend) && queueRef.current.length > 0);
          if (shouldAutoResume) {
            if (deviceReconnectTimerRef.current !== null) {
              window.clearTimeout(deviceReconnectTimerRef.current);
            }
            deviceReconnectTimerRef.current = window.setTimeout(() => {
              deviceReconnectTimerRef.current = null;
              if (webAudioEngine.isVoiceSessionActive()) return;
              mediaActionsRef.current.resume(true);
            }, 350);
          }
        }
      });
    };

    mediaDevices?.addEventListener?.('devicechange', handleAudioDeviceChange);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        handlePageSuspend();
      } else if (document.visibilityState === 'visible') {
        handlePageWake();
      }
    };

    audio.addEventListener('timeupdate', onTimeUpdate);
    audio.addEventListener('loadedmetadata', onLoadedMetadata);
    audio.addEventListener('play', onPlay);
    audio.addEventListener('playing', onPlaying);
    audio.addEventListener('pause', onPause);
    audio.addEventListener('loadstart', onLoadStart);
    audio.addEventListener('waiting', onWaiting);
    audio.addEventListener('stalled', onStalled);
    audio.addEventListener('canplay', onCanPlay);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('error', onError);
    audio.addEventListener('abort', onAbort);

    if (deckARef.current && deckBRef.current) {
      webAudioEngine.setActiveDeck(audio);
      webAudioEngine.bindDeckListeners(deckARef.current, deckBRef.current);
    }

    webAudioEngine.setPlaybackSyncCallback((playing) => {
      setIsPlaying(playing);
      syncMediaSessionPlaybackState(playing);
    });

    webAudioEngine.setPlaybackStateProvider(() => ({
      isPlaying: shouldPlayRef.current || Boolean(audioRef.current && !audioRef.current.paused),
      autoMixEnabled: isWebAudioAutoMixRequired(),
    }));

    webAudioEngine.setOnBeforeRebuildCallback(() => {
      cancelFadeRaf();
      cancelMidSkipRaf();
      isCrossfadingRef.current = false;
      nextDeckStartedRef.current = false;
      nextDeckVideoIdRef.current = null;
      if (carplayResumeWatchdogRef.current !== null) {
        window.clearTimeout(carplayResumeWatchdogRef.current);
        carplayResumeWatchdogRef.current = null;
      }
    });

    webAudioEngine.setOnEngineRebuiltCallback((result) => {
      deckARef.current = result.newDeckA;
      deckBRef.current = result.newDeckB;
      audioRef.current = result.newDeckA;
      nextDeckRef.current = result.newDeckB;
      audioCtxRef.current = webAudioEngine.getContext();
      analyserRef.current = webAudioEngine.getAnalyser();
      isCrossfadingRef.current = false;
      nextDeckStartedRef.current = false;
      nextDeckVideoIdRef.current = null;
      if (result.savedTime > 0) {
        savedTimeRef.current = result.savedTime;
        pendingSeekRef.current = result.savedTime;
      }
      const curIdx = indexRef.current;
      if (curIdx !== null && queueRef.current[curIdx]) {
        syncMediaSessionMetadata(queueRef.current[curIdx]);
      }
      bindMediaSessionHandlers();
      scheduleMediaSessionPlaybackSync(result.newDeckA, authoritativeDurationRef.current);
      setDeckEpoch((ep) => ep + 1);
    });

    window.addEventListener('online', handleNetworkRecovered);
    window.addEventListener('pagehide', handlePageSuspend);
    window.addEventListener('pageshow', handlePageWake);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    const netConn = getNetworkConnection();
    netConn?.addEventListener?.('change', handleNetworkRecovered);

    const unlockAudioCtx = (e: Event) => {
      // Never wake AudioContext / play silent unlock WAV while tapping Voice Mic or during CarPlay HFP cooldown
      if (
        webAudioEngine.isVoiceSessionActive() ||
        getVoiceCooldownRemainingMs() > 0 ||
        webAudioEngine.isRecoveringFromInterruption()
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('.search-mic-btn')) {
        return;
      }
      unlockPersistentAudioDecks(audioRef.current);
      if (isWebAudioAutoMixRequired() || webAudioEngine.isAttached()) {
        ensureWebAudioGraph();
        void webAudioEngine.resumeContext();
      }
    };
    window.addEventListener('pointerdown', unlockAudioCtx, { passive: true });
    window.addEventListener('touchstart', unlockAudioCtx, { passive: true });

    bindMediaSessionHandlers();

    return () => {
      clearSkipDebounceTimer();
      clearStallAndRetryTimers();
      webAudioEngine.setPlaybackSyncCallback(null);
      webAudioEngine.setPlaybackStateProvider(null);
      webAudioEngine.setOnBeforeRebuildCallback(null);
      webAudioEngine.setOnEngineRebuiltCallback(null);
      window.removeEventListener('pointerdown', unlockAudioCtx);
      window.removeEventListener('touchstart', unlockAudioCtx);
      audio.removeEventListener('timeupdate', onTimeUpdate);
      audio.removeEventListener('loadedmetadata', onLoadedMetadata);
      audio.removeEventListener('play', onPlay);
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
      mediaDevices?.removeEventListener?.('devicechange', handleAudioDeviceChange);
      if (deviceReconnectTimerRef.current !== null) {
        window.clearTimeout(deviceReconnectTimerRef.current);
        deviceReconnectTimerRef.current = null;
      }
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
