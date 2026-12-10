import { AUDIO_ADS } from '../config/ads';

const _adBlobUrlMap = new Map<string, string>();
const _adLoadingMap = new Map<string, Promise<string | null>>();

/**
 * Fetches a single ad MP3 into RAM as a Blob URL so playback starts in 0ms
 * with zero network latency (even on lock screen / unstable mobile networks).
 */
async function preloadSingleAd(adSrc: string): Promise<string | null> {
  if (!adSrc) return null;
  const existing = _adBlobUrlMap.get(adSrc);
  if (existing) return existing;

  const inflight = _adLoadingMap.get(adSrc);
  if (inflight) return inflight;

  const task = fetch(adSrc, { cache: 'force-cache' })
    .then(async (res) => {
      if (!res.ok) return null;
      const blob = await res.blob();
      if (!blob || blob.size === 0) return null;
      const blobUrl = URL.createObjectURL(blob);
      _adBlobUrlMap.set(adSrc, blobUrl);
      return blobUrl;
    })
    .catch(() => null)
    .finally(() => {
      _adLoadingMap.delete(adSrc);
    });

  _adLoadingMap.set(adSrc, task);
  return task;
}

/**
 * Silently preloads all configured audio ads into RAM as Blob URLs.
 * Safe to call multiple times — already-loaded ads are skipped immediately.
 */
export function preloadAudioAds(): void {
  if (typeof window === 'undefined' || typeof fetch === 'undefined') return;
  for (const ad of AUDIO_ADS) {
    if (!_adBlobUrlMap.has(ad.src) && !_adLoadingMap.has(ad.src)) {
      void preloadSingleAd(ad.src);
    }
  }
}

/**
 * Returns the RAM-cached Blob URL for instant 0ms playback if preloaded,
 * otherwise falls back to the original static MP3 URL.
 */
export function getAdPlaybackUrl(adUrl: string): string {
  return _adBlobUrlMap.get(adUrl) ?? adUrl;
}

export function isAdPreloaded(adUrl: string): boolean {
  return _adBlobUrlMap.has(adUrl);
}
