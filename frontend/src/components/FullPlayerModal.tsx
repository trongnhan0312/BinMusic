import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Airplay,
  ArrowDownCircle,
  AudioWaveform,
  CheckCircle2,
  ChevronDown,
  Crown,
  Gauge,
  ListMusic,
  Loader2,
  Moon,
  Pause,
  Play,
  PlusCircle,
  Repeat,
  Repeat1,
  RotateCcw,
  RotateCw,
  Shuffle,
  SkipBack,
  SkipForward,
} from 'lucide-react';
import { useEntitlement } from '../context/EntitlementContext';
import { useOffline } from '../context/OfflineContext';
import { usePlayer, usePlayerProgress } from '../context/PlayerContext';
import { Track } from '../types/music';
import {
  ArtworkColorPalette,
  extractArtworkColors,
  getCachedArtworkPalette,
  getFallbackArtworkPalette,
} from '../utils/color';
import { formatTime, getThumbnailFallback } from '../utils/time';
import { SyncedLyricsView } from './SyncedLyricsView';
import { AutoMixControls } from './AutoMixControls';
import { AmbientGlass } from './AmbientGlass';
import { MarqueeTitle } from './MarqueeTitle';
import { PlayerVolumeControl } from './PlayerVolumeControl';

const AUTOMIX_BRIDGE_PARTICLES = [
  { left: 6, top: 14, size: 7, dur: 2.3, delay: -0.2, y0: 2, y1: -5, y2: 3, y3: -2, alpha: 0.9 },
  { left: 18, top: 26, size: 9, dur: 2.7, delay: -1.1, y0: -3, y1: 4, y2: -2, y3: 3, alpha: 0.95 },
  { left: 32, top: 18, size: 6, dur: 2.1, delay: -0.7, y0: 4, y1: -3, y2: 2, y3: -4, alpha: 0.85 },
  { left: 48, top: 12, size: 8, dur: 2.5, delay: -1.6, y0: -2, y1: 5, y2: -3, y3: 2, alpha: 0.9 },
  { left: 64, top: 22, size: 5, dur: 1.9, delay: -0.4, y0: 3, y1: -4, y2: 4, y3: -1, alpha: 0.82 },
  { left: 78, top: 16, size: 8, dur: 2.6, delay: -1.9, y0: -4, y1: 2, y2: -4, y3: 3, alpha: 0.92 },
  { left: 12, top: 42, size: 10, dur: 2.8, delay: -0.9, y0: 2, y1: -6, y2: 4, y3: -2, alpha: 0.98 },
  { left: 28, top: 38, size: 6, dur: 2.0, delay: -1.4, y0: -3, y1: 3, y2: -2, y3: 4, alpha: 0.86 },
  { left: 44, top: 44, size: 8, dur: 2.4, delay: -0.3, y0: 5, y1: -3, y2: 5, y3: -2, alpha: 0.92 },
  { left: 58, top: 36, size: 7, dur: 2.2, delay: -1.7, y0: -2, y1: 4, y2: -5, y3: 2, alpha: 0.88 },
  { left: 74, top: 42, size: 9, dur: 2.6, delay: -0.6, y0: 3, y1: -5, y2: 3, y3: -3, alpha: 0.94 },
  { left: 86, top: 32, size: 6, dur: 2.1, delay: -1.3, y0: -4, y1: 3, y2: -3, y3: 2, alpha: 0.84 },
  { left: 8, top: 58, size: 7, dur: 2.4, delay: -1.5, y0: 3, y1: -4, y2: 2, y3: -3, alpha: 0.9 },
  { left: 22, top: 54, size: 11, dur: 2.9, delay: -0.5, y0: -2, y1: 5, y2: -4, y3: 2, alpha: 0.96 },
  { left: 38, top: 60, size: 6, dur: 2.0, delay: -1.8, y0: 4, y1: -2, y2: 4, y3: -2, alpha: 0.85 },
  { left: 52, top: 56, size: 9, dur: 2.5, delay: -0.8, y0: -3, y1: 4, y2: -3, y3: 3, alpha: 0.94 },
  { left: 68, top: 62, size: 7, dur: 2.3, delay: -1.2, y0: 2, y1: -5, y2: 3, y3: -2, alpha: 0.88 },
  { left: 82, top: 54, size: 8, dur: 2.6, delay: -0.1, y0: -4, y1: 2, y2: -4, y3: 2, alpha: 0.9 },
  { left: 16, top: 74, size: 8, dur: 2.5, delay: -1.0, y0: 3, y1: -4, y2: 4, y3: -2, alpha: 0.88 },
  { left: 36, top: 78, size: 9, dur: 2.7, delay: -0.4, y0: -2, y1: 5, y2: -3, y3: 3, alpha: 0.94 },
  { left: 56, top: 74, size: 6, dur: 2.1, delay: -1.6, y0: 4, y1: -3, y2: 2, y3: -4, alpha: 0.84 },
  { left: 76, top: 80, size: 8, dur: 2.4, delay: -0.9, y0: -3, y1: 4, y2: -2, y3: 2, alpha: 0.9 },
] as const;

interface FullPlayerModalProps {
  isOpen: boolean;
  onClose: () => void;
  onOpenQueue: () => void;
  onAddToPlaylist: (track: Track) => void;
  onShowToast: (msg: string) => void;
}

const SPEEDS = [0.75, 1.0, 1.25, 1.5, 2.0];

const FullPlayerSeekSection: React.FC<{
  fallbackDuration: number;
  waveform?: readonly number[];
  disabled?: boolean;
  onSeek: (seconds: number) => void;
}> = React.memo(({ fallbackDuration, waveform, disabled = false, onSeek }) => {
  const { currentTime, duration } = usePlayerProgress();
  const [isDragging, setIsDragging] = useState(false);
  const [dragTime, setDragTime] = useState(0);
  const seekTrackRef = useRef<HTMLDivElement | null>(null);

  const effDuration = duration > 0 ? duration : fallbackDuration;
  const displayedTime = isDragging ? dragTime : currentTime;
  const progressPct =
    effDuration > 0 ? Math.min(100, Math.max(0, (displayedTime / effDuration) * 100)) : 0;

  const waveformBars = useMemo(() => Array.from({ length: 60 }, (_, i) => {
    if (!waveform?.length) return 0.25 + 0.35 * Math.abs(Math.sin(i * 1.82) * Math.cos(i * 0.53));
    const sample = Math.min(waveform.length - 1, Math.floor(i * waveform.length / 60));
    return Math.min(1, Math.max(0.16, waveform[sample]));
  }), [waveform]);

  const computeSeekTime = (clientX: number) => {
    const el = seekTrackRef.current;
    if (!el || effDuration <= 0) return 0;
    const rect = el.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / Math.max(rect.width, 1)));
    return ratio * effDuration;
  };

  const handleSeekPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || effDuration <= 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setIsDragging(true);
    setDragTime(computeSeekTime(e.clientX));
  };

  const handleSeekPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || !isDragging || effDuration <= 0) return;
    setDragTime(computeSeekTime(e.clientX));
  };

  const handleSeekPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDragging) return;
    if (!disabled) {
      const target = computeSeekTime(e.clientX);
      setDragTime(target);
      onSeek(target);
    }
    setIsDragging(false);
  };

  return (
    <div className={`fp-seek-section ${disabled ? 'is-disabled' : ''}`}>
      <div
        ref={seekTrackRef}
        className={`fp-seek-hit ${isDragging ? 'is-dragging' : ''}`}
        style={disabled ? { pointerEvents: 'none', opacity: 0.55 } : undefined}
        onPointerDown={handleSeekPointerDown}
        onPointerMove={handleSeekPointerMove}
        onPointerUp={handleSeekPointerUp}
        onPointerCancel={() => setIsDragging(false)}
        role="slider"
        aria-label="Tua bài hát"
        aria-valuemin={0}
        aria-valuemax={Math.round(effDuration)}
        aria-valuenow={Math.round(Math.min(effDuration, displayedTime))}
        aria-valuetext={formatTime(displayedTime)}
        aria-disabled={disabled || effDuration <= 0}
        tabIndex={disabled || effDuration <= 0 ? -1 : 0}
        onKeyDown={(event) => {
          const steps: Record<string, number> = { ArrowLeft: -5, ArrowDown: -5, ArrowRight: 5, ArrowUp: 5 };
          const target = event.key === 'Home' ? 0 : event.key === 'End' ? effDuration
            : steps[event.key] !== undefined ? displayedTime + steps[event.key] : null;
          if (!disabled && target !== null) {
            event.preventDefault();
            onSeek(Math.min(effDuration, Math.max(0, target)));
          }
        }}
      >
        <svg className="fp-waveform" viewBox="0 0 300 24" preserveAspectRatio="none" aria-hidden="true">
          {waveformBars.map((height, index) => (
            <rect key={index} className={index < progressPct * 0.6 ? 'is-played' : undefined}
              x={index * 5} y={12 - height * 11} width="2.6" height={height * 22} rx="1.3" />
          ))}
        </svg>
        <div className="fp-seek-thumb-position" style={{ transform: `translate3d(${progressPct}%, 0, 0)` }}>
          <div className="fp-seek-thumb" />
        </div>
      </div>

      <div className="fp-time-row">
        <span>{formatTime(displayedTime)}</span>
        <span>{effDuration > 0 ? formatTime(effDuration) : '--:--'}</span>
      </div>
    </div>
  );
});

const FullPlayerLyricsSection: React.FC<{
  track: Track;
  isPlaying: boolean;
  isActivePage: boolean;
  isAudioLoading: boolean;
  getAccuratePlaybackTimeSec: (offset?: number, requirePlaying?: boolean, videoId?: string) => number | null;
  onSeek: (seconds: number) => void;
}> = React.memo(({ track, isPlaying, isActivePage, isAudioLoading, getAccuratePlaybackTimeSec, onSeek }) => {
  const { currentTime, mediaDuration } = usePlayerProgress();
  return (
    <SyncedLyricsView
      key={track.videoID}
      track={track}
      currentTime={isActivePage ? currentTime : 0}
      isPlaying={isPlaying}
      isActivePage={isActivePage}
      isAudioLoading={isAudioLoading}
      audioDuration={mediaDuration}
      getAccuratePlaybackTimeSec={getAccuratePlaybackTimeSec}
      onSeek={onSeek}
    />
  );
});

export const FullPlayerModal: React.FC<FullPlayerModalProps> = React.memo(({
  isOpen,
  onClose,
  onOpenQueue,
  onAddToPlaylist,
  onShowToast,
}) => {
  const {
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
    waveform,
    isPlayingAd,
    currentAd,
    sleepTimerRemaining,
    stopAfterCurrentTrack,
    togglePlayPause,
    seek,
    nextTrack,
    previousTrack,
    toggleShuffle,
    cycleRepeatMode,
    setPlaybackRate,
    cycleQualityMode,

    setSleepTimer,
    setSleepTimerEndOfTrack,
    cancelSleepTimer,
    showAirPlayPicker,
    getAudioElement,
    getAccuratePlaybackTimeSec,
    getAnalyserNode,
  } = usePlayer();

  const { isDownloaded, isDownloading, downloadTrack, removeDownload } = useOffline();
  const { isPro, openUpgradeModal } = useEntitlement();

  const [centerPage, setCenterPage] = useState<0 | 1>(0);
  const [postMixReveal, setPostMixReveal] = useState(false);
  const wasAutoMixVisualRef = useRef(false);
  const incomingMixTrack =
    currentIndex !== null && queue[currentIndex + 1] ? queue[currentIndex + 1] : null;
  const isAutoMixVisual = Boolean(
    !isPlayingAd && transitionMode !== 'off' && djMixHud?.active && incomingMixTrack
  );

  useEffect(() => {
    let timer: number | undefined;
    if (wasAutoMixVisualRef.current && !isAutoMixVisual) {
      setPostMixReveal(true);
      timer = window.setTimeout(() => setPostMixReveal(false), 850);
    } else if (isAutoMixVisual) {
      setPostMixReveal(false);
    }
    wasAutoMixVisualRef.current = isAutoMixVisual;
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [isAutoMixVisual]);
  const [showSpeedMenu, setShowSpeedMenu] = useState(false);
  const [showDjMenu, setShowDjMenu] = useState(false);
  const [showSleepMenu, setShowSleepMenu] = useState(false);
  const [sheetDragY, setSheetDragY] = useState(0);
  const [artworkPalette, setArtworkPalette] = useState<ArtworkColorPalette>(() => {
    const vid = currentTrack?.videoID ?? 'binmusic';
    return getCachedArtworkPalette(vid) ?? getFallbackArtworkPalette(vid);
  });
  const sheetTouchStart = useRef<{ x: number; y: number; offset: number } | null>(null);
  const [isSheetDragging, setIsSheetDragging] = useState(false);
  const [hasEntered, setHasEntered] = useState(false);
  const [isClosing, setIsClosing] = useState(false);
  const closeTimerRef = useRef<number | null>(null);

  const pagerRef = useRef<HTMLDivElement | null>(null);
  const vinylWrapperRef = useRef<HTMLDivElement | null>(null);
  const visualizerCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const paletteRef = useRef<ArtworkColorPalette>(artworkPalette);

  paletteRef.current = artworkPalette;

  // Deferred asynchronous artwork color extraction (150ms delay + idle callback) with RAM/localStorage cache
  useEffect(() => {
    if (!currentTrack) return;
    let active = true;
    const vid = currentTrack.videoID;
    const cached = getCachedArtworkPalette(vid);
    if (cached) {
      setArtworkPalette(cached);
      return;
    }

    const url = getThumbnailFallback(vid, currentTrack.thumbnailURL, 'small');
    setArtworkPalette(getFallbackArtworkPalette(vid));

    let idleId: number | null = null;
    const timerId = window.setTimeout(() => {
      const runExtract = () => {
        extractArtworkColors(url, vid).then((palette) => {
          if (active) {
            setArtworkPalette(palette);
          }
        });
      };
      const ric = (
        window as Window & {
          requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
        }
      ).requestIdleCallback;
      if (typeof ric === 'function') {
        idleId = ric(runExtract, { timeout: 400 });
      } else {
        runExtract();
      }
    }, 150);

    return () => {
      active = false;
      window.clearTimeout(timerId);
      const cic = (window as Window & { cancelIdleCallback?: (id: number) => void })
        .cancelIdleCallback;
      if (idleId !== null && typeof cic === 'function') {
        cic(idleId);
      }
    };
  }, [currentTrack?.videoID, currentTrack?.thumbnailURL]);

  const effDuration = duration > 0 ? duration : currentTrack?.duration ?? 0;

  useEffect(() => {
    if (!isOpen) {
      setShowSpeedMenu(false);
      setShowSleepMenu(false);
      setSheetDragY(0);
    }
  }, [isOpen]);

  // Real-time Audio Visualizer (Radial Spectrum + Bass Shockwave Rings + True Kick Beat Pulse)
  // Paused automatically while buffering/loading so iOS Safari devotes 100% CPU/GPU to audio decode & cover render.
  useEffect(() => {
    const wrapper = vinylWrapperRef.current;
    const canvas = visualizerCanvasRef.current;
    const activePlayback = isOpen && isPlaying && !isBuffering && !isLoading;

    const clearCanvas = () => {
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    };

    if (!activePlayback || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      if (wrapper) {
        wrapper.style.transform = 'translate3d(0, 0, 0) scale(1)';
      }
      clearCanvas();
      return;
    }

    let rafId: number | null = null;
    const analyser = getAnalyserNode();
    const overlay = overlayRef.current;
    const freqData: Uint8Array<ArrayBuffer> | null = analyser
      ? new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount))
      : null;

    // Use only physical frequency bins within the bass range.
    let kickStartBin = 1;
    let kickEndBin = 4;
    if (analyser) {
      const sampleRate = analyser.context.sampleRate || 48000;
      const binHz = sampleRate / analyser.fftSize;
      kickStartBin = Math.max(1, Math.ceil(20 / binHz));
      kickEndBin = Math.min(analyser.frequencyBinCount - 1, Math.max(kickStartBin, Math.floor(140 / binHz)));
    }

    // Bass transient & shockwave state
    let avgBass = 0.22;
    let prevBass = 0;
    let pulseIntensity = 0;
    let lastShockwaveAt = 0;
    const shockwaves: Array<{ radius: number; alpha: number; lineWidth: number }> = [];
    const BAR_COUNT = 56;
    const directions = Array.from({ length: BAR_COUNT }, (_, i) => {
      const angle = (i / BAR_COUNT) * Math.PI * 2 - Math.PI / 2;
      return { x: Math.cos(angle), y: Math.sin(angle) };
    });
    const maxArtworkPulse = 0.045;
    const smoothBars = new Float32Array(BAR_COUNT);

    const tick = (now: number) => {
      if (document.hidden) {
        rafId = null;
        return;
      }
      let targetIntensity = 0;
      let hasLiveAudio = false;

      if (analyser && freqData) {
        analyser.getByteFrequencyData(freqData);

        // Compute kick/bass band energy (45Hz - 155Hz)
        let kickSum = 0;
        let kickCount = 0;
        for (let i = kickStartBin; i <= kickEndBin; i++) {
          kickSum += freqData[i];
          kickCount += 1;
        }
        const bassEnergy = kickCount > 0 ? kickSum / (kickCount * 255) : 0;

        // Check overall audio energy across spectrum to detect real live signal
        let totalSum = 0;
        for (let i = 1; i < Math.min(96, freqData.length); i++) {
          totalSum += freqData[i];
        }
        hasLiveAudio = totalSum > 15;

        if (hasLiveAudio) {
          // Real transient kick detection: triggers cleanly on actual drum/bass hits, stays calm during quiet vocals
          const spike = Math.max(0, bassEnergy - avgBass * 1.03);
          const delta = Math.max(0, bassEnergy - prevBass);
          avgBass = avgBass * 0.9 + bassEnergy * 0.1;
          prevBass = bassEnergy;

          const flux = spike * 5.2 + delta * 3.8;
          const deepPunch = Math.max(0, bassEnergy - 0.36) * 0.48;
          targetIntensity = Math.min(1, Math.pow(Math.min(1, flux + deepPunch), 0.78));

          // Spawn an expanding bass shockwave ring on real kick transients
          if ((spike > 0.045 || delta > 0.07) && bassEnergy > 0.34 && now - lastShockwaveAt > 210) {
            lastShockwaveAt = now;
            shockwaves.push({
              radius: 0,
              alpha: Math.min(0.85, 0.42 + targetIntensity * 0.45),
              lineWidth: 2.2 + targetIntensity * 2.4,
            });
            if (shockwaves.length > 5) shockwaves.shift();
          }

          // Update 44 spectrum bars from real logarithmic frequency bins (bass -> mids -> highs)
          for (let b = 0; b < BAR_COUNT; b++) {
            const norm = b / (BAR_COUNT - 1);
            const binIdx = Math.min(
              freqData.length - 1,
              Math.floor(1 + Math.pow(norm, 1.55) * 110)
            );
            const rawVal = freqData[binIdx] / 255;
            const boosted = Math.min(1, Math.pow(rawVal, 1.12) * 1.18);
            const barLerp = boosted > smoothBars[b] ? 0.55 : 0.18;
            smoothBars[b] += (boosted - smoothBars[b]) * barLerp;
          }
        } else {
          avgBass = avgBass * 0.96;
          prevBass = 0;
          targetIntensity = 0;
          for (let b = 0; b < BAR_COUNT; b++) {
            smoothBars[b] *= 0.85;
          }
        }
      } else {
        // iOS / Lock-Screen-Safe mode (no AudioContext hijack): organic multi-harmonic visual beat while playing
        hasLiveAudio = true;
        const tSec = now / 1000;
        const phraseEnv = 0.45 + 0.55 * Math.pow(0.5 + 0.5 * Math.sin(tSec * 0.42), 1.4);
        const beatPhase = (tSec * 2.08) % 1;
        const kickHit = Math.pow(Math.max(0, 1 - beatPhase * 3.8), 2.4);
        const subHit = Math.pow(Math.max(0, 1 - (((tSec * 2.08 + 0.5) % 1) * 4.2)), 2.6) * 0.45;
        targetIntensity = Math.min(0.88, (kickHit + subHit) * phraseEnv);

        if (kickHit > 0.72 && phraseEnv > 0.65 && now - lastShockwaveAt > 440) {
          lastShockwaveAt = now;
          shockwaves.push({
            radius: 0,
            alpha: 0.55,
            lineWidth: 2.4,
          });
          if (shockwaves.length > 4) shockwaves.shift();
        }

        for (let b = 0; b < BAR_COUNT; b++) {
          const wave =
            0.22 +
            0.42 * Math.abs(Math.sin(tSec * 3.1 + b * 0.34)) +
            0.36 * kickHit * (0.5 + 0.5 * Math.cos(b * 0.52 - tSec * 2.4));
          const boosted = Math.min(0.95, wave * (0.55 + 0.45 * phraseEnv));
          smoothBars[b] += (boosted - smoothBars[b]) * 0.28;
        }
      }

      // Snappy kick pop, smooth ease-out release
      const smoothing = targetIntensity > pulseIntensity ? 0.65 : 0.15;
      pulseIntensity += (targetIntensity - pulseIntensity) * smoothing;
      if (pulseIntensity < 0.004) pulseIntensity = 0;
      overlay?.style.setProperty('--bass-pulse', (hasLiveAudio ? pulseIntensity : 0).toFixed(3));

      const [pr, pg, pb] = paletteRef.current.primary;
      const [sr, sg, sb] = paletteRef.current.secondary;

      // Apply GPU compositor-only beat pulse (no per-frame drop-shadow filter repaints on iOS Safari)
      const scale = 1 + pulseIntensity * maxArtworkPulse;

      if (vinylWrapperRef.current) {
        vinylWrapperRef.current.style.transform = `translate3d(0, 0, 0) scale(${scale.toFixed(4)})`;
      }


      // Draw live radial frequency spectrum + expanding bass shockwave rings on Canvas
      if (canvas) {
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const rect = canvas.getBoundingClientRect();
        const targetW = Math.max(1, Math.round(rect.width * dpr));
        const targetH = Math.max(1, Math.round(rect.height * dpr));
        if (canvas.width !== targetW || canvas.height !== targetH) {
          canvas.width = targetW;
          canvas.height = targetH;
        }
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          const cx = canvas.width * 0.5;
          const cy = canvas.height * 0.5;
          const minDim = Math.min(canvas.width, canvas.height);

          // Leave space for the cover corners even at the peak of a beat.
          const artworkRadius = wrapper
            ? Math.hypot(wrapper.offsetWidth, wrapper.offsetHeight) * 0.5 * (1 + maxArtworkPulse) * dpr
            : 0;
          const maxOuterR = minDim * 0.48;
          const innerR = Math.min(minDim * 0.44, Math.max(minDim * 0.35, artworkRadius + 3 * dpr));
          const maxBarLen = maxOuterR - innerR;


          // 1. Expanding Bass Shockwave Rings (kept strictly within canvas bounds so never clipped)
          for (let i = shockwaves.length - 1; i >= 0; i--) {
            const sw = shockwaves[i];
            sw.radius += 0.024;
            sw.alpha *= 0.91;
            if (sw.alpha < 0.02 || sw.radius > 1) {
              shockwaves.splice(i, 1);
              continue;
            }
            const ringR = innerR + sw.radius * (maxOuterR - innerR);
            ctx.beginPath();
            ctx.arc(cx, cy, ringR, 0, Math.PI * 2);
            ctx.strokeStyle = `rgba(${pr}, ${pg}, ${pb}, ${sw.alpha.toFixed(3)})`;
            ctx.lineWidth = sw.lineWidth * dpr;
            ctx.stroke();
          }

          if (hasLiveAudio) {
            const gradient = ctx.createLinearGradient(cx - maxOuterR, cy - maxOuterR, cx + maxOuterR, cy + maxOuterR);
            gradient.addColorStop(0, `rgb(${Math.round(pr * 0.7 + 76)}, ${Math.round(pg * 0.7 + 76)}, ${Math.round(pb * 0.7 + 76)})`);
            gradient.addColorStop(0.52, '#c8ffeb');
            gradient.addColorStop(1, `rgb(${Math.round(sr * 0.65 + 89)}, ${Math.round(sg * 0.65 + 89)}, ${Math.round(sb * 0.65 + 89)})`);

            const traceWave = (strength: number, base: number) => {
              const points = directions.map((direction, index) => {
                const before = smoothBars[(index + BAR_COUNT - 1) % BAR_COUNT];
                const after = smoothBars[(index + 1) % BAR_COUNT];
                const value = (before + 2 * smoothBars[index] + after) * 0.25;
                const radius = innerR + maxBarLen * (base + strength * value);
                return { x: cx + direction.x * radius, y: cy + direction.y * radius };
              });
              const last = points[BAR_COUNT - 1];
              ctx.moveTo((last.x + points[0].x) * 0.5, (last.y + points[0].y) * 0.5);
              points.forEach((point, index) => {
                const next = points[(index + 1) % BAR_COUNT];
                ctx.quadraticCurveTo(point.x, point.y, (point.x + next.x) * 0.5, (point.y + next.y) * 0.5);
              });
              ctx.closePath();
            };

            // A translucent ribbon and a luminous edge follow the spectrum.
            ctx.save();
            ctx.fillStyle = gradient;
            ctx.globalAlpha = 0.14 + pulseIntensity * 0.14;
            ctx.beginPath();
            traceWave(0.83, 0.13);
            traceWave(0.13, 0);
            ctx.fill('evenodd');

            ctx.strokeStyle = gradient;
            ctx.globalAlpha = 0.22;
            ctx.lineWidth = 4 * dpr;
            ctx.beginPath();
            traceWave(0.83, 0.13);
            ctx.stroke();

            ctx.globalAlpha = 0.86;
            ctx.lineWidth = 1.35 * dpr;
            ctx.stroke();

            // A quiet dotted orbit gives the waveform depth without another glow pass.
            ctx.globalAlpha = 0.38;
            ctx.lineWidth = dpr;
            ctx.lineCap = 'round';
            ctx.setLineDash([dpr, 5 * dpr]);
            ctx.beginPath();
            ctx.arc(cx, cy, Math.min(minDim * 0.492, maxOuterR + 3 * dpr), 0, Math.PI * 2);
            ctx.stroke();
            ctx.restore();
          }
        }
      }

      rafId = window.requestAnimationFrame(tick);
    };

    const startVizLoop = () => {
      if (rafId !== null || document.hidden) return;
      rafId = window.requestAnimationFrame(tick);
    };

    const stopVizLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const onVizVisibilityChange = () => {
      if (document.hidden) {
        stopVizLoop();
      } else {
        startVizLoop();
      }
    };

    document.addEventListener('visibilitychange', onVizVisibilityChange);
    startVizLoop();

    return () => {
      stopVizLoop();
      overlay?.style.removeProperty('--bass-pulse');
      document.removeEventListener('visibilitychange', onVizVisibilityChange);
      clearCanvas();
      if (vinylWrapperRef.current) {
        vinylWrapperRef.current.style.transform = 'translate3d(0, 0, 0) scale(1)';
      }
    };
  }, [isOpen, isPlaying, isBuffering, isLoading, getAnalyserNode, transitionMode]);

  const requestClose = useCallback(() => {
    if (closeTimerRef.current !== null) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      onClose();
      return;
    }
    setHasEntered(true);
    setIsSheetDragging(false);
    setIsClosing(true);
    closeTimerRef.current = window.setTimeout(onClose, 340);
  }, [onClose]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) requestClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, requestClose]);

  useEffect(() => () => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
  }, []);

  if (!isOpen || !currentTrack) return null;

  const handleHeaderTouchStart = (event: React.TouchEvent) => {
    const touch = event.touches[0];
    if (!touch || event.touches.length !== 1 || (event.target as HTMLElement).closest('button')) return;
    sheetTouchStart.current = { x: touch.clientX, y: touch.clientY, offset: 0 };
  };

  const handleHeaderTouchMove = (event: React.TouchEvent) => {
    const gesture = sheetTouchStart.current;
    const touch = event.touches[0];
    if (!gesture || !touch) return;
    const dx = touch.clientX - gesture.x;
    const dy = touch.clientY - gesture.y;
    if (!gesture.offset && Math.abs(dx) > 9 && Math.abs(dx) > Math.abs(dy)) {
      sheetTouchStart.current = null;
      return;
    }
    if (!gesture.offset && dy <= 9) return;
    gesture.offset = Math.max(0, dy);
    setHasEntered(true);
    setIsSheetDragging(true);
    setSheetDragY(gesture.offset * 0.84);
  };

  const handleHeaderTouchEnd = () => {
    const offset = sheetTouchStart.current?.offset ?? 0;
    sheetTouchStart.current = null;
    setIsSheetDragging(false);
    if (offset >= 105) requestClose();
    else setSheetDragY(0);
  };

  const handleHeaderTouchCancel = () => {
    sheetTouchStart.current = null;
    setIsSheetDragging(false);
    setSheetDragY(0);
  };

  const goToPage = (page: 0 | 1) => {
    setCenterPage(page);
    if (pagerRef.current) {
      pagerRef.current.scrollTo({
        left: page * pagerRef.current.clientWidth,
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      });
    }
  };

  const handlePagerScroll = () => {
    const el = pagerRef.current;
    if (!el || el.clientWidth === 0) return;
    const page = el.scrollLeft >= el.clientWidth * 0.5 ? 1 : 0;
    if (page !== centerPage) {
      setCenterPage(page);
    }
  };

  const handleDownloadToggle = async () => {
    if (isDownloading(currentTrack.videoID)) return;
    if (isDownloaded(currentTrack.videoID)) {
      await removeDownload(currentTrack.videoID);
      onShowToast('Đã xóa bản tải Offline');
    } else {
      if (!isPro) {
        openUpgradeModal(
          'Tải nhạc nghe Offline là tính năng dành cho BinMusic Pro. Nâng cấp Pro hoặc nhập License Key để mở khóa.'
        );
        return;
      }
      onShowToast('Đang tải về nghe Offline...');
      try {
        await downloadTrack(currentTrack);
        onShowToast('Đã lưu để nghe Offline');
      } catch {
        onShowToast('Tải Offline thất bại');
      }
    }
  };

  const handleAirPlayClick = async () => {
    const opened = await showAirPlayPicker();
    if (!opened) {
      onShowToast('Chọn loa AirPlay / Bluetooth từ Trung tâm điều khiển iPhone');
    }
  };

  const thumbUrl = getThumbnailFallback(currentTrack.videoID, currentTrack.thumbnailURL, 'high');
  const thumbFallbackUrl = `https://i.ytimg.com/vi/${currentTrack.videoID}/hqdefault.jpg`;
  const thumbSmallUrl = getThumbnailFallback(currentTrack.videoID, currentTrack.thumbnailURL, 'small');
  const hasSleepTimer = sleepTimerRemaining !== null || stopAfterCurrentTrack;
  const downloadingNow = isDownloading(currentTrack.videoID);
  const downloadedNow = isDownloaded(currentTrack.videoID);

  const repeatLabel =
    repeatMode === 'off' ? 'Tắt lặp' : repeatMode === 'all' ? 'Lặp tất' : 'Lặp 1';
  const transitionLabel = transitionMode === 'automix' ? 'AutoMix' : 'Tắt mix';

  const formatSpeed = (rate: number) => `${Number.isInteger(rate) ? rate.toFixed(0) : rate}x`;
  const activeCoverUrl = isPlayingAd && currentAd ? currentAd.cover : thumbUrl;
  const activeSmallCoverUrl = isPlayingAd && currentAd ? currentAd.cover : thumbSmallUrl;
  const activeTitle = isPlayingAd && currentAd ? currentAd.title : currentTrack.title;
  const activeArtist = isPlayingAd && currentAd ? currentAd.subtitle : currentTrack.channelName;

  return (
    <div
      ref={overlayRef}
      className={`full-player-overlay${hasEntered ? " is-settled" : ""}${isSheetDragging ? " is-dragging" : ""}${isClosing ? " is-closing" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label="Trình phát nhạc"
      onAnimationEnd={(event) => { if (event.target === event.currentTarget) setHasEntered(true); }}
      style={{
        transform: sheetDragY > 0 ? `translate3d(0, ${sheetDragY}px, 0)` : undefined,
      }}
    >
      <div className="full-player-bg" aria-hidden="true">
        <AmbientGlass playerPalette={artworkPalette} active={!isClosing && isPlaying} />
        <div className="full-player-bg-scrim" />
      </div>

      <div className={`full-player-shell ${isPlaying && !isBuffering ? 'is-playing' : ''}`}
        style={{ '--fp-track-color': artworkPalette.primary.join(' ') } as React.CSSProperties}>
        {/* Top Header (3-column grid so title is dead-center + swipe-down to dismiss) */}
        <header
          className="fp-header lg-surface-floating"
          onTouchStart={handleHeaderTouchStart}
          onTouchMove={handleHeaderTouchMove}
          onTouchEnd={handleHeaderTouchEnd}
          onTouchCancel={handleHeaderTouchCancel}
        >
          <span className="fp-grabber" aria-hidden="true" />
          <div className="fp-header-left">
            <button type="button" className="icon-hit-btn" onClick={requestClose} aria-label="Thu gọn">
              <ChevronDown size={24} />
            </button>
          </div>

          <div className="fp-header-center">
            <span className="fp-header-kicker">
              {isPlayingAd ? 'QUẢNG CÁO' : centerPage === 1 ? 'LỜI BÀI HÁT' : 'ĐANG PHÁT'}
            </span>
            {isBuffering && <span className="fp-status-pill">Đang đệm mạng...</span>}
            {!isBuffering && (djMixHud?.active || djTransitionLabel) && (
              <div
                className="fp-live-mix-hud"
                role="status"
                aria-live="polite"
                style={{ '--mix-dur': `${Math.max(1.2, djMixHud?.durationSec ?? 6).toFixed(2)}s` } as React.CSSProperties}
              >
                <span className="fp-live-mix-text">
                  {djMixHud
                    ? [djMixHud.label, djMixHud.bpmText, djMixHud.keyTransition].filter(Boolean).join(' · ')
                    : djTransitionLabel}
                </span>
                <span className="fp-live-mix-track" aria-hidden="true">
                  <span key={`${currentTrack.videoID}-${djMixHud?.durationSec ?? 6}`} className="fp-live-mix-fill" />
                </span>
              </div>
            )}
            {!isBuffering && sleepTimerRemaining !== null && (
              <span className="fp-status-pill">Tắt sau {formatTime(sleepTimerRemaining)}</span>
            )}
            {!isBuffering && sleepTimerRemaining === null && stopAfterCurrentTrack && (
              <span className="fp-status-pill">Dừng khi hết bài</span>
            )}
          </div>

          <div className="fp-header-right">
            <button
              type="button"
              className={`icon-hit-btn ${downloadedNow ? 'accent-text' : ''}`}
              onClick={handleDownloadToggle}
              aria-label={downloadedNow ? 'Đã tải Offline' : 'Tải về nghe Offline'}
            >
              {downloadingNow ? (
                <Loader2 size={21} className="spin accent-text" />
              ) : downloadedNow ? (
                <CheckCircle2 size={21} />
              ) : (
                <ArrowDownCircle size={21} />
              )}
            </button>

            <button
              type="button"
              className="icon-hit-btn"
              onClick={() => onAddToPlaylist(currentTrack)}
              aria-label="Thêm vào Playlist"
            >
              <PlusCircle size={21} />
            </button>
          </div>
        </header>

        {/* Swipeable Center Area: Artwork <-> Word-by-Word Lyrics */}
        <div className="fp-center-wrap">
          <div ref={pagerRef} className="fp-pager" onScroll={handlePagerScroll}>
            <div
              className="fp-page fp-page-art"
              onTouchStart={handleHeaderTouchStart}
              onTouchMove={handleHeaderTouchMove}
              onTouchEnd={handleHeaderTouchEnd}
              onTouchCancel={handleHeaderTouchCancel}
            >
              <div className="fp-artwork-stage">
                <canvas
                  ref={visualizerCanvasRef}
                  className="fp-visualizer-canvas"
                  aria-hidden="true"
                />
                {(() => {
                  if (isAutoMixVisual && incomingMixTrack) {
                    const mixDurSec = Math.max(1.2, djMixHud?.durationSec ?? 6);
                    const incomingCoverUrl = getThumbnailFallback(
                      incomingMixTrack.videoID,
                      incomingMixTrack.thumbnailURL,
                      'high'
                    );
                    const incomingFallbackUrl = getThumbnailFallback(
                      incomingMixTrack.videoID,
                      incomingMixTrack.thumbnailURL,
                      'medium'
                    );
                    return (
                      <div
                        key={`${currentTrack.videoID}->${incomingMixTrack.videoID}`}
                        className="fp-automix-stage"
                        aria-label="Hiệu ứng chuyển bài AutoMix"
                        style={{ '--mix-dur': `${mixDurSec.toFixed(2)}s` } as React.CSSProperties}
                      >
                        <div className="fp-automix-card is-outgoing">
                          <div className="vinyl-disc-slot fp-automix-vinyl-tuck" aria-hidden="true">
                            <div className="vinyl-disc" style={{ animationPlayState: 'running' }}>
                              <div className="vinyl-sheen" />
                              <div className="vinyl-label">
                                <img
                                  src={activeSmallCoverUrl}
                                  alt=""
                                  className="vinyl-label-img"
                                  decoding="async"
                                />
                                <div className="vinyl-spindle" />
                              </div>
                            </div>
                          </div>
                          <img
                            src={activeCoverUrl}
                            alt={activeTitle}
                            className="fp-automix-card-img"
                            decoding="async"
                            onError={(e) => {
                              if (e.currentTarget.src !== thumbFallbackUrl) {
                                e.currentTarget.src = thumbFallbackUrl;
                              }
                            }}
                          />
                        </div>

                        <div className="fp-automix-particles" aria-hidden="true">
                          {AUTOMIX_BRIDGE_PARTICLES.map((pt, idx) => (
                            <span
                              key={idx}
                              className="fp-automix-dot"
                              style={{
                                left: `${pt.left}%`,
                                top: `${pt.top}%`,
                                width: `${pt.size * 2.2}px`,
                                height: `${pt.size * 2.2}px`,
                                '--p-dur': `${pt.dur}s`,
                                '--p-delay': `${pt.delay}s`,
                                '--p-y0': `${pt.y0}px`,
                                '--p-y1': `${pt.y1}px`,
                                '--p-y2': `${pt.y2}px`,
                                '--p-y3': `${pt.y3}px`,
                                '--p-alpha': String(pt.alpha),
                              } as React.CSSProperties}
                            />
                          ))}
                        </div>

                        <div className="fp-automix-card is-incoming">
                          <img
                            src={incomingCoverUrl}
                            alt={incomingMixTrack.title}
                            className="fp-automix-card-img"
                            decoding="async"
                            onError={(e) => {
                              if (e.currentTarget.src !== incomingFallbackUrl) {
                                e.currentTarget.src = incomingFallbackUrl;
                              }
                            }}
                          />
                        </div>
                      </div>
                    );
                  }
                  return (
                    <div
                      ref={vinylWrapperRef}
                      className={`vinyl-artwork-wrapper ${isPlaying && !isBuffering && !isLoading ? 'is-playing' : ''} ${postMixReveal ? 'is-post-mix-reveal' : ''}`}
                    >
                      <div className="vinyl-cover-box">
                        <div className="vinyl-disc-slot" aria-hidden="true">
                          <div
                            className="vinyl-disc"
                            style={{
                              animationPlayState:
                                isPlaying && !isBuffering && !isLoading ? 'running' : 'paused',
                            }}
                          >
                            <div className="vinyl-sheen" />
                            <div className="vinyl-label">
                              <img
                                src={activeSmallCoverUrl}
                                alt=""
                                className="vinyl-label-img"
                                decoding="async"
                              />
                              <div className="vinyl-spindle" />
                            </div>
                          </div>
                        </div>
                        <img
                          src={activeCoverUrl}
                          alt={activeTitle}
                          className="fp-artwork"
                          decoding="async"
                          onError={(e) => {
                            if (!isPlayingAd && e.currentTarget.src !== thumbFallbackUrl) {
                              e.currentTarget.src = thumbFallbackUrl;
                            }
                          }}
                        />
                      </div>
                    </div>
                  );
                })()}
              </div>
            </div>

            <div className="fp-page fp-page-lyrics" inert={centerPage !== 1}>
              <FullPlayerLyricsSection
                track={currentTrack}
                isPlaying={isPlaying}
                isActivePage={isOpen && centerPage === 1 && !isPlayingAd}
                isAudioLoading={isLoading || isBuffering}
                getAccuratePlaybackTimeSec={getAccuratePlaybackTimeSec}
                onSeek={seek}
              />
            </div>
          </div>

          <div className="fp-page-dots" role="group" aria-label="Nội dung trình phát">
            <button
              type="button"
              aria-label="Ảnh bìa"
              aria-pressed={centerPage === 0}
              className="fp-page-dot"
              onClick={() => goToPage(0)}
            />
            <button
              type="button"
              aria-label="Lời bài hát"
              aria-pressed={centerPage === 1}
              className="fp-page-dot"
              onClick={() => goToPage(1)}
            />
          </div>
        </div>

        {/* Track Title & Channel (or Audio Ad Banner with Upgrade CTA) */}
        <div className="fp-track-info">
          {isPlayingAd && (
            <div className="fp-ad-cta-row">
              <span className="fp-ad-tag">Quảng cáo</span>
              <button
                type="button"
                className="fp-ad-upgrade-btn"
                onClick={() =>
                  openUpgradeModal(
                    'Nâng cấp lên BinMusic Pro để tắt hoàn toàn quảng cáo âm thanh và mở khóa toàn bộ tính năng cao cấp.'
                  )
                }
              >
                <Crown size={13} />
                <span>Bỏ quảng cáo (Pro)</span>
              </button>
            </div>
          )}
          <h2 className="fp-track-title">
            <MarqueeTitle title={activeTitle} />
          </h2>
          <p className="fp-track-artist">{activeArtist}</p>
        </div>

        {/* Spotify Interactive Seek Bar (isolated high-frequency progress subscriber; disabled during Ad) */}
        <FullPlayerSeekSection
          fallbackDuration={isPlayingAd ? 0 : currentTrack.duration}
          waveform={isPlayingAd ? undefined : waveform}
          disabled={isPlayingAd}
          onSeek={seek}
        />

        {/* Transport Controls: Prev / -15s / Play-Pause / +15s / Next */}
        <div className="fp-transport lg-surface-floating">
          <div className="fp-transport-buttons">
            <button
              type="button"
              className="fp-transport-btn"
              onClick={previousTrack}
              disabled={isPlayingAd}
              aria-label="Bài trước"
            >
              <SkipBack size={20} fill="currentColor" />
            </button>

            <button
              type="button"
              className="fp-transport-btn fp-skip15-btn"
              onClick={() => seek((getAudioElement()?.currentTime ?? 0) - 15)}
              disabled={isPlayingAd || effDuration <= 0}
              aria-label="Lùi 15 giây"
            >
              <RotateCcw size={19} />
              <span className="fp-skip15-num">15</span>
            </button>

            <button
              type="button"
              className="fp-play-circle"
              onClick={togglePlayPause}
              aria-label={isPlayingAd ? (isPlaying ? 'Tạm dừng quảng cáo' : 'Tiếp tục quảng cáo') : isPlaying ? 'Tạm dừng' : 'Phát'}
            >
              {isLoading || isBuffering ? (
                <Loader2 size={22} className="spin" />
              ) : isPlaying ? (
                <Pause size={22} fill="currentColor" />
              ) : (
                <Play size={22} fill="currentColor" style={{ marginLeft: 2 }} />
              )}
            </button>

            <button
              type="button"
              className="fp-transport-btn fp-skip15-btn"
              onClick={() => seek((getAudioElement()?.currentTime ?? 0) + 15)}
              disabled={isPlayingAd || effDuration <= 0}
              aria-label="Tua tới 15 giây"
            >
              <RotateCw size={19} />
              <span className="fp-skip15-num">15</span>
            </button>

            <button
              type="button"
              className="fp-transport-btn"
              onClick={() => nextTrack(true)}
              disabled={isPlayingAd}
              aria-label="Bài tiếp theo"
            >
              <SkipForward size={20} fill="currentColor" />
            </button>
          </div>
          <PlayerVolumeControl />
        </div>

        {/* Secondary Single-Line Pills (4 columns): Shuffle, Repeat, Crossfade Mix & Quality */}
        <div className="fp-secondary-row">
          <button
            type="button"
            className={`fp-pill-btn ${isShuffle ? 'is-active' : ''}`}
            onClick={toggleShuffle}
          >
            <Shuffle size={13} className="shrink-0" />
            <span>Trộn bài</span>
          </button>

          <button
            type="button"
            className={`fp-pill-btn ${repeatMode !== 'off' ? 'is-active' : ''}`}
            onClick={cycleRepeatMode}
          >
            {repeatMode === 'one' ? (
              <Repeat1 size={13} className="shrink-0" />
            ) : (
              <Repeat size={13} className="shrink-0" />
            )}
            <span>{repeatLabel}</span>
          </button>

          <div className="fp-util-anchor">
            <button type="button" className={`fp-pill-btn ${transitionMode !== 'off' ? 'is-active' : ''}`}
              onClick={() => {
                setShowSpeedMenu(false);
                setShowSleepMenu(false);
                setShowDjMenu(open => !open);
              }} aria-label="Chuyển tiếp bài hát" aria-expanded={showDjMenu}>
              <AudioWaveform size={13} className="shrink-0" />
              <span>{transitionLabel}</span>
            </button>
            {showDjMenu && <div className="fp-popover fp-dj-menu"><AutoMixControls /></div>}
          </div>

          <button
            type="button"
            className={`fp-pill-btn ${audioQuality === 'saver' ? 'is-active' : ''}`}
            onClick={() => {
              if (!isPro) {
                cycleQualityMode();
                return;
              }
              const nextMode =
                qualityMode === 'auto' ? 'high' : qualityMode === 'high' ? 'saver' : 'auto';
              cycleQualityMode();
              if (nextMode === 'auto') {
                onShowToast('Chất lượng Tự động (Auto) — Tối ưu theo tốc độ mạng');
              } else if (nextMode === 'high') {
                onShowToast('Khóa chất lượng HQ (128k)');
              } else {
                onShowToast('Khóa chất lượng 4G (48k — Tải siêu nhanh)');
              }
            }}
            aria-label="Chuyển chế độ chất lượng âm thanh Auto / HQ 128k / 4G 48k"
          >
            <Gauge size={13} className="shrink-0" />
            <span>
              {qualityMode === 'auto'
                ? audioQuality === 'high'
                  ? 'Auto · 128k'
                  : 'Auto · 48k'
                : qualityMode === 'high'
                  ? 'HQ 128k'
                  : '4G 48k'}
            </span>
          </button>
        </div>

        {/* Bottom Utility Row (4 items matching iOS): Speed, AirPlay, Sleep Timer, Queue */}
        <div className="fp-utility-row fp-utility-row-4">
          <div className="fp-util-anchor">
            <button
              type="button"
              className={`fp-util-btn ${playbackRate !== 1 ? 'is-active' : ''}`}
              onClick={() => {
                setShowDjMenu(false);
                setShowSleepMenu(false);
                setShowSpeedMenu((v) => !v);
              }}
            >
              <span className="fp-speed-badge">{formatSpeed(playbackRate)}</span>
              <span>Tốc độ / Pitch</span>
            </button>

            {showSpeedMenu && (
              <div className="fp-popover">
                {SPEEDS.map((spd) => (
                  <button
                    key={spd}
                    type="button"
                    className={`fp-popover-item ${playbackRate === spd ? 'is-active' : ''}`}
                    onClick={() => {
                      setPlaybackRate(spd);
                      setShowSpeedMenu(false);
                    }}
                  >
                    {formatSpeed(spd)}
                  </button>
                ))}
              </div>
            )}
          </div>

          <button
            type="button"
            className="fp-util-btn accent-text"
            onClick={handleAirPlayClick}
            aria-label="Chọn loa AirPlay / Bluetooth"
          >
            <Airplay size={20} />
            <span>Loa</span>
          </button>

          <div className="fp-util-anchor">
            <button
              type="button"
              className={`fp-util-btn ${hasSleepTimer ? 'is-active' : ''}`}
              onClick={() => {
                setShowDjMenu(false);
                setShowSpeedMenu(false);
                setShowSleepMenu((v) => !v);
              }}
            >
              <Moon size={18} />
              <span>
                {sleepTimerRemaining !== null
                  ? formatTime(sleepTimerRemaining)
                  : stopAfterCurrentTrack
                    ? 'Hết bài'
                    : 'Hẹn giờ'}
              </span>
            </button>

            {showSleepMenu && (
              <div className="fp-popover">
                {[15, 30, 45, 60].map((mins) => (
                  <button
                    key={mins}
                    type="button"
                    className="fp-popover-item"
                    onClick={() => {
                      setSleepTimer(mins);
                      setShowSleepMenu(false);
                    }}
                  >
                    {mins} phút
                  </button>
                ))}
                <button
                  type="button"
                  className="fp-popover-item"
                  onClick={() => {
                    setSleepTimerEndOfTrack();
                    setShowSleepMenu(false);
                  }}
                >
                  Hết bài này
                </button>
                {hasSleepTimer && (
                  <button
                    type="button"
                    className="fp-popover-item is-danger"
                    onClick={() => {
                      cancelSleepTimer();
                      setShowSleepMenu(false);
                    }}
                  >
                    Tắt hẹn giờ
                  </button>
                )}
              </div>
            )}
          </div>

          {isPro && (
            <button type="button" className="fp-util-btn" onClick={onOpenQueue}>
              <ListMusic size={18} />
              <span>Hàng chờ</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
});
