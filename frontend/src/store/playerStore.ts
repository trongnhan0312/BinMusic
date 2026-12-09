import { prefetchTrackStreams } from '../services/api';
import { AudioQuality, Track } from '../types/music';

export const AUDIO_QUALITY_KEY = 'binmusic_audio_quality';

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
   * Returns `'retry'` on first error (`consecutiveErrors === 1`) so caller reloads with `?retry=1`.
   * Returns `'stop'` once `consecutiveErrors >= 2` to prevent infinite auto-skipping across the queue.
   */
  registerError(): 'retry' | 'stop' {
    this.consecutiveErrors += 1;
    if (this.consecutiveErrors < 2) {
      return 'retry';
    }
    return 'stop';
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
