import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { analyzeDeckAudio } from '../audio/analyzeDeckAudio';
import {
  DecodedStemBundle,
  DjMetadata,
  DjMixHudState,
  applyDjTempo,
  formatMixHudSummary,
  getDjCueIn,
  getDjMixGains,
  planDjTransition,
  preservePitch,
} from '../audio/DJAutoMixEngine';
import { AD_FREQUENCY_SONGS, AD_SKIP_FREQUENCY, AudioAd, pickRandomAudioAd } from '../config/ads';
import {
  StemServerStatus,
  abortPendingPrefetches,
  fetchDjAnalysis,
  fetchMixProfile,
  fetchMixSuggestOrder,
  fetchStemArrayBuffer,
  fetchStemStatus,
  fetchTrackStemsManifest,
  fetchUpNext,
  fetchSponsorBlockSegments,
  getAudioPlaybackUrl,
  prefetchMixProfiles,
  prepareTrackStems,
  prewarmNextTracks,
  recordPickedTrack,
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
  AUDIO_RETRY_DELAY_MS,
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
  getPersistentAudioDecks,
  getStoredAudioQuality,
  getStoredAudioQualityMode,
  getStoredCrossfadeSeconds,
  getStoredHarmonicOrderEnabled,
  getStoredNeuralStemEnabled,
  getStoredRecentPlayedIds,
  getStoredSkipsSinceLastAd,
  getStoredSongsSinceLastAd,
  getStoredSpatial8DEnabled,
  getStoredSponsorBlockEnabled,
  getStoredTransitionMode,
  getVoiceCooldownRemainingMs,
  isIOSHardwareVolumeLocked,
  loadPersistedPlaybackState,
  prefetchUpcomingQueueTracks,
  prepareNextDeck,
  rampAudioVolume,
  registerPlaybackMediaSessionActions,
  resetAudioElement,
  savePersistedPlaybackState,
  scheduleMediaSessionPlaybackSync,
  setBrowserAudioSessionType,
  setStoredAudioQuality,
  setStoredAudioQualityMode,
  setStoredCrossfadeSeconds,
  setStoredHarmonicOrderEnabled,
  setStoredNeuralStemEnabled,
  setStoredSkipsSinceLastAd,
  setStoredSongsSinceLastAd,
  setStoredSpatial8DEnabled,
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
import { AudioBlobCache } from '../utils/audioPrefetchCache';
import {
  MediaSkipAction,
  PlaybackSource,
  reportPlaybackLog,
} from '../utils/playbackTelemetry';

type MediaSkipTiming = { action: MediaSkipAction; hidden: boolean; startedAt: number };
type PlaybackLoadTiming = {
  requestId: number;
  startedAt: number;
  source: PlaybackSource;
  videoId: string;
  skip: MediaSkipTiming | null;
};

type RadioSession = {
  seed: Track;
  cursor: string | null;
  requestedSeed: string | null;
  seen: Set<string>;
  pending: Promise<void> | null;
  retryAt: number;
  allowLong: boolean;
  searchMatches: readonly Track[];
};

function createRadioSession(seed: Track, cursor: string | null = null, searchMatches: readonly Track[] = []): RadioSession {
  return {
    seed, cursor, searchMatches, requestedSeed: cursor ? seed.videoID : null, seen: new Set(), pending: null, retryAt: 0,
    allowLong: /\b(?:podcast|nonstop|megamix|long\s+mix)\b/i.test(seed.title) ||
      (seed.duration >= 900 && /mix|tuyển tập|liên khúc/i.test(seed.title)),
  };
}

interface PlayerProgressValue {
  currentTime: number;
  duration: number;
  mediaDuration: number;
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
  djTransitionLabel: string | null;
  djMixHud: DjMixHudState | null;
  harmonicOrderEnabled: boolean;
  neuralStemEnabled: boolean;
  spatial8DEnabled: boolean;
  stemServerStatus: StemServerStatus | null;
  waveform: readonly number[] | undefined;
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
  playSingleTrackWithRadio: (track: Track, searchMatches?: readonly Track[]) => void;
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
  setHarmonicOrderEnabled: (enabled: boolean) => void;
  setNeuralStemEnabled: (enabled: boolean) => void;
  setSpatial8DEnabled: (enabled: boolean) => void;
  setCrossfadeSeconds: (seconds: number) => void;
  setSponsorBlockEnabled: (enabled: boolean) => void;
  setSleepTimer: (minutes: number) => void;
  setSleepTimerEndOfTrack: () => void;
  cancelSleepTimer: () => void;
  showAirPlayPicker: () => Promise<boolean>;
  getAudioElement: () => HTMLAudioElement | null;
  getAccuratePlaybackTimeSec: (userOffsetSec?: number, requirePlaying?: boolean, videoId?: string) => number | null;
  getAnalyserNode: () => AnalyserNode | null;
  clearError: () => void;
}

const PlayerContext = createContext<PlayerContextValue | null>(null);
const PlayerProgressContext = createContext<PlayerProgressValue>({ currentTime: 0, duration: 0, mediaDuration: 0 });
const PlayerVolumeContext = createContext<{ volume: number; setVolume: (level: number) => void } | null>(null);

export const PlayerProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [volume, setVolumeState] = useState(() => webAudioEngine.getOutputVolume());
  const setVolume = useCallback((level: number) => {
    webAudioEngine.setOutputVolume(level);
    setVolumeState(webAudioEngine.getOutputVolume());
  }, []);
  const volumeContextValue = useMemo(() => ({ volume, setVolume }), [volume, setVolume]);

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
  const [isRadioMode, setIsRadioMode] = useState(() => Boolean(initialPersisted.current?.radioSeed));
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
  const [sponsorBlockPreference, setSponsorBlockPreference] = useState<boolean>(() =>
    getStoredSponsorBlockEnabled()
  );
  const sponsorBlockEnabled = canUseAutoMix && (transitionMode === 'automix' || sponsorBlockPreference);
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

  const pendingFreeDowngradeRef = useRef(false);

  // Strictly enforce FREE-tier limits whenever entitlement loads or downgrades (e.g. upon logout).
  // If Pro expires mid-song while audio is actively playing, allow the current track to finish
  // before rebuilding/downgrading the audio engine.
  useEffect(() => {
    if (!canUseAutoMix) {
      if (transitionModeRef.current !== 'off') {
        transitionModeRef.current = 'off';
        setTransitionModeState('off');
      }
      webAudioEngine.setAutoMixEnabled(false);
      if (webAudioEngine.isAttached()) {
        const curAudio = audioRef.current;
        if (curAudio && !curAudio.paused && shouldPlayRef.current) {
          pendingFreeDowngradeRef.current = true;
        } else {
          pendingFreeDowngradeRef.current = false;
          void webAudioEngine.rebuildAudioEngine({
            attachWebAudio: false,
            reason: 'free-tier-downgrade',
          });
        }
      }
    } else {
      pendingFreeDowngradeRef.current = false;
      const preferredMode = getStoredTransitionMode();
      if (preferredMode !== 'off' && transitionModeRef.current === 'off') {
        transitionModeRef.current = preferredMode;
        setTransitionModeState(preferredMode);
      }
      webAudioEngine.setAutoMixEnabled(transitionModeRef.current !== 'off');
    }
    const effectiveDuration = Math.min(getStoredCrossfadeSeconds(), maxCrossfadeSeconds);
    if (crossfadeSecondsRef.current !== effectiveDuration) {
      crossfadeSecondsRef.current = effectiveDuration;
      setCrossfadeSecondsState(effectiveDuration);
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

      activeStreamModeRef.current = 'proxy';
      audio.crossOrigin = 'anonymous';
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

    attemptAutoResumeWithUrl(getAudioPlaybackUrl(savedTrack.videoID, { quality }));

    // Also silently pre-warm the next 3 tracks' 256KB head in backend RAM after 2 seconds
    const nextIds = [
      saved.lastQueue[saved.lastIndex + 1]?.videoID,
      saved.lastQueue[saved.lastIndex + 2]?.videoID,
      saved.lastQueue[saved.lastIndex + 3]?.videoID,
    ].filter((id): id is string => Boolean(id && !id.startsWith('dz_track_') && !id.startsWith('sp_')));
    const coldPrewarmController = new AbortController();
    let coldPrewarmTimer: number | null = null;
    if (nextIds.length > 0) {
      coldPrewarmTimer = window.setTimeout(() => {
        coldPrewarmTimer = null;
        if (!cancelled) {
          void prewarmNextTracks(nextIds, quality, coldPrewarmController.signal);
        }
      }, 2000);
    }

    return () => {
      cancelled = true;
      if (coldPrewarmTimer !== null) {
        window.clearTimeout(coldPrewarmTimer);
      }
      coldPrewarmController.abort();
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
      if (transitionMode === 'automix') return;
      setSponsorBlockPreference(enabled);
      setStoredSponsorBlockEnabled(enabled);
    },
    [openUpgradeModal, transitionMode]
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
  const djMetadataRef = useRef(new Map<string, DjMetadata>());
  const [waveforms, setWaveforms] = useState<Record<string, readonly number[]>>({});
  const saveDjMetadata = useCallback((id: string, data: DjMetadata, local = false) => {
    const entries = djMetadataRef.current;
    const previous = entries.get(id);
    const merged = local && previous && previous.bpm > 0
      ? { ...previous, cue_in: data.cue_in, cue_out: data.cue_out }
      : data;
    entries.delete(id);
    entries.set(id, merged);
    if (entries.size > 20) entries.delete(entries.keys().next().value!);
    setWaveforms(Object.fromEntries([...entries].map(([key, metadata]) => [key, metadata.energy_profile])));
  }, []);
  const djTempoTickRef = useRef<(() => void) | null>(null);
  const completeMixRef = useRef<(() => void) | null>(null);
  const [djTransitionLabel, setDjTransitionLabel] = useState<string | null>(null);
  const [djMixHud, setDjMixHud] = useState<DjMixHudState | null>(null);
  const [harmonicOrderEnabled, setHarmonicOrderEnabledState] = useState<boolean>(() =>
    getStoredHarmonicOrderEnabled()
  );
  const [neuralStemEnabled, setNeuralStemEnabledState] = useState<boolean>(() =>
    getStoredNeuralStemEnabled()
  );
  const [spatial8DEnabled, setSpatial8DEnabledState] = useState<boolean>(() =>
    getStoredSpatial8DEnabled()
  );
  const [stemServerStatus, setStemServerStatus] = useState<StemServerStatus | null>(null);
  const harmonicOrderEnabledRef = useRef<boolean>(harmonicOrderEnabled);
  const neuralStemEnabledRef = useRef<boolean>(neuralStemEnabled);
  const spatial8DEnabledRef = useRef<boolean>(spatial8DEnabled);
  const stemServerStatusRef = useRef<StemServerStatus | null>(stemServerStatus);
  harmonicOrderEnabledRef.current = harmonicOrderEnabled;
  neuralStemEnabledRef.current = neuralStemEnabled;
  spatial8DEnabledRef.current = spatial8DEnabled;
  stemServerStatusRef.current = stemServerStatus;
  const userQueuedUidsRef = useRef<Set<string>>(new Set());
  const harmonicReorderedForRef = useRef<string | null>(null);
  const preparedStemRef = useRef<{
    outVideoId: string;
    inVideoId: string;
    bundle: DecodedStemBundle;
  } | null>(null);
  const stemDecodeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchStemStatus(controller.signal)
      .then((status) => {
        if (!controller.signal.aborted) setStemServerStatus(status);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setStemServerStatus({
            available: false,
            device: 'unavailable',
            reason: 'Chưa cài demucs-mlx',
            model: 'htdemucs',
            active_jobs: 0,
          });
        }
      });
    return () => controller.abort();
  }, []);

  const audioCtxRef = useRef<AudioContext | null>(null);
  const gainNodeRef = useRef<GainNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const corsDisabledRef = useRef(false);
  const activeStreamModeRef = useRef<'offline' | 'direct' | 'proxy'>('direct');
  const nextDeckModeRef = useRef<'offline' | 'direct' | 'proxy'>('direct');
  const [audioBlobCache] = useState(() => new AudioBlobCache());
  const audioPrefetchAbortRef = useRef<AbortController | null>(null);
  const transitionModeRef = useRef<TransitionMode>(transitionMode);
  const crossfadeSecondsRef = useRef<number>(crossfadeSeconds);
  const crossfadeIncomingRef = useRef(false);
  const nextDeckFadeRafRef = useRef<number | null>(null);
  const nextDeckLockScreenTimerRef = useRef<number | null>(null);
  const iosVolumeLockedRef = useRef<boolean>(isIOSHardwareVolumeLocked());

  transitionModeRef.current = transitionMode;
  crossfadeSecondsRef.current = crossfadeSeconds;

  const cancelFadeRaf = useCallback(() => {
    completeMixRef.current = null;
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
    if (!controlledByWebAudio) webAudioEngine.setNativeDeckGain(el, clamped);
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
    djTempoTickRef.current = null;
    setDjTransitionLabel(null);
    setDjMixHud(null);
    stemDecodeAbortRef.current?.abort();
    stemDecodeAbortRef.current = null;
    preparedStemRef.current = null;
    webAudioEngine.stopActiveStemMix();
    webAudioEngine.stopActiveRiser();
    webAudioEngine.resetDjFilters(audioRef.current);
    webAudioEngine.resetDjFilters(nextDeckRef.current);
    if (audioRef.current) audioRef.current.playbackRate = rateRef.current;
    nextDeckSponsorAbortRef.current?.abort();
    nextDeckSponsorAbortRef.current = null;
    nextDeckSponsorRawRef.current = [];
    nextDeckSponsorTimelineRef.current = null;
    applyDeckHighPass('active', 20);
    if (nextDeckRef.current) {
      nextDeckRef.current.muted = true;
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
    return (canUseAutoMixRef.current && transitionModeRef.current !== 'off') || spatial8DEnabledRef.current;
  }, []);

  const setTransitionMode = useCallback(
    (mode: TransitionMode) => {
      const normalizedMode: TransitionMode = mode === 'off' ? 'off' : 'automix';
      if (normalizedMode !== 'off' && !canUseAutoMixRef.current) {
        openUpgradeModal(
          'AutoMix DJ thông minh là tính năng BinMusic Pro. Nâng cấp Pro hoặc nhập License Key để mở khóa.'
        );
        return;
      }
      setStoredTransitionMode(normalizedMode);
      if (normalizedMode === transitionModeRef.current) return;
      stopAndResetNextDeck();
      applyOutputGain(1);
      transitionModeRef.current = normalizedMode;
      sponsorBlockEnabledRef.current = canUseAutoMixRef.current && (normalizedMode !== 'off' || sponsorBlockPreference);
      setTransitionModeState(normalizedMode);
      const needsWebAudio = (canUseAutoMixRef.current && normalizedMode !== 'off') || spatial8DEnabledRef.current;
      webAudioEngine.setAutoMixEnabled(needsWebAudio);
      if (!needsWebAudio) {
        crossfadeIncomingRef.current = false;
        if (webAudioEngine.isAttached()) {
          void webAudioEngine.rebuildAudioEngine({
            attachWebAudio: false,
            reason: 'automix-disabled',
          });
        }
      } else if (needsWebAudio && !webAudioEngine.isAttached()) {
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
    [applyOutputGain, openUpgradeModal, sponsorBlockPreference, stopAndResetNextDeck]
  );

  const setHarmonicOrderEnabled = useCallback((enabled: boolean) => {
    setStoredHarmonicOrderEnabled(enabled);
    harmonicOrderEnabledRef.current = enabled;
    setHarmonicOrderEnabledState(enabled);
  }, []);

  const setNeuralStemEnabled = useCallback((enabled: boolean) => {
    if (enabled && !canUseAutoMixRef.current) {
      openUpgradeModal(
        'Neural Stem DJ (Acapella-over-Beat) là tính năng BinMusic Pro.'
      );
      return;
    }
    setStoredNeuralStemEnabled(enabled);
    neuralStemEnabledRef.current = enabled;
    setNeuralStemEnabledState(enabled);
    if (!enabled) {
      stemDecodeAbortRef.current?.abort();
      stemDecodeAbortRef.current = null;
      preparedStemRef.current = null;
      webAudioEngine.stopActiveStemMix();
    }
  }, [openUpgradeModal]);

  const setSpatial8DEnabled = useCallback((enabled: boolean) => {
    setStoredSpatial8DEnabled(enabled);
    spatial8DEnabledRef.current = enabled;
    setSpatial8DEnabledState(enabled);
    webAudioEngine.setSpatial8DEnabled(enabled);

    const needsWebAudio = (canUseAutoMixRef.current && transitionModeRef.current !== 'off') || enabled;
    webAudioEngine.setAutoMixEnabled(needsWebAudio);
    if (enabled && !webAudioEngine.isAttached()) {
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
          webAudioEngine.setSpatial8DEnabled(true);
          void webAudioEngine.resumeContext({ force: true });
        }
      }
    } else if (!needsWebAudio && webAudioEngine.isAttached()) {
      void webAudioEngine.rebuildAudioEngine({
        attachWebAudio: false,
        reason: 'spatial-8d-disabled',
      });
    } else if (enabled && webAudioEngine.isAttached()) {
      void webAudioEngine.resumeContext({ force: true });
    }
  }, []);

  const setCrossfadeSeconds = useCallback((seconds: number) => {
    if (!canUseAutoMixRef.current) return;
    const requested = Math.min(clampCrossfadeSeconds(seconds), maxCrossfadeRef.current);
    crossfadeSecondsRef.current = requested;
    setCrossfadeSecondsState(requested);
    setStoredCrossfadeSeconds(requested);
  }, []);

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
    if (!needsWebAudio) return false;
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
  const recentPlayedIdsRef = useRef<string[]>(getStoredRecentPlayedIds());
  const stopAfterRef = useRef(false);
  const radioSessionRef = useRef<RadioSession | null>(
    initialPersisted.current?.radioSeed
      ? createRadioSession(initialPersisted.current.radioSeed, initialPersisted.current.radioContinuation)
      : null,
  );
  const isBufferingRef = useRef(false);
  const shouldPlayRef = useRef(false);
  const savedTimeRef = useRef<number>(initialPersisted.current?.lastPosition ?? 0);
  const pendingSeekRef = useRef<number | null>(null);
  const [mediaDuration, setMediaDuration] = useState(0);
  const skipDebounceTimerRef = useRef<number | null>(null);
  const voiceResumeTimerRef = useRef<number | null>(null);
  const stallTimerRef = useRef<number | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const lastPersistStampRef = useRef<number>(0);
  const lastMediaPosSyncAtRef = useRef<number>(0);
  const lastSponsorDurRef = useRef<number>(0);
  const lastSkipTapAtRef = useRef<number>(0);
  const consecutiveTrackFailuresRef = useRef<number>(0);
  const sleepTimerTargetEndRef = useRef<number | null>(null);
  const validPlayRecordedForRef = useRef<string | null>(null);
  const broadcastTabIdRef = useRef<string>(
    `tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  const broadcastChannelRef = useRef<BroadcastChannel | null>(null);
  const lastPausedAtRef = useRef<number>(0);
  const carplayResumeWatchdogRef = useRef<number | null>(null);
  const pausedByDeviceDisconnectRef = useRef<boolean>(false);
  const knownOutputDeviceIdsRef = useRef<Set<string> | null>(null);
  const deviceReconnectTimerRef = useRef<number | null>(null);
  const authoritativeDurationRef = useRef<number>(duration);
  const finishHandledRef = useRef(false);
  const errorGuardRef = useRef(new AudioErrorGuard());
  const reportAudioFailureRef = useRef<() => void>(() => {});
  const failedAttemptRef = useRef(-1);
  const streamQualityRef = useRef<AudioQuality | 'standard'>('high');
  const pendingMediaSkipRef = useRef<MediaSkipTiming | null>(null);
  const playbackLoadTimingRef = useRef<PlaybackLoadTiming | null>(null);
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

    if (stallTimerRef.current !== null) {
      window.clearTimeout(stallTimerRef.current);
      stallTimerRef.current = null;
    }
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const armLoadWatchdog = useCallback((audio: HTMLAudioElement, requestId: number, timeout: number) => {
    if (stallTimerRef.current !== null) return;
    stallTimerRef.current = window.setTimeout(() => {
      stallTimerRef.current = null;
      if (playRequestIdRef.current !== requestId || audioRef.current !== audio || !shouldPlayRef.current) return;
      if (!isSwitchingTrackRef.current && !audio.paused && audio.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return;
      reportAudioFailureRef.current();
    }, timeout);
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
      radioSeed: radioSessionRef.current?.seed,
      radioContinuation: radioSessionRef.current?.cursor,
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
    try {
      if (!Number.isFinite(dur) || dur <= 0) {
        navigator.mediaSession.setPositionState();
        return;
      }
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
    const adLocked = isPlayingAdRef.current;
    const withSkipTiming = (action: MediaSkipAction, skip: () => void) => () => {
      const startedAt = performance.now();
      const hidden = document.hidden;
      const requestId = playRequestIdRef.current;
      const active = playbackLoadTimingRef.current;
      pendingMediaSkipRef.current = { action, hidden, startedAt };
      skip();
      if (playRequestIdRef.current === requestId) {
        pendingMediaSkipRef.current = null;
        reportPlaybackLog({ event: 'media_skip', action, hidden, outcome: 'unavailable' });
      } else if (active?.skip) {
        reportPlaybackLog({
          event: 'media_skip', action: active.skip.action, hidden: active.skip.hidden,
          source: active.source, video_id: active.videoId, outcome: 'superseded',
          elapsed_ms: Math.round(startedAt - active.skip.startedAt),
        });
      }
    };
    registerPlaybackMediaSessionActions([
      [
        'play',
        () => {
          setBrowserAudioSessionType('playback');
          void webAudioEngine.resumeContext({ force: true });
          mediaActionsRef.current.resume(true);
        },
      ],
      ['pause', () => mediaActionsRef.current.pause()],
      ['previoustrack', adLocked ? null : withSkipTiming('previoustrack', () => mediaActionsRef.current.previousTrack(true))],
      ['nexttrack', adLocked ? null : withSkipTiming('nexttrack', () => mediaActionsRef.current.nextTrack(true, true))],
      ['seekto', null],
    ]);
  }, []);

  // -------------------------------------------------------------------------
  // Background mapping for queued Spotify / Deezer tracks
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
      const upcomingSpotifyTracks: Array<{ index: number; track: Track }> = [];
      for (let offset = 1; offset <= 5; offset++) {
        const targetIdx = activeIdx + offset;
        const item = list[targetIdx];
        if (!item?.videoID) continue;
        if (
          item.videoID.startsWith('dz_track_') ||
          item.videoID.startsWith('sp_') ||
          item.needsResolve
        ) {
          upcomingSpotifyTracks.push({ index: targetIdx, track: item });
        }
      }
      if (!upcomingSpotifyTracks.length) return;
      const activeQuality = audioQualityRef.current;
      // Map external IDs after playback starts so the next deck can use the fixed YouTube URL.
      nextPrefetchTimerRef.current = window.setTimeout(() => {
        nextPrefetchTimerRef.current = null;
        if (!shouldPlayRef.current || isPlayingAdRef.current) return;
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
      }, 2000);
    },
    [cancelScheduledPrefetch]
  );

  // -------------------------------------------------------------------------
  // Core Playback Engine
  // -------------------------------------------------------------------------

  const extendAutoplayIfNeeded = useCallback((list: Track[], idx: number) => {
    const session = radioSessionRef.current;
    if (!session || !list[idx] || list.length - 1 - idx > 4) return;
    if (session.pending) return session.pending;
    if (performance.now() < session.retryAt) return;

    const seed = session.cursor || session.requestedSeed === null
      ? session.seed : list[idx];
    if (seed.needsResolve || !/^[A-Za-z0-9_-]{11}$/.test(seed.videoID)) {
      if (list[idx].needsResolve || !/^[A-Za-z0-9_-]{11}$/.test(list[idx].videoID)) return;
      session.seed = list[idx];
    } else {
      if (!session.cursor && session.requestedSeed === seed.videoID) return;
      session.seed = seed;
    }
    const controller = new AbortController();
    radioAbortRef.current = controller;
    setIsFetchingRadio(true);
    const exclude = [...new Set([
      ...list.slice(idx).map(track => track.videoID),
      ...recentPlayedIdsRef.current,
      ...list.slice(0, idx).reverse().map(track => track.videoID),
    ])].filter(id => /^[A-Za-z0-9_-]{11}$/.test(id));

    session.pending = fetchUpNext(session.seed, session.cursor, exclude, session.allowLong, controller.signal)
      .catch(() => ({ tracks: [], continuation: session.cursor }))
      .then(({ tracks, continuation }) => {
        if (controller.signal.aborted || radioSessionRef.current !== session) return;
        session.cursor = continuation;
        const existing = new Set([...queueRef.current.map(track => track.videoID), ...recentPlayedIdsRef.current, ...session.seen]);
        const fresh: Track[] = [];
        const addTracks = (candidates: readonly Track[], limit: number) => {
          for (const track of candidates) {
            if (fresh.length >= limit) break;
            if (existing.has(track.videoID) || !/^[A-Za-z0-9_-]{11}$/.test(track.videoID)) continue;
            existing.add(track.videoID);
            session.seen.add(track.videoID);
            fresh.push(detachTrack(track));
          }
        };
        addTracks(tracks, 20);
        if (fresh.length < 8 && session.searchMatches.length) {
          const clean = (text: string) => text.toLowerCase().replace(/\s*[-–]\s*topic$/, '').trim();
          const artist = clean(session.seed.channelName);
          const matches = session.searchMatches.filter(track =>
            track.duration > 0 && (session.allowLong || track.duration <= 900) && !track.needsResolve &&
            clean(track.title) !== clean(session.seed.title),
          );
          matches.sort((a, b) => Number(clean(b.channelName) === artist) - Number(clean(a.channelName) === artist));
          addTracks(matches, 12);
          session.searchMatches = [];
        }
        session.requestedSeed = fresh.length ? session.seed.videoID : null;
        if (!fresh.length) {
          session.retryAt = performance.now() + 20_000;
          return;
        }
        const updated = [...queueRef.current, ...fresh];
        queueRef.current = updated;
        setQueue(updated);
        persistPlaybackSnapshot();
        prefetchUpcomingQueueTracks(updated, indexRef.current ?? idx, audioQualityRef.current);
      })
      .finally(() => {
        session.pending = null;
        if (radioAbortRef.current === controller) {
          radioAbortRef.current = null;
          setIsFetchingRadio(false);
        }
      });
    return session.pending;
  }, [persistPlaybackSnapshot]);

  const loadActiveSponsorTimeline = useCallback((track: Track, reqId: number, allowIntroSeek: boolean) => {
    if (sponsorBlockEnabledRef.current && canUseAutoMixRef.current && /^[A-Za-z0-9_-]{11}$/.test(track.videoID)) {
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
            allowIntroSeek &&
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
  }, []);

  useEffect(() => {
    if (!sponsorBlockEnabled) {
      activeSponsorAbortRef.current?.abort();
      activeSponsorAbortRef.current = null;
      sponsorOutroAtRef.current = null;
      activeSponsorRawRef.current = [];
      activeSponsorTimelineRef.current = null;
      nextDeckSponsorRawRef.current = [];
      nextDeckSponsorTimelineRef.current = null;
      skippedSegmentIdsRef.current.clear();
    } else if (currentTrack && !activeSponsorAbortRef.current &&
               !isSwitchingTrackRef.current && !isPlayingAdRef.current) {
      loadActiveSponsorTimeline(currentTrack, playRequestIdRef.current, true);
    }
  }, [currentTrack, loadActiveSponsorTimeline, sponsorBlockEnabled]);

  const playTrackAt = useCallback(
    (
      idx: number,
      targetQueue?: Track[],
      forceCacheBust = false,
      resumeSeconds = 0,
      debounceMs = 0,
      skipAdCheck = false,
      userSkipped = false,
      fromMediaSession = false,
      retryQuality?: AudioQuality | 'standard'
    ) => {
      const activeQueue = targetQueue ?? queueRef.current;
      if (idx < 0 || idx >= activeQueue.length) return;

      // Stop work tied to the previous song. An in-flight radio refill can still extend the queue.
      activeStreamAbortRef.current?.abort();
      activeStreamAbortRef.current = null;
      audioPrefetchAbortRef.current?.abort();
      lruCacheAbortRef.current?.abort();
      if (lruCacheTimerRef.current !== null) {
        window.clearTimeout(lruCacheTimerRef.current);
        lruCacheTimerRef.current = null;
      }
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
        !userSkipped &&
        !fromMediaSession &&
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

        // Leverage the 12-15s ad window to pre-warm pending track + next 2 tracks in backend 256KB RAM
        const pendingTrack = activeQueue[idx];
        const activeQuality = audioQualityRef.current;
        if (pendingTrack?.videoID) {
          const adPrewarmIds = [
            pendingTrack.videoID,
            activeQueue[idx + 1]?.videoID,
            activeQueue[idx + 2]?.videoID,
          ].filter((id): id is string => Boolean(id && !id.startsWith('dz_track_') && !id.startsWith('sp_')));
          if (adPrewarmIds.length > 0) {
            void prewarmNextTracks(adPrewarmIds, activeQuality);
          }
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
        webAudioEngine.setNativeDeckGain(audio, 0);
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

      if (pendingFreeDowngradeRef.current && !canUseAutoMixRef.current) {
        pendingFreeDowngradeRef.current = false;
        if (webAudioEngine.isAttached()) {
          void webAudioEngine.rebuildAudioEngine({
            attachWebAudio: false,
            reason: 'free-tier-downgrade-after-track',
          });
        }
      }

      const track = activeQueue[idx];
      if (!forceCacheBust && resumeSeconds <= 0) {
        validPlayRecordedForRef.current = null;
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
      if (!forceCacheBust && resumeSeconds <= 0) {
        setMediaDuration(0);
      }
      activeSponsorRawRef.current = [];
      activeSponsorTimelineRef.current = null;
      skippedSegmentIdsRef.current.clear();

      if (!retryQuality) errorGuardRef.current.reset();
      if (!forceCacheBust && resumeSeconds <= 0) {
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
      lastSponsorDurRef.current = 0;

      const audio = audioRef.current;
      streamQualityRef.current = retryQuality ?? audioQualityRef.current;
      const streamUrl = getAudioPlaybackUrl(track.videoID, {
        quality: streamQualityRef.current,
        cacheBust: forceCacheBust ? Date.now() : undefined,
      });
      isSwitchingTrackRef.current = true;
      webAudioEngine.setSwitchingTrack(true);
      stopAndResetNextDeck();
      syncMediaSessionPlaybackState(true);
      syncMediaSessionPosition(resumeSeconds, track.duration || authoritativeDurationRef.current, rateRef.current);

      const startAudioSrc = (
        src: string, mode: 'offline' | 'proxy', source: PlaybackSource = mode === 'proxy' ? 'network_stream' : 'offline'
      ) => {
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
        playbackLoadTimingRef.current = {
          requestId: reqId,
          startedAt: performance.now(),
          source,
          videoId: track.videoID,
          skip: pendingMediaSkipRef.current ?? (retryQuality ? playbackLoadTimingRef.current?.skip ?? null : null),
        };
        pendingMediaSkipRef.current = null;
        if (audio.getAttribute('src') && audio.getAttribute('src') !== src) {
          try {
            audio.pause();
          } catch {
            // ignore
          }
        }
        audio.src = src;
        audio.playbackRate = rateRef.current;
        // Some background WebKit loads emit neither "waiting" nor "error".
        armLoadWatchdog(audio, reqId, track.duration > 900 ? 22_000 : 15_000);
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
            isSwitchingTrackRef.current = false;
            webAudioEngine.setSwitchingTrack(false);
            // iOS Safari autoplay policy rejection -> immediately release loading spinner and wait for user tap
            if (err?.name === 'NotAllowedError') {
              const timing = playbackLoadTimingRef.current;
              if (timing?.requestId === reqId && timing.skip) {
                reportPlaybackLog({
                  event: 'media_skip', action: timing.skip.action, hidden: timing.skip.hidden,
                  source: timing.source, video_id: timing.videoId, outcome: 'failed',
                  elapsed_ms: Math.round(performance.now() - timing.skip.startedAt),
                });
                playbackLoadTimingRef.current = null;
              }
              shouldPlayRef.current = false;
              isBufferingRef.current = false;
              setIsBuffering(false);
              setIsLoading(false);
              setIsPlaying(false);
              syncMediaSessionPlaybackState(false);
              return;
            }
            reportAudioFailureRef.current();
          });
      };

      const startProxy = () => startAudioSrc(streamUrl, 'proxy');

      const executeStreamLoad = () => {
        if (playRequestIdRef.current !== reqId) return;
        persistPlaybackSnapshot(true);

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
              playTrackAt(idx, updatedQueue, forceCacheBust, resumeSeconds, 0, true, false, fromMediaSession, retryQuality);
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

        const cachedAudio = forceCacheBust ? undefined : audioBlobCache.get(streamUrl);
        if (cachedAudio) {
          startAudioSrc(cachedAudio, 'offline', 'blob_cache');
        } else if ((userSkipped || fromMediaSession) && navigator.onLine) {
          startProxy();
        } else if (!forceCacheBust && hasOfflineTrackSync(track.videoID)) {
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
              startProxy();
            })
            .catch(() => {
              startProxy();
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
              startProxy();
            })
            .catch(() => {
              startProxy();
            });
        } else {
          startProxy();
        }

        loadActiveSponsorTimeline(track, reqId, resumeSeconds <= 0);

        extendAutoplayIfNeeded(activeQueue, idx);
      };

      const nowTap = performance.now();
      const isRapidForegroundSkip =
        userSkipped &&
        !iosVolumeLockedRef.current &&
        !fromMediaSession &&
        !document.hidden &&
        nowTap - lastSkipTapAtRef.current < 450;
      if (userSkipped) {
        lastSkipTapAtRef.current = nowTap;
      }
      const voiceCooldownMs = getVoiceCooldownRemainingMs();
      const effectiveDelayMs =
        fromMediaSession || document.hidden || (iosVolumeLockedRef.current && userSkipped)
          ? 0
          : isRapidForegroundSkip
            ? Math.max(SKIP_DEBOUNCE_MS, debounceMs, voiceCooldownMs)
            : userSkipped
              ? 0
              : Math.max(debounceMs, voiceCooldownMs);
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
      applyDeckGain,
      armLoadWatchdog,
      audioBlobCache,
      bindMediaSessionHandlers,
      stopAndResetNextDeck,
      cancelScheduledPrefetch,
      clearSkipDebounceTimer,
      clearStallAndRetryTimers,
      extendAutoplayIfNeeded,
      loadActiveSponsorTimeline,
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

  const playSingleTrackWithRadio = useCallback((track: Track, searchMatches?: readonly Track[]) => {
    radioAbortRef.current?.abort();
    radioAbortRef.current = null;
    setIsFetchingRadio(false);
    consecutiveTrackFailuresRef.current = 0;
    const detached = detachTrack(track);
    const nextQueue = [detached];
    queueRef.current = nextQueue;
    historyRef.current = [];
    radioSessionRef.current = createRadioSession(detached, null, searchMatches);
    setQueue(nextQueue);
    setIsRadioMode(true);
    playTrackAt(0, nextQueue);
    void extendAutoplayIfNeeded(nextQueue, 0);
  }, [extendAutoplayIfNeeded, playTrackAt]);

  const playPlaylist = useCallback(
    (tracks: Track[], startIndex = 0, shuffled = false) => {
      if (!tracks.length) return;
      radioAbortRef.current?.abort();
      radioAbortRef.current = null;
      radioSessionRef.current = null;
      setIsFetchingRadio(false);
      setIsRadioMode(false);
      consecutiveTrackFailuresRef.current = 0;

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
      consecutiveTrackFailuresRef.current = 0;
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
      if (detached.uid) userQueuedUidsRef.current.add(detached.uid);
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
          radioSeed: radioSessionRef.current?.seed,
          radioContinuation: radioSessionRef.current?.cursor,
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
    audioPrefetchAbortRef.current?.abort();
    abortPendingPrefetches();
    activeStreamAbortRef.current?.abort();
    activeStreamAbortRef.current = null;
    activeSponsorAbortRef.current?.abort();
    activeSponsorAbortRef.current = null;
    radioAbortRef.current?.abort();
    radioAbortRef.current = null;
    radioSessionRef.current = null;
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
      setBrowserAudioSessionType('playback');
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
        if (audio.error) {
          reportAudioFailureRef.current();
          return;
        }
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
        const requestId = playRequestIdRef.current;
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
                  if (playRequestIdRef.current === requestId) reportAudioFailureRef.current();
                }
              }, 2500);
            }
          })
          .catch((err) => {
            if (playRequestIdRef.current !== requestId || err?.name === 'AbortError') return;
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
            reportAudioFailureRef.current();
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
    audioPrefetchAbortRef.current?.abort();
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
      // Prevent crossfade / EQ race condition if user scrubs mid-mix
      if (isCrossfadingRef.current || nextDeckStartedRef.current) {
        stopAndResetNextDeck();
        applyDeckGain('active', 1);
        applyDeckHighPass('active', 20);
        if (audioRef.current) {
          webAudioEngine.resetDjFilters(audioRef.current);
        }
      }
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
        const hasSeekable = audio.readyState >= 1 && audio.seekable && audio.seekable.length > 0;
        if (!hasSeekable) {
          pendingSeekRef.current = clamped;
          if (shouldPlayRef.current) {
            armLoadWatchdog(audio, playRequestIdRef.current, 10_000);
          }
        } else {
          pendingSeekRef.current = null;
          let targetSeek = clamped;
          try {
            const seekableEnd = audio.seekable.end(audio.seekable.length - 1);
            if (Number.isFinite(seekableEnd) && seekableEnd > 1 && targetSeek > seekableEnd - 0.25) {
              targetSeek = Math.max(0, seekableEnd - 0.25);
            }
          } catch {
            // ignore seekable read errors
          }
          try {
            audio.currentTime = targetSeek;
          } catch {
            pendingSeekRef.current = targetSeek;
          }
        }
        if (shouldPlayRef.current) {
          void webAudioEngine.resumeContext({ force: true });
          if (!isCrossfadingRef.current) {
            webAudioEngine.enforceStandardDeckGains(audio);
          }
          if (audio.paused && audio.getAttribute('src')) {
            void audio.play().catch(() => {});
          }
        }
      }
      syncMediaSessionPosition(
        clamped,
        activeDur,
        isBufferingRef.current ? 0 : rateRef.current
      );
      persistPlaybackSnapshot();
    },
    [applyDeckGain, applyDeckHighPass, persistPlaybackSnapshot, stopAndResetNextDeck, syncMediaSessionPosition]
  );

  const nextTrack = useCallback(
    (userInitiated = true, fromMediaSession = false) => {
      if (isPlayingAdRef.current) return;
      const list = queueRef.current;
      if (!list.length) return;
      if (userInitiated) {
        consecutiveTrackFailuresRef.current = 0;
      }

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
          playTrackAt(pick, undefined, false, 0, 0, false, userInitiated, fromMediaSession);
          return;
        }
      }

      const nextIdx = (indexRef.current ?? -1) + 1;
      if (nextIdx < list.length) {
        playTrackAt(nextIdx, undefined, false, 0, 0, false, userInitiated, fromMediaSession);
      } else if (repeatRef.current === 'all' || (userInitiated && !radioSessionRef.current)) {
        playTrackAt(0, undefined, false, 0, 0, false, userInitiated, fromMediaSession);
      } else {
        const session = radioSessionRef.current;
        const playingIndex = indexRef.current;
        const pending = extendAutoplayIfNeeded(list, nextIdx - 1);
        if (!pending) {
          if (!userInitiated) { pause(); seek(0); }
          return;
        }
        if (!userInitiated) setIsLoading(true);
        void pending.then(() => {
          if (radioSessionRef.current !== session || indexRef.current !== playingIndex) return;
          if (queueRef.current[nextIdx]) {
            playTrackAt(nextIdx, undefined, false, 0, 0, false, userInitiated, fromMediaSession);
          } else if (!userInitiated) {
            setIsLoading(false);
            pause();
            seek(0);
          }
        });
      }
    },
    [extendAutoplayIfNeeded, pause, playTrackAt, resume, seek]
  );

  const previousTrack = useCallback(
    (fromMediaSession = false) => {
      if (isPlayingAdRef.current) return;
      const list = queueRef.current;
      if (!list.length) return;
      consecutiveTrackFailuresRef.current = 0;
      const curPos = audioRef.current?.currentTime ?? savedTimeRef.current;
      if (Number.isFinite(curPos) && curPos > 3.0) {
        seek(0);
        return;
      }
      const last = historyRef.current.pop();
      if (last !== undefined && last >= 0 && last < list.length) {
        playTrackAt(last, undefined, false, 0, 0, false, true, fromMediaSession);
        return;
      }
      const prevIdx = (indexRef.current ?? 0) - 1;
      if (prevIdx >= 0) {
        playTrackAt(prevIdx, undefined, false, 0, 0, false, true, fromMediaSession);
      } else if (repeatRef.current === 'all') {
        playTrackAt(list.length - 1, undefined, false, 0, 0, false, true, fromMediaSession);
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
        preservePitch(audioRef.current);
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
    sleepTimerTargetEndRef.current = null;
    setSleepTimerRemaining(null);
    setStopAfterCurrentTrack(false);
    stopAfterRef.current = false;
    applyOutputGain(1);
  }, [applyOutputGain]);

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
    const clampedMins = Math.max(1, minutes);
    sleepTimerTargetEndRef.current = Date.now() + clampedMins * 60_000;
    setSleepTimerRemaining(Math.round(clampedMins * 60));
  }, []);

  const setSleepTimerEndOfTrack = useCallback(() => {
    sleepTimerTargetEndRef.current = null;
    setSleepTimerRemaining(null);
    setStopAfterCurrentTrack(true);
    stopAfterRef.current = true;
    applyOutputGain(1);
  }, [applyOutputGain]);

  useEffect(() => {
    if (sleepTimerRemaining === null) return;
    const timer = window.setInterval(() => {
      const targetEnd = sleepTimerTargetEndRef.current;
      if (targetEnd === null) {
        setSleepTimerRemaining(null);
        return;
      }
      const remainingMs = targetEnd - Date.now();
      if (remainingMs <= 0) {
        sleepTimerTargetEndRef.current = null;
        setSleepTimerRemaining(null);
        pause();
        applyOutputGain(1);
        return;
      }
      // Smooth 5-second linear fade-out before pausing
      if (remainingMs <= 5000 && !isCrossfadingRef.current) {
        applyOutputGain(Math.max(0.02, remainingMs / 5000));
      }
      const nextSec = Math.ceil(remainingMs / 1000);
      setSleepTimerRemaining((prev) => (prev === nextSec ? prev : nextSec));
    }, 250);
    return () => window.clearInterval(timer);
  }, [sleepTimerRemaining !== null, pause, applyOutputGain]);

  // Multi-tab Desktop sync: prevent 2 browser tabs from playing audio simultaneously
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    let channel: BroadcastChannel | null = null;
    try {
      channel = new BroadcastChannel('binmusic_playback_sync');
      broadcastChannelRef.current = channel;
      channel.onmessage = (event: MessageEvent) => {
        const data = event.data as { type?: string; tabId?: string } | null;
        if (!data || data.type !== 'PLAY_STARTED' || data.tabId === broadcastTabIdRef.current) {
          return;
        }
        const curAudio = audioRef.current;
        if (curAudio && !curAudio.paused) {
          pause();
        }
      };
    } catch {
      broadcastChannelRef.current = null;
    }
    return () => {
      if (channel) {
        try {
          channel.close();
        } catch {
          // ignore
        }
      }
      if (broadcastChannelRef.current === channel) {
        broadcastChannelRef.current = null;
      }
    };
  }, [pause]);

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
      if (pendingFreeDowngradeRef.current && !canUseAutoMixRef.current) {
        pendingFreeDowngradeRef.current = false;
        if (webAudioEngine.isAttached()) {
          void webAudioEngine.rebuildAudioEngine({
            attachWebAudio: false,
            reason: 'free-tier-downgrade-on-finish',
          });
        }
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
      const idx = indexRef.current;
      const requestId = playRequestIdRef.current;
      if (audioRef.current !== audio || idx === null || !shouldPlayRef.current ||
          isPlayingAdRef.current || failedAttemptRef.current === requestId) return;
      const track = queueRef.current[idx];
      if (!track) return;

      failedAttemptRef.current = requestId;
      const timing = playbackLoadTimingRef.current;
      if (timing?.requestId === requestId) {
        reportPlaybackLog({
          event: 'stream_error', hidden: document.hidden, source: timing.source,
          video_id: timing.videoId, elapsed_ms: Math.round(performance.now() - timing.startedAt),
        });
      }
      clearStallAndRetryTimers();
      audioPrefetchAbortRef.current?.abort();
      const resumeAt = savedTimeRef.current || (Number.isFinite(audio.currentTime) ? audio.currentTime : 0);
      if (!errorGuardRef.current.registerRetry()) {
        if (timing?.skip) {
          reportPlaybackLog({
            event: 'media_skip', action: timing.skip.action, hidden: timing.skip.hidden,
            source: timing.source, video_id: timing.videoId, outcome: 'failed',
            elapsed_ms: Math.round(performance.now() - timing.skip.startedAt),
          });
        }
        playbackLoadTimingRef.current = null;
        consecutiveTrackFailuresRef.current += 1;
        const message = formatAudioErrorMessage(track.title ?? 'Bài hát', audio.error);
        const list = queueRef.current;
        const nextIndex = list.findIndex((item, index) => index > idx && item.videoID !== track.videoID);
        if (consecutiveTrackFailuresRef.current >= 5) {
          consecutiveTrackFailuresRef.current = 0;
          pause();
          audio.removeAttribute('src');
          audio.load();
          setErrorMessage('Đã tạm dừng phát do 5 bài liên tiếp không thể phát được. Vui lòng kiểm tra kết nối mạng hoặc chọn bài khác.');
          return;
        }
        if (nextIndex !== -1) {
          playTrackAt(nextIndex, list);
        } else {
          pause();
          audio.removeAttribute('src');
          audio.load();
        }
        setErrorMessage(message);
        return;
      }

      isSwitchingTrackRef.current = true;
      webAudioEngine.setSwitchingTrack(true);
      isBufferingRef.current = true;
      setIsBuffering(true);
      setIsLoading(true);
      syncMediaSessionPosition(resumeAt, authoritativeDurationRef.current, 0);
      const quality = streamQualityRef.current === 'saver' ? 'standard' : streamQualityRef.current;
      const retry = () => {
        retryTimerRef.current = null;
        if (!shouldPlayRef.current || playRequestIdRef.current !== requestId || indexRef.current !== idx) return;
        playTrackAt(idx, undefined, true, resumeAt, 0, true, false, false, quality);
      };
      // Avoid waiting on a background timer while the OS owns the playback controls.
      if (document.hidden) retry();
      else retryTimerRef.current = window.setTimeout(retry, AUDIO_RETRY_DELAY_MS);
    };
    reportAudioFailureRef.current = scheduleNetworkRetry;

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

      if (shouldPlayRef.current && retryTimerRef.current === null) {
        armLoadWatchdog(audio, playRequestIdRef.current, STALL_RECOVERY_DELAY_MS);
      }
    };

    const onTimeUpdate = () => {
      if (audioRef.current !== audio || skipDebounceTimerRef.current !== null ||
          failedAttemptRef.current === playRequestIdRef.current) return;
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
        const cfSec = Math.min(maxCrossfadeRef.current, clampCrossfadeSeconds(crossfadeSecondsRef.current));
        const curIdx = indexRef.current;
        const curQueue = queueRef.current;
        const currentPlayingTrack = curIdx !== null ? curQueue[curIdx] : null;
        if (
          currentPlayingTrack?.videoID &&
          validPlayRecordedForRef.current !== currentPlayingTrack.videoID
        ) {
          const validThreshold = baseDur > 0 ? Math.min(15, baseDur * 0.4) : 15;
          if (t >= validThreshold) {
            validPlayRecordedForRef.current = currentPlayingTrack.videoID;
            recentPlayedIdsRef.current = addStoredRecentPlayedId(currentPlayingTrack.videoID);
            recordPickedTrack(currentPlayingTrack);
          }
        }
        const upcomingTrack =
          curIdx !== null && curIdx + 1 < curQueue.length ? curQueue[curIdx + 1] : null;

        if (curIdx !== null && t >= 1.5) {
          void extendAutoplayIfNeeded(curQueue, curIdx);
        }
        djTempoTickRef.current?.();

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

          // Step B: Full Web Audio API AutoMix / Crossfade on BOTH iOS & Desktop (no iOS volume lock limitation!)
          const canControlGain = webAudioEngine.isAttached() || !iosVolumeLockedRef.current;
          if (!canControlGain) {
            if (remaining <= 0.25 && !audio.paused) {
              stopAndResetNextDeck();
              handleTrackFinish();
              return;
            }
          } else {
            const outMetadata = curIdx === null ? undefined : djMetadataRef.current.get(curQueue[curIdx].videoID);
            const inMetadata = djMetadataRef.current.get(upcomingTrack.videoID);
            const sponsorStart = isSponsorProActive
              ? nextDeckSponsorTimelineRef.current?.effectiveStart ?? 0 : 0;
            const rate = rateRef.current;
            const effectiveMode = effectiveEnd < 45 ? 'crossfade' : mode;
            const nearCue = Math.min(effectiveEnd, outMetadata?.best_cue_out_sec || outMetadata?.cue_out || effectiveEnd) - t <= Math.max(24, (cfSec + 5) * rate);
            const plan = nearCue
              ? planDjTransition(outMetadata, inMetadata, effectiveEnd, sponsorStart, rate, effectiveMode, cfSec)
              : null;
            const djPlan = plan?.beatmatched && t > plan.startAt + 0.8
              ? planDjTransition(outMetadata, inMetadata, effectiveEnd, sponsorStart, rate, 'crossfade', cfSec)
              : plan;


            // Wait until Deck B is buffered (readyState >= 2) so starting it has 0ms stutter
            if (
              djPlan && t >= djPlan.startAt - 0.045 &&
              nextDeckVideoIdRef.current === upcomingTrack.videoID &&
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
              const fadeMs = Math.max(1200, Math.min(djPlan.seconds, Math.max(1.2, (remaining - 0.1) / rateRef.current)) * 1000);
              nextDeckFadeDurationRef.current = fadeMs / 1000;
              nextDeckFadeStartAtRef.current = performance.now();
              const outDeck = audioRef.current!;
              const inDeck = nextDeckRef.current;
              preservePitch(outDeck);
              preservePitch(inDeck);
              const rateRatio = djPlan.rateRatio;
              webAudioEngine.setDeckTrimDb(outDeck, outMetadata?.gain_trim_db);
              webAudioEngine.setDeckTrimDb(inDeck, inMetadata?.gain_trim_db);
              webAudioEngine.prepareDjFilters(inDeck, djPlan);
              const capturedIdx = curIdx;
              const capturedQueue = curQueue;
              const outTrackId = curIdx !== null ? curQueue[curIdx]?.videoID : '';
              const inTrackId = upcomingTrack.videoID;

              const completeDeckPromotion = () => {
                cancelFadeRaf();
                djTempoTickRef.current = null;
                setDjTransitionLabel(null);
                setDjMixHud(null);
                webAudioEngine.stopActiveStemMix();
                webAudioEngine.stopActiveRiser();
                webAudioEngine.resetDjFilters(inDeck);
                const oldDeck = audioRef.current;
                const newDeck = nextDeckRef.current;
                const nextIdx =
                  capturedIdx !== null && capturedIdx + 1 < capturedQueue.length
                    ? capturedIdx + 1
                    : null;

                if (oldDeck && newDeck && nextIdx !== null && !newDeck.paused && newDeck.readyState >= 2) {
                  isDeckPromotingRef.current = true;
                  const outgoingBlob = activeBlobUrlRef.current;
                  activeBlobUrlRef.current = null;
                  // 35ms micro-ramp to 0 before pausing oldDeck for zero pop/click (never call oldDeck.load()!)
                  webAudioEngine.fadeOutDeckBeforePause(oldDeck, 35);
                  window.setTimeout(() => {
                    try {
                      if (audioRef.current !== oldDeck) {
                        oldDeck.pause();
                        webAudioEngine.resetDjFilters(oldDeck);
                      }
                    } catch {
                      // ignore
                    } finally {
                      if (outgoingBlob) URL.revokeObjectURL(outgoingBlob);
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
                  setMediaDuration(Number.isFinite(newDeck.duration) ? newDeck.duration : 0);
                  skippedSegmentIdsRef.current.clear();

                  nextDeckSponsorRawRef.current = [];
                  nextDeckSponsorTimelineRef.current = null;
                  isCrossfadingRef.current = false;
                  webAudioEngine.setCrossfading(false);
                  nextDeckStartedRef.current = false;
                  nextDeckVideoIdRef.current = null;
                  nextDeckFadeDurationRef.current = 0;
                  nextDeckFadeStartAtRef.current = 0;
                  finishHandledRef.current = false;
                  preparedStemRef.current = null;
                  applyDeckGain('active', 1);
                  applyDeckHighPass('active', 20);
                  applyDeckGain('next', 0);
                  applyDeckHighPass('next', 20);
                  newDeck.playbackRate = rateRef.current;
                  oldDeck.playbackRate = rateRef.current;

                  playRequestIdRef.current += 1;
                  errorGuardRef.current.reset();
                  streamQualityRef.current = audioQualityRef.current;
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
                  validPlayRecordedForRef.current = null;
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

              const targetStart = djPlan.incomingAt +
                (djPlan.beatmatched ? Math.max(0, t - djPlan.startAt) * rateRatio : 0);

              try {
                if (Math.abs(inDeck.currentTime - targetStart) > 0.045) {
                  inDeck.currentTime = targetStart;
                }
                applyDeckGain('next', 0);
                applyDeckHighPass('next', 20);
                inDeck.muted = false;
                inDeck.playbackRate = rateRef.current * rateRatio;
                void inDeck.play().catch(() => {});
              } catch {
                // fallback if deck play blocked
              }

              cancelFadeRaf();

              // Keep the outgoing deck audible until the incoming deck has started advancing.
              const startHardwareOrRafFade = () => {
                if (!nextDeckStartedRef.current || nextDeckRef.current !== inDeck || audioRef.current !== outDeck) {
                  return;
                }
                const fastestOutgoingRate = rateRef.current * Math.max(1, 1 / rateRatio);
                const liveRemaining = Math.max(0.8, (effectiveEnd - (outDeck.currentTime || t) - 0.1) / fastestOutgoingRate);
                const actualFadeMs = Math.max(1000, Math.min(fadeMs, liveRemaining * 1000));
                nextDeckFadeStartAtRef.current = performance.now();
                completeMixRef.current = completeDeckPromotion;

                if (webAudioEngine.isAttached()) {
                  // Check Neural Stem DJ eligibility (Acapella-over-Beat + Vocal Clash Kill)
                  const stemReady = preparedStemRef.current;
                  const outBpmVal = outMetadata?.bpm || 0;
                  const inBpmVal = inMetadata?.bpm || 0;
                  const bpmCloseForStem =
                    outBpmVal <= 0 || inBpmVal <= 0 || Math.abs(inBpmVal / outBpmVal - 1) <= 0.072;
                  const canRunNeuralStem =
                    neuralStemEnabledRef.current &&
                    audioQualityRef.current !== 'saver' &&
                    repeatRef.current !== 'one' &&
                    effectiveEnd >= 60 &&
                    bpmCloseForStem &&
                    stemReady !== null &&
                    stemReady.outVideoId === outTrackId &&
                    stemReady.inVideoId === inTrackId;

                  let activePlan = djPlan;
                  let scheduled = false;

                  if (canRunNeuralStem && stemReady) {
                    const outOffset = Math.max(0, (outDeck.currentTime || t) - stemReady.bundle.outroStartSec);
                    const stemStarted = webAudioEngine.startNeuralStemMix(
                      stemReady.bundle,
                      outDeck,
                      inDeck,
                      outOffset,
                      actualFadeMs / 1000,
                      rateRatio,
                    );
                    if (stemStarted) {
                      activePlan = {
                        ...djPlan,
                        kind: 'neural_stem_mix',
                        label: 'Stem DJ · Acapella → Beat',
                      };
                      // Mute raw Deck A & keep Deck B muted until handoff at end of stem mix
                      applyDeckGain('active', 0.0001);
                      applyDeckGain('next', 0.0001);
                      try {
                        inDeck.currentTime = stemReady.bundle.introStartSec;
                      } catch {
                        // ignore
                      }
                      scheduled = true;
                    }
                  }

                  if (!scheduled) {
                    const shiftedPlan = {
                      ...djPlan,
                      swapAt: djPlan.swapAt - Math.max(0, outDeck.currentTime - djPlan.startAt) / rateRef.current,
                    };
                    if (djPlan.beatmatched && djPlan.bpm !== null) {
                      const expected = djPlan.incomingAt + Math.max(0, outDeck.currentTime - djPlan.startAt) * rateRatio;
                      if (Math.abs(expected - inDeck.currentTime) > 0.08 && Math.abs(expected - inDeck.currentTime) < 0.7) {
                        try { inDeck.currentTime = expected; } catch { /* Keep playing if the range cannot be sought. */ }
                      }
                    }
                    scheduled = webAudioEngine.scheduleHardwareAutoMixCurve(
                      outDeck,
                      inDeck,
                      actualFadeMs / 1000,
                      true,
                      shiftedPlan,
                    );
                  }

                  if (scheduled) {
                    const hudMeta = formatMixHudSummary(activePlan);
                    const labelParts = [hudMeta.label, hudMeta.bpmText, hudMeta.keyTransition].filter(Boolean);
                    setDjTransitionLabel(labelParts.join(' · '));
                    setDjMixHud({
                      active: true,
                      scenario: activePlan.kind,
                      label: hudMeta.label,
                      bpmText: hudMeta.bpmText,
                      keyTransition: hudMeta.keyTransition,
                      progress: 0,
                      durationSec: actualFadeMs / 1000,
                    });
                    const tickTempo = () => {
                      if (!activePlan.beatmatched || activePlan.bpm === null) return;
                      const progress = Math.min(1, (performance.now() - nextDeckFadeStartAtRef.current) / actualFadeMs);
                      applyDjTempo(outDeck, inDeck, activePlan, progress, rateRef.current);
                    };
                    djTempoTickRef.current = tickTempo;
                    const animateTempo = () => {
                      if (djTempoTickRef.current !== tickTempo) return;
                      tickTempo();
                      nextDeckFadeRafRef.current = window.requestAnimationFrame(animateTempo);
                    };
                    if (activePlan.beatmatched && activePlan.bpm !== null) {
                      nextDeckFadeRafRef.current = window.requestAnimationFrame(animateTempo);
                    }
                    nextDeckLockScreenTimerRef.current = window.setTimeout(() => {
                      nextDeckLockScreenTimerRef.current = null;
                      completeDeckPromotion();
                    }, actualFadeMs);
                    return;
                  }
                }

                // Equal-power fading is also available through native HTML audio volume.
                inDeck.playbackRate = rateRef.current;
                setDjTransitionLabel('Crossfade');
                setDjMixHud({
                  active: true,
                  scenario: 'crossfade',
                  label: 'Crossfade',
                  bpmText: null,
                  keyTransition: null,
                  progress: 0,
                  durationSec: actualFadeMs / 1000,
                });
                const runFadeFrame = (now: number) => {
                  if (!nextDeckStartedRef.current || !nextDeckRef.current || !audioRef.current) return;
                  const elapsed = now - nextDeckFadeStartAtRef.current;
                  const progress = Math.max(0, Math.min(1, elapsed / actualFadeMs));
                  const seconds = actualFadeMs / 1000;
                  const [outGain, inGain] = getDjMixGains(elapsed / 1000, seconds, seconds / 2, false);
                  applyDeckGain('active', outGain);
                  applyDeckGain('next', inGain);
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
                if (isEmittingAudio) {
                  startHardwareOrRafFade();
                } else if (timedOut) {
                  stopAndResetNextDeck();
                  applyDeckGain('active', 1);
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
        if (Math.abs(resolved - lastSponsorDurRef.current) > 0.5) {
          lastSponsorDurRef.current = resolved;
          setDuration(resolved);
          // Recompute SponsorBlock effectiveEnd only when resolved duration actually changes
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
        }
        const nowMs = Date.now();
        if (nowMs - lastMediaPosSyncAtRef.current >= 1000) {
          lastMediaPosSyncAtRef.current = nowMs;
          syncMediaSessionPosition(audio.currentTime, resolved, rateRef.current);
        }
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
        if (!isPlayingAdRef.current) setMediaDuration(audio.duration);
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
      try {
        broadcastChannelRef.current?.postMessage({
          type: 'PLAY_STARTED',
          tabId: broadcastTabIdRef.current,
        });
      } catch {
        // ignore BroadcastChannel errors
      }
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
      if (failedAttemptRef.current === playRequestIdRef.current) return;
      if (audioRef.current !== audio) return;
      consecutiveTrackFailuresRef.current = 0;
      const timing = playbackLoadTimingRef.current;
      if (timing?.requestId === playRequestIdRef.current && !isPlayingAdRef.current) {
        playbackLoadTimingRef.current = null;
        const now = performance.now();
        const elapsedMs = Math.round(now - timing.startedAt);
        if (elapsedMs > 1200) {
          reportPlaybackLog({
            event: 'slow_load', hidden: document.hidden, source: timing.source,
            video_id: timing.videoId, elapsed_ms: elapsedMs, outcome: 'playing',
          });
        }
        if (timing.skip) {
          reportPlaybackLog({
            event: 'media_skip', action: timing.skip.action, hidden: timing.skip.hidden,
            source: timing.source, video_id: timing.videoId, outcome: 'playing',
            elapsed_ms: Math.round(now - timing.skip.startedAt),
          });
        }
      }
      isSwitchingTrackRef.current = false;
      webAudioEngine.setSwitchingTrack(false);
      clearStallAndRetryTimers();
      clearAdWatchdog();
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
          playingTrack.duration <= 900 &&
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
        !audio.paused ||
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
      if (audioRef.current !== audio || failedAttemptRef.current === playRequestIdRef.current ||
          audio.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) return;
      if (!isSwitchingTrackRef.current) clearStallAndRetryTimers();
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
      if (shouldPlayRef.current && audio.paused && !isSwitchingTrackRef.current) {
        const requestId = playRequestIdRef.current;
        audio.play().catch((err) => {
          if (err?.name === 'NotAllowedError' && playRequestIdRef.current === requestId && audioRef.current === audio) {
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
      if (audioRef.current !== audio || !audio.ended || isSwitchingTrackRef.current ||
          skipDebounceTimerRef.current !== null) return;
      if (completeMixRef.current) {
        completeMixRef.current();
        return;
      }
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
      if (audioRef.current !== audio || skipDebounceTimerRef.current !== null) return;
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
      if (isBufferingRef.current || audio.error) scheduleNetworkRetry();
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
    let seekVerifyTimer: number | null = null;
    const clearSeekVerifyTimer = () => {
      if (seekVerifyTimer !== null) {
        window.clearTimeout(seekVerifyTimer);
        seekVerifyTimer = null;
      }
    };

    const onSeeking = () => {
      if (audioRef.current !== audio) return;
      clearSeekVerifyTimer();
      if (!hasSufficientBufferedAhead()) {
        isBufferingRef.current = true;
        setIsBuffering(true);
        if (shouldPlayRef.current) {
          armLoadWatchdog(audio, playRequestIdRef.current, 8_000);
        }
      }
    };

    const onSeeked = () => {
      if (audioRef.current !== audio) return;
      clearSeekVerifyTimer();
      if (audio.readyState >= 3) {
        clearStallAndRetryTimers();
        isBufferingRef.current = false;
        setIsBuffering(false);
        setIsLoading(false);
      }
      if (!shouldPlayRef.current) return;
      void webAudioEngine.resumeContext({ force: true });
      if (!isCrossfadingRef.current) {
        webAudioEngine.enforceStandardDeckGains(audio);
      }
      if (audio.paused && audio.getAttribute('src')) {
        void audio.play().catch(() => {});
      }
      // iOS Safari WebKit guard: after seeking to an unbuffered mid/end range, timeline can
      // advance silently if CoreAudio detached or AudioContext suspended; self-heal after 350ms.
      seekVerifyTimer = window.setTimeout(() => {
        seekVerifyTimer = null;
        if (audioRef.current !== audio || !shouldPlayRef.current) return;
        const ctx = webAudioEngine.getContext();
        if (ctx && (ctx.state as string) !== 'running') {
          void webAudioEngine.resumeContext({ force: true });
        }
        if (!isCrossfadingRef.current) {
          webAudioEngine.enforceStandardDeckGains(audio);
        }
        if (audio.readyState < 2) {
          scheduleNetworkRetry();
        } else if (audio.paused && audio.getAttribute('src')) {
          void audio.play().catch(() => {});
        }
      }, 350);
    };

    audio.addEventListener('seeking', onSeeking);
    audio.addEventListener('seeked', onSeeked);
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
      if (transitionModeRef.current !== 'off') unlockPersistentAudioDecks(audioRef.current);
      if (isWebAudioAutoMixRequired()) {
        ensureWebAudioGraph();
        void webAudioEngine.resumeContext();
      }
    };
    window.addEventListener('pointerdown', unlockAudioCtx, { passive: true });
    window.addEventListener('touchstart', unlockAudioCtx, { passive: true });

    setBrowserAudioSessionType('playback');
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
      clearSeekVerifyTimer();
      audio.removeEventListener('seeking', onSeeking);
      audio.removeEventListener('seeked', onSeeked);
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
    armLoadWatchdog,
    bindMediaSessionHandlers,
    clearSkipDebounceTimer,
    clearStallAndRetryTimers,
    extendAutoplayIfNeeded,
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

  useEffect(() => () => audioBlobCache.clear(), [audioBlobCache]);

  const readyToPrepare = isPlaying && currentTime >= 2.0 && !isBuffering && !isPlayingAd;
  const readyForClientBlob = isPlaying && currentTime >= 4.0 && !isBuffering && !isPlayingAd;
  const next3PrewarmIds = useMemo(() => {
    if (currentIndex === null) return [] as string[];
    const seen = new Set<string>();
    const ids: string[] = [];
    for (let offset = 1; offset <= 3; offset++) {
      const t = queue[currentIndex + offset];
      if (t && !t.needsResolve && /^[A-Za-z0-9_-]{11}$/.test(t.videoID) && !seen.has(t.videoID)) {
        seen.add(t.videoID);
        ids.push(t.videoID);
      }
    }
    return ids;
  }, [currentIndex, queue]);
  const next3PrewarmKey = next3PrewarmIds.join(',');

  // Lightweight backend 256KB RAM prewarm for the next 3 tracks after 2s of stable playback (0 client audio bytes!)
  useEffect(() => {
    if (!readyToPrepare || !next3PrewarmKey || isSwitchingTrackRef.current) return;
    const controller = new AbortController();
    audioPrefetchAbortRef.current = controller;
    void prewarmNextTracks(next3PrewarmKey.split(','), audioQuality, controller.signal);
    return () => controller.abort();
  }, [audioQuality, next3PrewarmKey, readyToPrepare]);

  // Foreground single-track client blob warm (only the immediate next track, after 4s so current track never stalls on 5G)
  const immediateNextTrack =
    currentIndex !== null ? queue[currentIndex + 1] ?? null : null;
  const immediateNextId =
    immediateNextTrack &&
    !immediateNextTrack.needsResolve &&
    /^[A-Za-z0-9_-]{11}$/.test(immediateNextTrack.videoID)
      ? immediateNextTrack.videoID
      : null;
  const immediateNextDur = immediateNextTrack?.duration ?? 0;

  useEffect(() => {
    if (!readyForClientBlob || !immediateNextId || isSwitchingTrackRef.current || document.hidden) return;
    const controller = new AbortController();
    const { signal } = controller;
    const source = getAudioPlaybackUrl(immediateNextId, { quality: audioQuality });
    void audioBlobCache
      .prefetch(source, immediateNextDur > 0 && immediateNextDur <= 900, signal, immediateNextId)
      .then(async () => {
        if (
          transitionMode === 'off' ||
          !canUseAutoMix ||
          document.hidden ||
          signal.aborted ||
          immediateNextDur > 360 ||
          djMetadataRef.current.get(immediateNextId)?.cue_in != null
        ) {
          return;
        }
        const blob = audioBlobCache.getBlob(source);
        if (!blob) return;
        const result = await analyzeDeckAudio(blob, signal);
        if (result && !signal.aborted) saveDjMetadata(immediateNextId, result, true);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [
    audioBlobCache,
    audioQuality,
    canUseAutoMix,
    immediateNextDur,
    immediateNextId,
    readyForClientBlob,
    saveDjMetadata,
    transitionMode,
  ]);

  const djCurrentId = currentTrack?.videoID;
  const djNextId = currentIndex === null ? undefined : queue[currentIndex + 1]?.videoID;
  const djNext3Key = useMemo(() => {
    if (currentIndex === null) return '';
    return queue
      .slice(currentIndex + 1, currentIndex + 4)
      .map((t) => t.videoID)
      .filter((id) => /^[A-Za-z0-9_-]{11}$/.test(id))
      .join(',');
  }, [currentIndex, queue]);

  useEffect(() => {
    if (!readyToPrepare || transitionMode === 'off' || !canUseAutoMix) return;
    const controller = new AbortController();
    const ids = [...new Set([djCurrentId, djNextId].filter((id): id is string =>
      Boolean(id && /^[A-Za-z0-9_-]{11}$/.test(id)),
    ))];
    if (djNext3Key) {
      void prefetchMixProfiles(djNext3Key.split(','), audioQuality, controller.signal).catch(() => {});
    }
    let timer: number | undefined;
    const load = async (pending: string[]) => {
      const retry: string[] = [];
      await Promise.all(pending.map(async (id) => {
        try {
          let result = await fetchMixProfile(id, audioQuality, controller.signal);
          if (controller.signal.aborted) return;
          if (result.status === 'unavailable') {
            result = await fetchDjAnalysis(id, audioQuality, controller.signal);
          }
          if (controller.signal.aborted) return;
          if (result.status === 'pending') retry.push(id);
          if (result.status === 'ready') {
            saveDjMetadata(id, result);
            if (id === djCurrentId && audioRef.current) {
              webAudioEngine.setDeckTrimDb(audioRef.current, result.gain_trim_db);
            }
          }
        } catch {
          // Keep the ordinary AutoMix transition when analysis is unavailable.
        }
      }));
      if (retry.length && !controller.signal.aborted) timer = window.setTimeout(() => void load(retry), 4500);
    };
    const needLoad = ids.filter((id) => {
      const existing = djMetadataRef.current.get(id);
      if (existing && id === djCurrentId && audioRef.current) {
        webAudioEngine.setDeckTrimDb(audioRef.current, existing.gain_trim_db);
      }
      return !existing?.camelot_key && !existing?.outro_start;
    });
    if (needLoad.length) void load(needLoad);
    return () => {
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [audioQuality, canUseAutoMix, djCurrentId, djNext3Key, djNextId, readyToPrepare, saveDjMetadata, transitionMode]);

  // Camelot Harmonic Queue Ordering for upcoming Radio Autoplay tracks (never touches user Play Next items!)
  useEffect(() => {
    if (
      !canUseAutoMix ||
      !harmonicOrderEnabled ||
      transitionMode !== 'automix' ||
      !isRadioMode ||
      isShuffle ||
      currentIndex === null ||
      !djCurrentId ||
      !/^[A-Za-z0-9_-]{11}$/.test(djCurrentId)
    ) {
      return;
    }
    if (harmonicReorderedForRef.current === djCurrentId) return;
    const startIdx = currentIndex + 1;
    const slice = queueRef.current.slice(startIdx, startIdx + 10);
    const radioCandidates = slice.filter(
      (t) =>
        /^[A-Za-z0-9_-]{11}$/.test(t.videoID) &&
        !(t.uid && userQueuedUidsRef.current.has(t.uid)) &&
        t.videoID !== nextDeckVideoIdRef.current
    );
    if (radioCandidates.length < 2) return;

    const controller = new AbortController();
    harmonicReorderedForRef.current = djCurrentId;
    void fetchMixSuggestOrder(
      djCurrentId,
      radioCandidates.map((t) => t.videoID),
      controller.signal,
    )
      .then((res) => {
        if (controller.signal.aborted || !res.ordered?.length) return;
        const orderRank = new Map(res.ordered.map((item, idx) => [item.videoID, idx]));
        setQueue((prev) => {
          const curI = indexRef.current;
          if (curI === null || prev[curI]?.videoID !== djCurrentId) return prev;
          const tailStart = curI + 1;
          const windowTracks = prev.slice(tailStart, tailStart + 10);
          const lockedSlots = new Map<number, Track>();
          const movable: Track[] = [];
          windowTracks.forEach((tr, idx) => {
            if (
              (tr.uid && userQueuedUidsRef.current.has(tr.uid)) ||
              tr.videoID === nextDeckVideoIdRef.current ||
              !orderRank.has(tr.videoID)
            ) {
              lockedSlots.set(idx, tr);
            } else {
              movable.push(tr);
            }
          });
          if (movable.length < 2) return prev;
          movable.sort((a, b) => (orderRank.get(a.videoID) ?? 99) - (orderRank.get(b.videoID) ?? 99));
          let mPtr = 0;
          const reorderedWindow = windowTracks.map((_, idx) =>
            lockedSlots.has(idx) ? lockedSlots.get(idx)! : movable[mPtr++]
          );
          const nextQ = [
            ...prev.slice(0, tailStart),
            ...reorderedWindow,
            ...prev.slice(tailStart + windowTracks.length),
          ];
          queueRef.current = nextQ;
          return nextQ;
        });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [canUseAutoMix, currentIndex, djCurrentId, harmonicOrderEnabled, isRadioMode, isShuffle, transitionMode]);

  // Neural Stem DJ: prepare (A: outro, B: intro) past 25% or <=60s remaining; decode .m4a only at <=25s remaining
  const stemPrepareTriggered =
    duration >= 60 && (currentTime >= duration * 0.25 || duration - currentTime <= 60);
  const stemDecodeWindow =
    duration >= 60 && currentTime > 0 && duration - currentTime <= 25;

  useEffect(() => {
    if (
      !neuralStemEnabled ||
      !stemServerStatus?.available ||
      !canUseAutoMix ||
      transitionMode === 'off' ||
      audioQuality === 'saver' ||
      repeatMode === 'one' ||
      !stemPrepareTriggered ||
      !djCurrentId ||
      !djNextId ||
      !/^[A-Za-z0-9_-]{11}$/.test(djCurrentId) ||
      !/^[A-Za-z0-9_-]{11}$/.test(djNextId)
    ) {
      return;
    }
    const controller = new AbortController();
    void prepareTrackStems(djCurrentId, 'outro', controller.signal).catch(() => {});
    void prepareTrackStems(djNextId, 'intro', controller.signal).catch(() => {});
    return () => controller.abort();
  }, [
    audioQuality,
    canUseAutoMix,
    djCurrentId,
    djNextId,
    neuralStemEnabled,
    repeatMode,
    stemPrepareTriggered,
    stemServerStatus?.available,
    transitionMode,
  ]);

  useEffect(() => {
    if (
      !neuralStemEnabled ||
      !stemServerStatus?.available ||
      !canUseAutoMix ||
      transitionMode === 'off' ||
      audioQuality === 'saver' ||
      repeatMode === 'one' ||
      !stemDecodeWindow ||
      !djCurrentId ||
      !djNextId ||
      !/^[A-Za-z0-9_-]{11}$/.test(djCurrentId) ||
      !/^[A-Za-z0-9_-]{11}$/.test(djNextId)
    ) {
      if (preparedStemRef.current && (preparedStemRef.current.outVideoId !== djCurrentId || preparedStemRef.current.inVideoId !== djNextId)) {
        preparedStemRef.current = null;
      }
      return;
    }
    if (
      preparedStemRef.current &&
      preparedStemRef.current.outVideoId === djCurrentId &&
      preparedStemRef.current.inVideoId === djNextId
    ) {
      return;
    }

    stemDecodeAbortRef.current?.abort();
    const controller = new AbortController();
    stemDecodeAbortRef.current = controller;

    void (async () => {
      try {
        const [outMan, inMan] = await Promise.all([
          fetchTrackStemsManifest(djCurrentId, controller.signal),
          fetchTrackStemsManifest(djNextId, controller.signal),
        ]);
        if (controller.signal.aborted) return;
        const outStem = outMan.stems?.outro;
        const inStem = inMan.stems?.intro;
        if (!outMan.outro_ready || !inMan.intro_ready || !outStem || !inStem) return;

        const [outVoxBuf, outInstBuf, inBeatBuf, inVoxBuf, inInstBuf] = await Promise.all([
          fetchStemArrayBuffer(outStem.vocals_url, controller.signal),
          fetchStemArrayBuffer(outStem.inst_url, controller.signal),
          fetchStemArrayBuffer(inStem.beat_url, controller.signal),
          fetchStemArrayBuffer(inStem.vocals_url, controller.signal),
          fetchStemArrayBuffer(inStem.inst_url, controller.signal),
        ]);
        if (controller.signal.aborted) return;

        const [outroVocals, outroInst, introBeat, introVocals, introInst] = await Promise.all([
          webAudioEngine.decodeAudioBuffer(outVoxBuf),
          webAudioEngine.decodeAudioBuffer(outInstBuf),
          webAudioEngine.decodeAudioBuffer(inBeatBuf),
          webAudioEngine.decodeAudioBuffer(inVoxBuf),
          webAudioEngine.decodeAudioBuffer(inInstBuf),
        ]);
        if (
          controller.signal.aborted ||
          !outroVocals ||
          !outroInst ||
          !introBeat ||
          !introVocals ||
          !introInst
        ) {
          return;
        }
        preparedStemRef.current = {
          outVideoId: djCurrentId,
          inVideoId: djNextId,
          bundle: {
            outroVocals,
            outroInst,
            introBeat,
            introVocals,
            introInst,
            outroStartSec: outStem.start_sec,
            introStartSec: inStem.start_sec,
          },
        };
      } catch {
        // Silently fall back to standard DJ AutoMix if stems aren't ready or fail decode
      }
    })();

    return () => {
      controller.abort();
      if (stemDecodeAbortRef.current === controller) {
        stemDecodeAbortRef.current = null;
      }
    };
  }, [
    audioQuality,
    canUseAutoMix,
    djCurrentId,
    djNextId,
    neuralStemEnabled,
    repeatMode,
    stemDecodeWindow,
    stemServerStatus?.available,
    transitionMode,
  ]);

  const nextTrackIdToWarm = currentIndex === null ? undefined : queue[currentIndex + 1]?.videoID;
  const warmEnd = Math.min(sponsorOutroAtRef.current ?? duration,
    (djCurrentId && djMetadataRef.current.get(djCurrentId)?.cue_out) || duration);
  const isInWarmWindow = warmEnd > 0 && currentTime > 0 && (warmEnd - currentTime) / playbackRate <= 20;
  useEffect(() => {
    if (!isInWarmWindow || !isPlaying || isPlayingAd || !nextTrackIdToWarm ||
        !/^[A-Za-z0-9_-]{11}$/.test(nextTrackIdToWarm)) return;
    const controller = new AbortController();
    void prewarmNextTracks([nextTrackIdToWarm], audioQuality, controller.signal);
    return () => controller.abort();
  }, [audioQuality, djCurrentId, isInWarmWindow, isPlaying, isPlayingAd, nextTrackIdToWarm]);

  const cueOut = djCurrentId ? djMetadataRef.current.get(djCurrentId)?.cue_out : undefined;
  const preloadEnd = Math.min(sponsorOutroAtRef.current ?? duration, cueOut || duration);
  const prepareAutoMixNow = duration > 0 && preloadEnd - currentTime <= Math.max(25, (crossfadeSeconds + 8) * playbackRate);
  useEffect(() => {
    if (transitionMode === 'automix' && !prepareAutoMixNow) return;
    if (!readyToPrepare || transitionMode === 'off' || currentIndex === null ||
        isSwitchingTrackRef.current || isCrossfadingRef.current || nextDeckStartedRef.current) return;

    const list = queue;
    const track = list[currentIndex + 1] ?? (repeatMode === 'all' ? list[0] : undefined);
    const deck = nextDeckRef.current;

    if (!deck || !track || isShuffle || repeatMode === 'one' ||
        !/^[A-Za-z0-9_-]{11}$/.test(track.videoID) || track.needsResolve) {
      if (nextDeckVideoIdRef.current !== null) {
        stopAndResetNextDeck();
      }
      return;
    }

    const src = getAudioPlaybackUrl(track.videoID, { quality: audioQuality });
    // Reuse bytes already buffered when more radio tracks are appended.
    if (nextDeckVideoIdRef.current === track.videoID && deck.getAttribute('src') === src && !deck.error) {
      return;
    }
    stopAndResetNextDeck();
    nextDeckVideoIdRef.current = track.videoID;
    nextDeckModeRef.current = 'proxy';
    applyDeckGain('next', 0);

    const seekToIntro = () => {
      if (nextDeckVideoIdRef.current !== track.videoID || nextDeckRef.current !== deck ||
          deck.getAttribute('src') !== src || nextDeckStartedRef.current) return;
      const duration = Number.isFinite(deck.duration) ? deck.duration : track.duration;
      const timeline = computeSponsorTimeline(nextDeckSponsorRawRef.current, duration);
      nextDeckSponsorTimelineRef.current = timeline;
      if (deck.readyState >= 1) {
        try {
          const metadata = djMetadataRef.current.get(track.videoID);
          deck.currentTime = getDjCueIn(metadata, timeline.effectiveStart);
        } catch {
          // Safari can reject seeking before the stream exposes a seekable range.
        }
      }
    };
    const sponsorController = new AbortController();
    nextDeckSponsorAbortRef.current = sponsorController;
    prepareNextDeck(deck, src, !corsDisabledRef.current, seekToIntro, sponsorController.signal);
    if (sponsorBlockEnabledRef.current && canUseAutoMixRef.current) {
      fetchSponsorBlockSegments(track.videoID, sponsorController.signal).then((result) => {
        if (sponsorController.signal.aborted) return;
        nextDeckSponsorRawRef.current = result.segments || [];
        seekToIntro();
      }).catch(() => {});
    }
  }, [applyDeckGain, audioQuality, currentIndex, isShuffle, queue, readyToPrepare,
    prepareAutoMixNow, repeatMode, stopAndResetNextDeck, transitionMode]);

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
  const getAccuratePlaybackTimeSec = useCallback((userOffsetSec = 0, requirePlaying = true, videoId?: string) => {
    if (videoId && (isPlayingAdRef.current || indexRef.current === null ||
        queueRef.current[indexRef.current]?.videoID !== videoId)) return null;
    const deck = audioRef.current;
    if (!deck || !Number.isFinite(deck.currentTime) || deck.seeking ||
        (requirePlaying && (deck.paused || deck.ended || deck.readyState < 3 ||
          isBufferingRef.current || isSwitchingTrackRef.current))) return null;
    const context = webAudioEngine.isAttached() ? webAudioEngine.getContext() : null;
    const delay = context?.state === 'running' ? context.outputLatency || context.baseLatency || 0.12 : 0.12;
    return deck.currentTime - delay * deck.playbackRate + userOffsetSec;
  }, []);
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
      djTransitionLabel,
      djMixHud,
      harmonicOrderEnabled,
      neuralStemEnabled,
      stemServerStatus,
      waveform: djCurrentId ? waveforms[djCurrentId] : undefined,
      crossfadeSeconds,
      sponsorBlockEnabled: canUseAutoMix && sponsorBlockEnabled,
      spatial8DEnabled,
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
      setHarmonicOrderEnabled,
      setNeuralStemEnabled,
      setCrossfadeSeconds,
      setSponsorBlockEnabled,
      setSpatial8DEnabled,
      setSleepTimer,
      setSleepTimerEndOfTrack,
      cancelSleepTimer,
      showAirPlayPicker,
      getAudioElement,
      getAccuratePlaybackTimeSec,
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
      djTransitionLabel,
      djMixHud,
      harmonicOrderEnabled,
      neuralStemEnabled,
      stemServerStatus,
      djCurrentId,
      waveforms,
      crossfadeSeconds,
      canUseAutoMix,
      sponsorBlockEnabled,
      spatial8DEnabled,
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
      setHarmonicOrderEnabled,
      setNeuralStemEnabled,
      setCrossfadeSeconds,
      setSponsorBlockEnabled,
      setSpatial8DEnabled,
      setSleepTimer,
      setSleepTimerEndOfTrack,
      cancelSleepTimer,
      showAirPlayPicker,
      getAudioElement,
      getAccuratePlaybackTimeSec,
      getAnalyserNode,
      clearError,
    ]
  );

  const progressContextValue = useMemo<PlayerProgressValue>(
    () => ({ currentTime, duration, mediaDuration }),
    [currentTime, duration, mediaDuration]
  );

  return (
    <PlayerContext.Provider value={playerContextValue}>
      <PlayerProgressContext.Provider value={progressContextValue}>
        <PlayerVolumeContext.Provider value={volumeContextValue}>
          {children}
        </PlayerVolumeContext.Provider>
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

export function usePlayerVolume() {
  const context = useContext(PlayerVolumeContext);
  if (!context) throw new Error('usePlayerVolume must be used within PlayerProvider');
  return context;
}
