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

export function getThumbnailFallback(videoID: string, thumbnailURL?: string): string {
  if (thumbnailURL && thumbnailURL.trim().length > 0) {
    return thumbnailURL;
  }
  return `https://i.ytimg.com/vi/${videoID}/hqdefault.jpg`;
}
