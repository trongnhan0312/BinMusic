export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || Number.isNaN(seconds) || seconds < 0) {
    return '0:00';
  }
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;

  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${minutes}:${String(secs).padStart(2, '0')}`;
}

export function uidForTrack(track: { videoID: string }): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${track.videoID}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export type ThumbnailSize = 'small' | 'medium' | 'high';

/**
 * Rewrites YouTube / Google cover art URLs to the optimal resolution for the UI context:
 * - 'small':  w120-h120 / mqdefault.jpg  (Quick Picks, Search, Queue, MiniPlayer)
 * - 'medium': w320-h320 / hqdefault.jpg  (Home cards)
 * - 'high':   w544-h544 / hqdefault.jpg  (FullPlayer cover & MediaSession)
 */
export function getThumbnailFallback(
  videoID: string,
  thumbnailURL?: string,
  size: ThumbnailSize = 'medium'
): string {
  const raw = (thumbnailURL ?? '').trim();

  if (raw) {
    // Google / YouTube Music square artwork CDN
    if (raw.includes('googleusercontent.com') || raw.includes('ggpht.com')) {
      const targetDim = size === 'small' ? 'w120-h120-l90-rj' : size === 'high' ? 'w544-h544-l90-rj' : 'w320-h320-l90-rj';
      if (/=w\d+-h\d+[^/?&]*/i.test(raw)) {
        return raw.replace(/=w\d+-h\d+[^/?&]*/i, `=${targetDim}`);
      }
      if (/=s\d+[^/?&]*/i.test(raw)) {
        return raw.replace(/=s\d+[^/?&]*/i, `=${targetDim}`);
      }
      return `${raw}=${targetDim}`;
    }

    // Standard YouTube thumbnail CDN (i.ytimg.com / img.youtube.com)
    if (raw.includes('ytimg.com/vi/') || raw.includes('img.youtube.com/vi/')) {
      const targetFile =
        size === 'small' ? 'mqdefault.jpg' : size === 'high' ? 'sddefault.jpg' : 'hqdefault.jpg';
      return raw.replace(
        /\/(default|mqdefault|hqdefault|sddefault|maxresdefault|hq720)\.(jpg|webp)(\?.*)?$/i,
        `/${targetFile}`
      );
    }

    return raw;
  }

  const fallbackFile =
    size === 'small' ? 'mqdefault.jpg' : size === 'high' ? 'hqdefault.jpg' : 'hqdefault.jpg';
  return `https://i.ytimg.com/vi/${videoID}/${fallbackFile}`;
}
