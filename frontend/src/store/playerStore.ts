import { prefetchTrackStreams } from '../services/api';
import { AudioQuality, AudioQualityMode, Track } from '../types/music';

export const AUDIO_QUALITY_KEY = 'binmusic_audio_quality';
export const AUDIO_QUALITY_MODE_KEY = 'binmusic_audio_quality_mode';
export const PLAYBACK_STATE_KEY = 'binmusic_last_playback_state';

export const SKIP_DEBOUNCE_MS = 250;
export const AUTO_DOWNGRADE_STALL_MS = 3500;
export const STALL_RECOVERY_DELAY_MS = 5000;
export const PERSIST_INTERVAL_MS = 3000;
export const RETRY_BACKOFF_DELAYS_MS = [1000, 2000, 4000, 8000, 8000] as const;

export interface NetworkConnectionLike {
  effectiveType?: string;
  downlink?: number;
  saveData?: boolean;
  addEventListener?: EventTarget['addEventListener'];
  removeEventListener?: EventTarget['removeEventListener'];
}

export function getNetworkConnection(): NetworkConnectionLike | null {
  if (typeof navigator === 'undefined') return null;
  const nav = navigator as Navigator & {
    connection?: NetworkConnectionLike;
    mozConnection?: NetworkConnectionLike;
    webkitConnection?: NetworkConnectionLike;
  };
  return nav.connection || nav.mozConnection || nav.webkitConnection || null;
}

export function detectNetworkQuality(): AudioQuality {
  const conn = getNetworkConnection();
  if (!conn) return 'high';
  if (conn.saveData) return 'saver';
  const eff = (conn.effectiveType || '').toLowerCase();
  if (eff === 'slow-2g' || eff === '2g' || eff === '3g') {
    return 'saver';
  }
  if (typeof conn.downlink === 'number' && conn.downlink > 0 && conn.downlink < 2.0) {
    return 'saver';
  }
  return 'high';
}

export function shouldUseFastStartSaverQuality(mode: AudioQualityMode): boolean {
  if (mode === 'saver') return true;
  if (mode === 'high') return false;
  return detectNetworkQuality() === 'saver';
}

export function getStoredAudioQualityMode(): AudioQualityMode {
  try {
    const saved = localStorage.getItem(AUDIO_QUALITY_MODE_KEY)?.trim().toLowerCase();
    if (saved === 'high' || saved === 'saver' || saved === 'auto') {
      return saved;
    }
    return 'auto';
  } catch {
    return 'auto';
  }
}

export function setStoredAudioQualityMode(mode: AudioQualityMode): void {
  try {
    localStorage.setItem(AUDIO_QUALITY_MODE_KEY, mode);
  } catch {
    // ignore storage quota errors
  }
}

export interface PersistedPlaybackState {
  lastQueue: Track[];
  lastIndex: number;
  lastPosition: number;
  wasPlayingBeforeSuspend: boolean;
  updatedAt: number;
}

export function getStoredAudioQuality(): AudioQuality {
  const mode = getStoredAudioQualityMode();
  if (mode === 'high') return 'high';
  if (mode === 'saver') return 'saver';
  return detectNetworkQuality();
}

export function setStoredAudioQuality(quality: AudioQuality): void {
  try {
    localStorage.setItem(AUDIO_QUALITY_KEY, quality);
  } catch {
    // ignore storage quota errors
  }
}

export function savePersistedPlaybackState(state: PersistedPlaybackState): void {
  try {
    if (!state.lastQueue.length || state.lastIndex < 0 || state.lastIndex >= state.lastQueue.length) {
      return;
    }
    // Keep up to 80 tracks around active index so localStorage never overflows
    const MAX_SAVED_TRACKS = 80;
    let savedQueue = state.lastQueue;
    let savedIndex = state.lastIndex;
    if (savedQueue.length > MAX_SAVED_TRACKS) {
      const start = Math.max(0, Math.min(savedIndex - 20, savedQueue.length - MAX_SAVED_TRACKS));
      savedQueue = savedQueue.slice(start, start + MAX_SAVED_TRACKS);
      savedIndex = savedIndex - start;
    }
    const payload: PersistedPlaybackState = {
      lastQueue: savedQueue,
      lastIndex: savedIndex,
      lastPosition: Number.isFinite(state.lastPosition) && state.lastPosition >= 0 ? state.lastPosition : 0,
      wasPlayingBeforeSuspend: Boolean(state.wasPlayingBeforeSuspend),
      updatedAt: Date.now(),
    };
    localStorage.setItem(PLAYBACK_STATE_KEY, JSON.stringify(payload));
  } catch {
    // ignore storage quota errors
  }
}

export function loadPersistedPlaybackState(): PersistedPlaybackState | null {
  try {
    const raw = localStorage.getItem(PLAYBACK_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedPlaybackState>;
    if (
      !Array.isArray(parsed.lastQueue) ||
      parsed.lastQueue.length === 0 ||
      typeof parsed.lastIndex !== 'number' ||
      parsed.lastIndex < 0 ||
      parsed.lastIndex >= parsed.lastQueue.length
    ) {
      return null;
    }
    return {
      lastQueue: parsed.lastQueue,
      lastIndex: parsed.lastIndex,
      lastPosition:
        typeof parsed.lastPosition === 'number' && Number.isFinite(parsed.lastPosition) && parsed.lastPosition >= 0
          ? parsed.lastPosition
          : 0,
      wasPlayingBeforeSuspend: Boolean(parsed.wasPlayingBeforeSuspend),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function clearPersistedPlaybackState(): void {
  try {
    localStorage.removeItem(PLAYBACK_STATE_KEY);
  } catch {
    // ignore
  }
}

export function resetAudioElement(
  audio: HTMLAudioElement | null,
  preloadMode: '' | 'none' | 'metadata' | 'auto' = 'metadata'
): void {
  if (!audio) return;
  try {
    audio.pause();
    audio.src = '';
    audio.removeAttribute('src');
    audio.preload = preloadMode;
    audio.load();
  } catch {
    // ignore
  }
}

/**
 * Aggressively releases an idle/secondary HTMLAudioElement so iOS Safari frees its
 * hardware audio decoder immediately before loading the next track.
 */
export function releaseInactiveAudioDeck(deck: HTMLAudioElement | null): void {
  resetAudioElement(deck, 'metadata');
}

export interface PlaybackErrorState {
  consecutiveErrors: number;
  lastErrorMessage: string | null;
}

export function formatAudioErrorMessage(trackTitle: string, mediaError: MediaError | null): string {
  const code = mediaError?.code;
  const label =
    code === 1
      ? 'MEDIA_ERR_ABORTED'
      : code === 2
        ? 'MEDIA_ERR_NETWORK'
        : code === 3
          ? 'MEDIA_ERR_DECODE'
          : code === 4
            ? 'MEDIA_ERR_SRC_NOT_SUPPORTED'
            : 'UNKNOWN';

  if (code !== undefined) {
    return `Không thể phát "${trackTitle}" (Mã lỗi audio: ${code} - ${label}).`;
  }
  return `Không thể phát "${trackTitle}". Vui lòng thử bài khác hoặc kiểm tra kết nối.`;
}

export class AudioErrorGuard {
  consecutiveErrors = 0;

  reset(): void {
    this.consecutiveErrors = 0;
  }

  /**
   * Exponential backoff retry guard: up to 5 attempts (1s, 2s, 4s, 8s, 8s).
   */
  registerRetry(): { shouldRetry: boolean; delayMs: number; attempt: number } {
    const attempt = this.consecutiveErrors + 1;
    if (attempt > RETRY_BACKOFF_DELAYS_MS.length) {
      return { shouldRetry: false, delayMs: 0, attempt };
    }
    this.consecutiveErrors = attempt;
    return {
      shouldRetry: true,
      delayMs: RETRY_BACKOFF_DELAYS_MS[attempt - 1],
      attempt,
    };
  }
}

export function prefetchUpcomingQueueTracks(
  queue: Track[],
  activeIndex: number,
  quality: AudioQuality = getStoredAudioQuality()
): void {
  const upcomingIds: string[] = [];
  for (let offset = 1; offset <= 2; offset++) {
    const idx = activeIndex + offset;
    if (idx < queue.length && queue[idx]?.videoID) {
      upcomingIds.push(queue[idx].videoID);
    }
  }
  if (upcomingIds.length > 0) {
    prefetchTrackStreams(upcomingIds, true, quality).catch(() => {});
  }
}

export type TransitionMode = 'automix' | 'crossfade' | 'off';

const TRANSITION_MODE_KEY = 'binmusic_transition_mode';
const CROSSFADE_STORAGE_KEY = 'binmusic_crossfade_seconds';

export const MIN_CROSSFADE_SECONDS = 1;
export const MAX_CROSSFADE_SECONDS = 12;

export function clampCrossfadeSeconds(seconds: number): number {
  const rounded = Math.round(Number(seconds) || 6);
  return Math.max(MIN_CROSSFADE_SECONDS, Math.min(MAX_CROSSFADE_SECONDS, rounded));
}

export function getStoredTransitionMode(): TransitionMode {
  try {
    const raw = localStorage.getItem(TRANSITION_MODE_KEY)?.trim().toLowerCase();
    if (raw === 'automix' || raw === 'crossfade' || raw === 'off') {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return 'automix';
}

export function setStoredTransitionMode(mode: TransitionMode): void {
  try {
    localStorage.setItem(TRANSITION_MODE_KEY, mode);
  } catch {
    // ignore storage errors
  }
}

export function getNextTransitionMode(current: TransitionMode): TransitionMode {
  if (current === 'automix') return 'crossfade';
  if (current === 'crossfade') return 'off';
  return 'automix';
}

export function getStoredCrossfadeSeconds(): number {
  try {
    const raw = localStorage.getItem(CROSSFADE_STORAGE_KEY);
    if (raw === null) return 6;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= MIN_CROSSFADE_SECONDS && parsed <= MAX_CROSSFADE_SECONDS) {
      return Math.round(parsed);
    }
  } catch {
    // ignore storage errors
  }
  return 6;
}

export function setStoredCrossfadeSeconds(seconds: number): void {
  try {
    localStorage.setItem(CROSSFADE_STORAGE_KEY, String(clampCrossfadeSeconds(seconds)));
  } catch {
    // ignore storage errors
  }
}

const SPONSORBLOCK_ENABLED_KEY = 'binmusic_sponsorblock_enabled';

export function getStoredSponsorBlockEnabled(): boolean {
  try {
    const raw = localStorage.getItem(SPONSORBLOCK_ENABLED_KEY);
    if (raw === null) return true; // enabled by default
    return raw !== '0' && raw !== 'false';
  } catch {
    return true;
  }
}

export function setStoredSponsorBlockEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(SPONSORBLOCK_ENABLED_KEY, enabled ? '1' : '0');
  } catch {
    // ignore storage errors
  }
}

const SONGS_SINCE_LAST_AD_KEY = 'binmusic_songs_since_last_ad';
const SKIPS_SINCE_LAST_AD_KEY = 'binmusic_skips_since_last_ad';
const RECENT_PLAYED_IDS_KEY = 'binmusic_recent_played_ids_v1';
const MAX_RECENT_PLAYED_IDS = 50;

export function getStoredRecentPlayedIds(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_PLAYED_IDS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      .slice(0, MAX_RECENT_PLAYED_IDS);
  } catch {
    return [];
  }
}

export function addStoredRecentPlayedId(videoID: string): string[] {
  const clean = (videoID || '').trim();
  const prev = getStoredRecentPlayedIds();
  if (!clean) return prev;
  const next = [clean, ...prev.filter((id) => id !== clean)].slice(0, MAX_RECENT_PLAYED_IDS);
  try {
    localStorage.setItem(RECENT_PLAYED_IDS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
  return next;
}

export function getStoredSongsSinceLastAd(): number {
  try {
    const raw = localStorage.getItem(SONGS_SINCE_LAST_AD_KEY);
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
  } catch {
    return 0;
  }
}

export function setStoredSongsSinceLastAd(count: number): void {
  try {
    const safe = Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0;
    localStorage.setItem(SONGS_SINCE_LAST_AD_KEY, String(safe));
  } catch {
    // ignore storage quota errors
  }
}

export function getStoredSkipsSinceLastAd(): number {
  try {
    const raw = localStorage.getItem(SKIPS_SINCE_LAST_AD_KEY);
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
  } catch {
    return 0;
  }
}

export function setStoredSkipsSinceLastAd(count: number): void {
  try {
    const safe = Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0;
    localStorage.setItem(SKIPS_SINCE_LAST_AD_KEY, String(safe));
  } catch {
    // ignore storage quota errors
  }
}

/**
 * Detects iOS / iPadOS devices where HTMLAudioElement.volume is hardware-locked to 1.0.
 */
export function isIOSHardwareVolumeLocked(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  if (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) return true;
  return false;
}

/**
 * Performs a short (~150ms) linear volume ramp to eliminate audio pop/click
 * at ad <-> music transitions on desktop/Android (no-op on iOS where volume is hardware-locked).
 */
export function rampAudioVolume(
  audio: HTMLAudioElement | null,
  fromVolume: number,
  toVolume: number,
  durationMs = 150
): void {
  if (!audio || isIOSHardwareVolumeLocked()) return;
  const startVol = Math.max(0, Math.min(1, fromVolume));
  const endVol = Math.max(0, Math.min(1, toVolume));
  try {
    audio.volume = startVol;
  } catch {
    return;
  }
  if (durationMs <= 0 || Math.abs(endVol - startVol) < 0.01) {
    try {
      audio.volume = endVol;
    } catch {
      // ignore
    }
    return;
  }
  const startedAt = performance.now();
  const step = (now: number) => {
    const progress = Math.min(1, (now - startedAt) / durationMs);
    const val = startVol + (endVol - startVol) * progress;
    try {
      audio.volume = Math.max(0, Math.min(1, val));
    } catch {
      return;
    }
    if (progress < 1) {
      window.requestAnimationFrame(step);
    }
  };
  window.requestAnimationFrame(step);
}

// ---------------------------------------------------------------------------
// SponsorBlock Effective Musical Bounds (synced with AutoMix & Crossfade)
// ---------------------------------------------------------------------------

export interface SponsorBlockSegmentItem {
  start: number;
  end: number;
  category: string;
}

export interface SponsorMidSegment {
  id: string;
  start: number;
  end: number;
  category: string;
}

export interface TrackSponsorTimeline {
  effectiveStart: number;
  effectiveEnd: number;
  hasOutroCut: boolean;
  midSegments: SponsorMidSegment[];
}

/**
 * Computes effectiveStart, effectiveEnd, and mid-track non-music segments from SponsorBlock data.
 * - Intro segment starting <= 2.0s defines effectiveStart = segment.end
 * - Outro segment ending >= duration - 3.0s (or categorized 'outro' when duration unknown) defines effectiveEnd = segment.start
 * - Remaining segments strictly between effectiveStart and effectiveEnd become midSegments (for 120ms micro-fade skip)
 */
export function computeSponsorTimeline(
  segments: SponsorBlockSegmentItem[] | null | undefined,
  duration: number
): TrackSponsorTimeline {
  const safeDur = Number.isFinite(duration) && duration > 0 ? duration : 0;
  if (!Array.isArray(segments) || segments.length === 0) {
    return {
      effectiveStart: 0,
      effectiveEnd: safeDur,
      hasOutroCut: false,
      midSegments: [],
    };
  }

  const valid = segments
    .filter(
      (s) =>
        s &&
        Number.isFinite(s.start) &&
        Number.isFinite(s.end) &&
        s.end > s.start + 0.5 &&
        s.start >= 0
    )
    .sort((a, b) => a.start - b.start);

  let effectiveStart = 0;
  const introUsed = new Set<number>();

  for (let i = 0; i < valid.length; i++) {
    const seg = valid[i];
    if (seg.start <= 2.0) {
      if (safeDur <= 0 || seg.end < safeDur - 10) {
        effectiveStart = Math.max(effectiveStart, seg.end);
        introUsed.add(i);
      }
    }
  }

  let effectiveEnd = safeDur;
  let hasOutroCut = false;
  const outroUsed = new Set<number>();

  for (let i = valid.length - 1; i >= 0; i--) {
    if (introUsed.has(i)) continue;
    const seg = valid[i];
    const isNearEnd =
      safeDur > 0 ? seg.end >= safeDur - 3.0 : seg.category === 'outro';
    if (isNearEnd && seg.start > Math.max(15, effectiveStart + 8)) {
      effectiveEnd = effectiveEnd > 0 ? Math.min(effectiveEnd, seg.start) : seg.start;
      hasOutroCut = true;
      outroUsed.add(i);
    }
  }

  const midSegments: SponsorMidSegment[] = [];
  for (let i = 0; i < valid.length; i++) {
    if (introUsed.has(i) || outroUsed.has(i)) continue;
    const seg = valid[i];
    if (seg.end <= effectiveStart + 0.5) continue;
    if (effectiveEnd > 0 && seg.start >= effectiveEnd - 0.5) continue;
    const clampedEnd = effectiveEnd > 0 ? Math.min(seg.end, effectiveEnd - 0.2) : seg.end;
    if (clampedEnd <= seg.start + 0.5) continue;
    midSegments.push({
      id: `${Math.round(seg.start * 10)}-${Math.round(clampedEnd * 10)}-${seg.category}`,
      start: seg.start,
      end: clampedEnd,
      category: seg.category,
    });
  }

  return {
    effectiveStart,
    effectiveEnd,
    hasOutroCut,
    midSegments,
  };
}
