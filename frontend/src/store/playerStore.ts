import { prefetchTrackStreams } from '../services/api';
import { AudioQuality, Track } from '../types/music';

export const AUDIO_QUALITY_KEY = 'binmusic_audio_quality';
export const PLAYBACK_STATE_KEY = 'binmusic_last_playback_state';

export const SKIP_DEBOUNCE_MS = 350;
export const STALL_RECOVERY_DELAY_MS = 5000;
export const PERSIST_INTERVAL_MS = 3000;
export const RETRY_BACKOFF_DELAYS_MS = [1000, 2000, 4000, 8000, 8000] as const;

export interface PersistedPlaybackState {
  lastQueue: Track[];
  lastIndex: number;
  lastPosition: number;
  wasPlayingBeforeSuspend: boolean;
  updatedAt: number;
}

export function getStoredAudioQuality(): AudioQuality {
  try {
    const saved = localStorage.getItem(AUDIO_QUALITY_KEY)?.trim().toLowerCase();
    return saved === 'saver' ? 'saver' : 'high';
  } catch {
    return 'high';
  }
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

export function resetAudioElement(audio: HTMLAudioElement | null): void {
  if (!audio) return;
  try {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  } catch {
    // ignore
  }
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
