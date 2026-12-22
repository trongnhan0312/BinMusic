import type { DjMetadata } from '../audio/DJAutoMixEngine';
import { getStoredRecentPlayedIds } from '../utils/listeningHistory';
import {
  AdminDeviceRecord,
  AdminHistoryResponse,
  AdminLicenseKey,
  AdminStats,
  AudioQuality,
  BillingOrder,
  CollectionDetail,
  DeviceEntitlement,
  DevicePlan,
  HomeFeedMode,
  HomeFeedPage,
  LicensePlanType,
  RemotePlaylist,
  Track,
  TrackLyrics,
  YouTubeAuthStatus,
} from '../types/music';
import { getDeviceIdSync } from '../utils/deviceId';
import { getCachedDeviceModelSync, getDetailedDeviceName, getDeviceHardware } from '../utils/deviceInfo';

const API_BASE_KEY = 'binmusic_api_base_url';
const LEGACY_YOUTUBE_COOKIE_KEY = 'binmusic_youtube_cookie';
const YOUTUBE_OAUTH_KEY = 'binmusic_youtube_oauth';
const ACCESS_PASSCODE_KEY = 'binmusic_access_passcode';
const AUDIO_QUALITY_KEY = 'binmusic_audio_quality';
const AUDIO_QUALITY_MODE_KEY = 'binmusic_audio_quality_mode';

function readActiveAudioQuality(): AudioQuality {
  try {
    const mode = localStorage.getItem(AUDIO_QUALITY_MODE_KEY)?.trim().toLowerCase();
    if (mode === 'high') return 'high';
    if (mode === 'saver') return 'saver';
    return localStorage.getItem(AUDIO_QUALITY_KEY)?.trim().toLowerCase() === 'saver'
      ? 'saver'
      : 'high';
  } catch {
    return 'high';
  }
}

export interface YouTubeOAuthTokens {
  access_token: string;
  refresh_token?: string;
  expires_at: number;
  name?: string | null;
  email?: string | null;
  avatar?: string | null;
}

export function getStoredPasscode(): string {
  try {
    return localStorage.getItem(ACCESS_PASSCODE_KEY)?.trim() ?? '';
  } catch {
    return '';
  }
}

export function setStoredPasscode(code: string): void {
  const trimmed = code.trim();
  try {
    if (!trimmed) {
      localStorage.removeItem(ACCESS_PASSCODE_KEY);
    } else {
      localStorage.setItem(ACCESS_PASSCODE_KEY, trimmed);
    }
  } catch {
    // ignore storage errors in Private Mode
  }
}

export function getApiBaseUrl(): string {
  try {
    const saved = localStorage.getItem(API_BASE_KEY)?.trim() ?? '';
    if (!saved) {
      return '/api';
    }
    return saved.replace(/\/+$/, '');
  } catch {
    return '/api';
  }
}

export function setApiBaseUrl(url: string): void {
  const trimmed = url.trim().replace(/\/+$/, '');
  try {
    if (!trimmed) {
      localStorage.removeItem(API_BASE_KEY);
    } else {
      localStorage.setItem(API_BASE_KEY, trimmed);
    }
  } catch {
    // ignore storage errors in Private Mode
  }
}

export function getStoredYouTubeOAuth(): YouTubeOAuthTokens | null {
  try {
    const raw = localStorage.getItem(YOUTUBE_OAUTH_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as YouTubeOAuthTokens;
    return parsed?.access_token ? parsed : null;
  } catch {
    return null;
  }
}

export function saveYouTubeOAuth(data: {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  name?: string | null;
  email?: string | null;
  avatar?: string | null;
}): void {
  const existing = getStoredYouTubeOAuth();
  const expiresAt = Date.now() + Math.max(60, (data.expires_in ?? 3600) - 60) * 1000;
  const payload: YouTubeOAuthTokens = {
    access_token: data.access_token,
    refresh_token: data.refresh_token ?? existing?.refresh_token,
    expires_at: expiresAt,
    name: data.name !== undefined ? data.name : existing?.name ?? null,
    email: data.email !== undefined ? data.email : existing?.email ?? null,
    avatar: data.avatar !== undefined ? data.avatar : existing?.avatar ?? null,
  };
  try {
    localStorage.removeItem(LEGACY_YOUTUBE_COOKIE_KEY);
    localStorage.setItem(YOUTUBE_OAUTH_KEY, JSON.stringify(payload));
  } catch {
    // ignore storage errors in Private Mode / QuotaExceededError
  }
}

export function clearYouTubeOAuth(): void {
  try {
    localStorage.removeItem(YOUTUBE_OAUTH_KEY);
    localStorage.removeItem(LEGACY_YOUTUBE_COOKIE_KEY);
  } catch {
    // ignore storage errors in Private Mode
  }
}

export function isYouTubeLoggedIn(): boolean {
  return Boolean(getStoredYouTubeOAuth()?.access_token);
}

export function logoutYouTubeAll(): void {
  clearYouTubeOAuth();
}

function buildHeaders(): HeadersInit {
  const headers: Record<string, string> = {
    'X-Device-Id': getDeviceIdSync(),
    'X-Device-Model': encodeURIComponent(getCachedDeviceModelSync()),
    'X-Device-Hardware': getDeviceHardware(),
  };
  const oauth = getStoredYouTubeOAuth();
  if (oauth?.access_token) {
    headers['Authorization'] = `Bearer ${oauth.access_token}`;
    headers['X-YouTube-OAuth'] = oauth.access_token;
  }
  if (oauth?.refresh_token) {
    headers['X-YouTube-Refresh'] = oauth.refresh_token;
  }
  const passcode = getStoredPasscode();
  if (passcode) {
    headers['X-Access-Passcode'] = passcode;
  }
  return headers;
}

let _refreshInFlight: Promise<boolean> | null = null;

export async function ensureFreshYouTubeOAuth(): Promise<boolean> {
  const oauth = getStoredYouTubeOAuth();
  if (!oauth?.access_token) return false;
  if (Date.now() < oauth.expires_at) return true;
  if (!oauth.refresh_token) return true;

  if (!_refreshInFlight) {
    _refreshInFlight = (async () => {
      try {
        const res = await fetchJson<{ access_token?: string; expires_in?: number }>(
          '/auth/youtube/refresh',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ refresh_token: oauth.refresh_token }),
          }
        );
        if (res.access_token) {
          saveYouTubeOAuth({
            access_token: res.access_token,
            refresh_token: oauth.refresh_token,
            expires_in: res.expires_in ?? 3600,
          });
          return true;
        }
      } catch {
        // Backend will also attempt refresh via X-YouTube-Refresh header
      }
      return false;
    })().finally(() => {
      _refreshInFlight = null;
    });
  }
  return _refreshInFlight;
}

export async function fetchAuthStatus(): Promise<{
  passcodeRequired: boolean;
  authorized: boolean;
}> {
  const base = getApiBaseUrl();
  const res = await fetch(`${base}/auth/status`, {
    headers: buildHeaders(),
  });
  if (!res.ok) {
    return { passcodeRequired: false, authorized: true };
  }
  return res.json();
}

export async function verifyPasscode(passcode: string): Promise<boolean> {
  const base = getApiBaseUrl();
  const res = await fetch(`${base}/auth/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: passcode.trim() }),
  });
  if (!res.ok) {
    return false;
  }
  setStoredPasscode(passcode);
  return true;
}

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const base = getApiBaseUrl();
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      ...buildHeaders(),
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const errBody = await res.json();
      if (errBody?.detail) {
        message = String(errBody.detail);
      }
    } catch {
      // ignore parse failure
    }
    throw new Error(message);
  }
  return res.json() as Promise<T>;
}

export function fetchDjAnalysis(videoId: string, quality: AudioQuality, signal: AbortSignal) {
  return fetchJson<({ status: 'ready' } & DjMetadata) | { status: 'pending' | 'unavailable' }>(
    `/dj/analyze/${encodeURIComponent(videoId)}?quality=${quality}`,
    { signal, cache: 'no-store' },
  );
}

export interface MixSuggestOrderItem {
  videoID: string;
  score: number;
  reason: 'harmonic_match' | 'bpm_match' | 'energy_bridge';
  bpm?: number | null;
  camelot_key?: string | null;
  energy_level?: number | null;
}

export interface StemServerStatus {
  available: boolean;
  device: string;
  reason?: string | null;
  model: string;
  active_jobs: number;
  config?: {
    mlx_cache_limit_mb: number;
    outro_sec: number;
    intro_sec: number;
    max_concurrent_jobs: number;
    idle_clear_sec: number;
    cache_max_mb: number;
  };
}

export interface TrackStemsManifest {
  video_id: string;
  available: boolean;
  outro_ready: boolean;
  intro_ready: boolean;
  stems: {
    outro?: {
      start_sec: number;
      duration_sec: number;
      vocals_url: string;
      inst_url: string;
    };
    intro?: {
      start_sec: number;
      duration_sec: number;
      vocals_url: string;
      beat_url: string;
      inst_url: string;
    };
  };
}

export function fetchMixProfile(videoId: string, quality: AudioQuality, signal?: AbortSignal) {
  return fetchJson<({ status: 'ready' } & DjMetadata) | { status: 'pending' | 'unavailable' }>(
    `/mix/profile/${encodeURIComponent(videoId)}?quality=${quality}`,
    { signal, cache: 'no-store' },
  );
}

export function prefetchMixProfiles(videoIds: string[], quality: AudioQuality = 'saver', signal?: AbortSignal) {
  const unique = Array.from(new Set(videoIds.filter(Boolean))).slice(0, 3);
  if (!unique.length) return Promise.resolve({ queued: {} as Record<string, string> });
  return fetchJson<{ queued: Record<string, string> }>('/mix/prefetch', {
    method: 'POST',
    body: JSON.stringify({ video_ids: unique, quality }),
    signal,
    cache: 'no-store',
  });
}

export function fetchMixSuggestOrder(
  currentVideoId: string,
  candidates: string[],
  signal?: AbortSignal,
) {
  const clean = candidates.filter((id) => id && id !== currentVideoId).slice(0, 10);
  if (!clean.length) {
    return Promise.resolve({ current_video_id: currentVideoId, ordered: [] as MixSuggestOrderItem[] });
  }
  const params = new URLSearchParams({
    current_video_id: currentVideoId,
    candidates: clean.join(','),
  });
  return fetchJson<{
    current_video_id: string;
    current_profile?: { bpm?: number; camelot_key?: string; energy_level?: number } | null;
    ordered: MixSuggestOrderItem[];
  }>(`/mix/suggest-order?${params.toString()}`, { signal, cache: 'no-store' });
}

export function fetchStemStatus(signal?: AbortSignal) {
  return fetchJson<StemServerStatus>('/mix/stems/status', { signal, cache: 'no-store' });
}

export function prepareTrackStems(
  videoId: string,
  part: 'intro' | 'outro' | 'both',
  signal?: AbortSignal,
) {
  return fetchJson<{ status: 'ready' | 'pending' | 'unavailable'; video_id: string; reason?: string }>(
    '/mix/stems/prepare',
    {
      method: 'POST',
      body: JSON.stringify({ video_id: videoId, part }),
      signal,
      cache: 'no-store',
    },
  );
}

export function fetchTrackStemsManifest(videoId: string, signal?: AbortSignal) {
  return fetchJson<TrackStemsManifest>(`/mix/stems/${encodeURIComponent(videoId)}`, {
    signal,
    cache: 'no-store',
  });
}

export async function fetchStemArrayBuffer(stemRelativeUrl: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  const base = getApiBaseUrl();
  // stemRelativeUrl is e.g. "/api/mix/stems/{vid}/outro_vocals.m4a"
  const resolved = stemRelativeUrl.startsWith('http')
    ? stemRelativeUrl
    : stemRelativeUrl.startsWith('/api/')
      ? `${base}${stemRelativeUrl.slice(4)}`
      : `${base}${stemRelativeUrl.startsWith('/') ? '' : '/'}${stemRelativeUrl}`;
  const res = await fetch(resolved, { signal, cache: 'force-cache' });
  if (!res.ok) {
    throw new Error(`Stem fetch failed (${res.status})`);
  }
  return res.arrayBuffer();
}

export function getAudioStreamProxyUrl(
  videoID: string,
  options?: { retry?: boolean; cacheBust?: number; quality?: AudioQuality }
): string {
  const base = getApiBaseUrl();
  const params = new URLSearchParams();
  const quality = options?.quality ?? readActiveAudioQuality();
  params.set('quality', quality);
  const passcode = getStoredPasscode();
  if (passcode) params.set('passcode', passcode);
  if (options?.retry) params.set('retry', '1');
  if (options?.cacheBust) params.set('_cb', String(options.cacheBust));
  const query = params.toString();
  return `${base}/stream/${encodeURIComponent(videoID)}${query ? `?${query}` : ''}`;
}

export function getAudioPlaybackUrl(
  videoID: string,
  options?: { cacheBust?: number; quality?: AudioQuality | "standard" }
): string {
  const base = getApiBaseUrl();
  const params = new URLSearchParams();
  const quality = options?.quality ?? readActiveAudioQuality();
  params.set('quality', quality);
  const passcode = getStoredPasscode();
  if (passcode) params.set('passcode', passcode);
  if (options?.cacheBust) params.set('_cb', String(options.cacheBust));
  const query = params.toString();
  return `${base}/stream/play/${encodeURIComponent(videoID)}${query ? `?${query}` : ''}`;
}

export function getAudioCorsProxyUrl(
  videoID: string,
  options?: { retry?: boolean; cacheBust?: number; quality?: AudioQuality }
): string {
  const base = getApiBaseUrl();
  const params = new URLSearchParams();
  const quality = options?.quality ?? readActiveAudioQuality();
  params.set('quality', quality);
  const passcode = getStoredPasscode();
  if (passcode) params.set('passcode', passcode);
  if (options?.retry) params.set('retry', '1');
  if (options?.cacheBust) params.set('_cb', String(options.cacheBust));
  const query = params.toString();
  return `${base}/stream/cors-proxy/${encodeURIComponent(videoID)}${query ? `?${query}` : ''}`;
}

export interface DirectAudioInfo {
  stream_url: string;
  url?: string;
  duration: number;
  cors_ok?: boolean;
  title: string;
  channelName: string;
  thumbnailURL: string;
  mimeType?: string;
  ext?: string;
}

const DIRECT_STREAM_STORAGE_KEY = 'binmusic_stream_url_cache_v1';
const DIRECT_STREAM_MAX_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours (capped by YouTube expire param)
const DIRECT_STREAM_CACHE_MAX = 120;
const DIRECT_STREAM_PERSIST_MAX = 50;

const _directStreamCache = new Map<string, { info: DirectAudioInfo; expiresAt: number }>();
const _directStreamInFlight = new Map<string, Promise<DirectAudioInfo>>();
let _directStreamHydrated = false;

function hydrateDirectStreamCache(): void {
  if (_directStreamHydrated) return;
  _directStreamHydrated = true;
  try {
    const raw = localStorage.getItem(DIRECT_STREAM_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<
      string,
      { info?: DirectAudioInfo; expiresAt?: number }
    >;
    if (!parsed || typeof parsed !== 'object') return;
    const now = Date.now();
    let pruned = false;
    for (const [key, entry] of Object.entries(parsed)) {
      if (
        entry &&
        entry.info?.stream_url &&
        typeof entry.expiresAt === 'number' &&
        entry.expiresAt > now
      ) {
        _directStreamCache.set(key, {
          info: entry.info,
          expiresAt: entry.expiresAt,
        });
      } else {
        pruned = true;
      }
    }
    if (pruned) {
      persistDirectStreamCache();
    }
  } catch {
    // ignore corrupted storage
  }
}

function persistDirectStreamCache(): void {
  try {
    const now = Date.now();
    const validEntries: Array<[string, { info: DirectAudioInfo; expiresAt: number }]> = [];
    for (const [key, entry] of _directStreamCache.entries()) {
      if (entry.expiresAt > now && entry.info?.stream_url) {
        validEntries.push([key, entry]);
      } else {
        _directStreamCache.delete(key);
      }
    }
    // Keep the 50 most recently added/accessed entries
    const trimmed = validEntries.slice(-DIRECT_STREAM_PERSIST_MAX);
    const serialized: Record<string, { info: DirectAudioInfo; expiresAt: number }> = {};
    for (const [key, entry] of trimmed) {
      serialized[key] = entry;
    }
    localStorage.setItem(DIRECT_STREAM_STORAGE_KEY, JSON.stringify(serialized));
  } catch {
    // ignore storage quota errors
  }
}

function computeDirectExpiryMs(streamUrl: string): number {
  const now = Date.now();
  let expiresAt = now + DIRECT_STREAM_MAX_TTL_MS;
  try {
    const parsed = new URL(streamUrl);
    const expParam = parsed.searchParams.get('expire');
    if (expParam) {
      const expSec = Number(expParam);
      if (Number.isFinite(expSec) && expSec > 0) {
        const safeMs = (expSec - 120) * 1000;
        if (safeMs > now) {
          expiresAt = Math.min(expiresAt, safeMs);
        }
      }
    }
  } catch {
    // ignore URL parse error
  }
  return expiresAt;
}

export function getCachedDirectAudioInfo(
  videoID: string,
  quality: AudioQuality = readActiveAudioQuality()
): DirectAudioInfo | null {
  hydrateDirectStreamCache();
  const key = `${videoID}_${quality}`;
  const entry = _directStreamCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    _directStreamCache.delete(key);
    persistDirectStreamCache();
    return null;
  }
  // Touch LRU order
  _directStreamCache.delete(key);
  _directStreamCache.set(key, entry);
  return entry.info;
}

export function invalidateDirectAudioCache(videoID: string, quality?: AudioQuality): void {
  hydrateDirectStreamCache();
  let changed = false;
  if (quality) {
    changed = _directStreamCache.delete(`${videoID}_${quality}`);
  } else {
    const a = _directStreamCache.delete(`${videoID}_high`);
    const b = _directStreamCache.delete(`${videoID}_saver`);
    changed = a || b;
  }
  if (changed) {
    persistDirectStreamCache();
  }
}

export async function resolveDirectAudioStream(
  videoID: string,
  options?: { quality?: AudioQuality; refresh?: boolean; signal?: AbortSignal }
): Promise<DirectAudioInfo> {
  hydrateDirectStreamCache();
  const quality = options?.quality ?? readActiveAudioQuality();
  const refresh = Boolean(options?.refresh);
  const signal = options?.signal;
  const key = `${videoID}_${quality}`;

  if (signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  if (!refresh) {
    const cached = getCachedDirectAudioInfo(videoID, quality);
    if (cached) return cached;

    const existing = _directStreamInFlight.get(key);
    if (existing) {
      if (!signal) return existing;
      return new Promise<DirectAudioInfo>((resolve, reject) => {
        const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
        signal.addEventListener('abort', onAbort, { once: true });
        existing.then(
          (val) => {
            signal.removeEventListener('abort', onAbort);
            resolve(val);
          },
          (err) => {
            signal.removeEventListener('abort', onAbort);
            reject(err);
          }
        );
      });
    }
  } else {
    _directStreamCache.delete(key);
    persistDirectStreamCache();
  }

  const params = new URLSearchParams({ v: videoID, quality });
  if (refresh) params.set('refresh', '1');

  const promise = fetchJson<DirectAudioInfo>(`/audio?${params.toString()}`, { signal })
    .then((info) => {
      if (info?.stream_url) {
        if (_directStreamCache.size >= DIRECT_STREAM_CACHE_MAX) {
          const oldestKey = _directStreamCache.keys().next().value;
          if (oldestKey) _directStreamCache.delete(oldestKey);
        }
        _directStreamCache.set(key, {
          info,
          expiresAt: computeDirectExpiryMs(info.stream_url),
        });
        persistDirectStreamCache();
      }
      return info;
    })
    .finally(() => {
      if (_directStreamInFlight.get(key) === promise) {
        _directStreamInFlight.delete(key);
      }
    });

  // Only register in shared in-flight map when not bound to a caller-specific abort signal
  if (!signal) {
    _directStreamInFlight.set(key, promise);
  }
  return promise;
}

export async function prefetchAudioInfo(
  videoID: string,
  quality: AudioQuality = readActiveAudioQuality()
): Promise<DirectAudioInfo> {
  return resolveDirectAudioStream(videoID, { quality });
}

/**
 * Batch-prefetches up to 6 upcoming tracks via POST /api/stream/prefetch-batch and stores
 * their resolved direct URLs + cors_ok flags in both RAM and localStorage for instant 0ms skips.
 */
export async function prefetchBatchDirectStreams(
  videoIDs: string[],
  quality: AudioQuality = readActiveAudioQuality(),
  signal?: AbortSignal
): Promise<Record<string, DirectAudioInfo>> {
  hydrateDirectStreamCache();
  const uncached: string[] = [];
  for (const id of videoIDs) {
    if (!id || uncached.includes(id)) continue;
    uncached.push(id);
    if (uncached.length >= 6) break;
  }
  if (!uncached.length) return {};

  try {
    const data = await fetchJson<Record<string, DirectAudioInfo>>('/stream/prefetch-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ video_ids: uncached, quality }),
      signal,
    });
    const streams: Record<string, DirectAudioInfo> = {};
    let storedAny = false;
    for (const [vid, rawInfo] of Object.entries(data || {})) {
      const resolvedUrl = rawInfo?.stream_url || rawInfo?.url;
      if (!resolvedUrl) continue;
      const info: DirectAudioInfo = {
        ...rawInfo,
        stream_url: resolvedUrl,
        url: resolvedUrl,
        duration: Number(rawInfo.duration) || 0,
        cors_ok: Boolean(rawInfo.cors_ok),
        title: rawInfo.title || '',
        channelName: rawInfo.channelName || 'YouTube',
        thumbnailURL: rawInfo.thumbnailURL || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
      };
      streams[vid] = info;
      const key = `${vid}_${quality}`;
      if (_directStreamCache.size >= DIRECT_STREAM_CACHE_MAX) {
        const oldestKey = _directStreamCache.keys().next().value;
        if (oldestKey) _directStreamCache.delete(oldestKey);
      }
      _directStreamCache.set(key, {
        info,
        expiresAt: computeDirectExpiryMs(resolvedUrl),
      });
      storedAny = true;
    }
    if (storedAny) {
      persistDirectStreamCache();
    }
    return streams;
  } catch {
    return {};
  }
}

const _prefetchedAt = new Map<string, number>();
const PREFETCH_COOLDOWN_MS = 5 * 60 * 1000;
const _prewarmedAt = new Map<string, number>();
const PREWARM_COOLDOWN_MS = 10 * 60 * 1000;
let _prefetchBatchTimer: number | null = null;
const _pendingBatchIds = new Set<string>();
let _pendingBatchQuality: AudioQuality = 'high';
let _prefetchAbortController: AbortController | null = null;
let _prewarmAbortController: AbortController | null = null;

export function abortPendingPrefetches(): void {
  if (_prefetchBatchTimer !== null) {
    window.clearTimeout(_prefetchBatchTimer);
    _prefetchBatchTimer = null;
  }
  _pendingBatchIds.clear();
  if (_prefetchAbortController) {
    _prefetchAbortController.abort();
    _prefetchAbortController = null;
  }
  if (_prewarmAbortController) {
    _prewarmAbortController.abort();
    _prewarmAbortController = null;
  }
}

/**
 * Triggers backend POST /api/stream/prewarm for up to 3 upcoming video_ids:
 * resolves googlevideo.com audio/mp4 URLs (3h RAM cache) and downloads the first 256KB into RAM LRU
 * so GET /api/stream/play/{video_id} begins playback in 0ms on Apple CarPlay / Lock Screen skips.
 */
export async function prewarmNextTracks(
  videoIDs: string[],
  quality: AudioQuality = readActiveAudioQuality(),
  signal?: AbortSignal
): Promise<void> {
  const now = Date.now();
  const toWarm: string[] = [];
  for (const raw of videoIDs) {
    const id = (raw || '').trim();
    if (!id || toWarm.includes(id)) continue;
    const key = `${id}_${quality}`;
    const last = _prewarmedAt.get(key);
    if (last && now - last < PREWARM_COOLDOWN_MS) continue;
    toWarm.push(id);
    if (toWarm.length >= 3) break;
  }
  if (!toWarm.length || signal?.aborted) return;

  let activeSignal = signal;
  if (!activeSignal) {
    _prewarmAbortController?.abort();
    _prewarmAbortController = new AbortController();
    activeSignal = _prewarmAbortController.signal;
  }

  for (const id of toWarm) {
    _prewarmedAt.set(`${id}_${quality}`, now);
  }

  try {
    await fetchJson('/stream/prewarm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ video_ids: toWarm, quality }),
      signal: activeSignal,
    });
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError' || activeSignal?.aborted) {
      for (const id of toWarm) {
        _prewarmedAt.delete(`${id}_${quality}`);
      }
    }
  }
}

function _dispatchPrefetch(videoIDs: string[], quality: AudioQuality): Promise<void> {
  if (!_prefetchAbortController || _prefetchAbortController.signal.aborted) {
    _prefetchAbortController = new AbortController();
  }
  const { signal } = _prefetchAbortController;
  return fetchJson('/stream/prewarm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ video_ids: videoIDs.slice(0, 3), quality }),
    signal,
  }).then(() => undefined);
}

export async function prefetchTrackStreams(
  videoIDs: string[],
  immediate = false,
  quality?: AudioQuality
): Promise<void> {
  const activeQuality = quality ?? readActiveAudioQuality();
  const now = Date.now();
  const fresh: string[] = [];
  for (const id of videoIDs) {
    if (!id) continue;
    const cacheKey = `${id}_${activeQuality}`;
    const prev = _prefetchedAt.get(cacheKey);
    if (prev && now - prev < PREFETCH_COOLDOWN_MS) continue;
    _prefetchedAt.set(cacheKey, now);
    fresh.push(id);
    if (fresh.length >= 3) break;
  }
  if (!fresh.length) return;

  if (immediate) {
    await _dispatchPrefetch(fresh, activeQuality);
    return;
  }

  _pendingBatchQuality = activeQuality;
  for (const id of fresh) {
    _pendingBatchIds.add(id);
  }
  if (_prefetchBatchTimer !== null) {
    window.clearTimeout(_prefetchBatchTimer);
  }
  _prefetchBatchTimer = window.setTimeout(() => {
    _prefetchBatchTimer = null;
    const batch = Array.from(_pendingBatchIds).slice(0, 3);
    const batchQuality = _pendingBatchQuality;
    _pendingBatchIds.clear();
    if (batch.length) {
      _dispatchPrefetch(batch, batchQuality).catch(() => {});
    }
  }, 120);
}

export async function startYouTubeDeviceLogin(): Promise<{
  device_code: string;
  user_code: string;
  verification_url: string;
  expires_in: number;
  interval: number;
}> {
  return fetchJson('/auth/youtube/device/start', { method: 'POST' });
}

export async function pollYouTubeDeviceLogin(deviceCode: string): Promise<{
  status: 'pending' | 'authorized' | 'error';
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  user?: {
    name?: string | null;
    email?: string | null;
    avatar?: string | null;
  };
  error?: string;
}> {
  return fetchJson('/auth/youtube/device/poll', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_code: deviceCode }),
  });
}

export async function searchYouTube(query: string, signal?: AbortSignal): Promise<Track[]> {
  const data = await fetchJson<{ tracks: Track[] }>(
    `/search?q=${encodeURIComponent(query.trim())}`,
    { signal }
  );
  return data.tracks ?? [];
}

export async function fetchSearchSuggestions(
  query: string,
  signal?: AbortSignal
): Promise<string[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const params = new URLSearchParams({ q: trimmed, hl: 'vi', gl: 'VN' });
  const data = await fetchJson<{ suggestions: string[] }>(
    `/search/suggestions?${params.toString()}`,
    { signal }
  );
  return Array.isArray(data.suggestions) ? data.suggestions : [];
}

export const SEARCH_HISTORY_KEY = 'binmusic_search_history_v1';
export const PICKED_ITEMS_KEY = 'binmusic_picked_items_v1';

export interface PickedSearchItem {
  videoId: string;
  title: string;
  artist: string;
  thumbnail: string;
  duration: number;
  isVideo: boolean;
}

export function getSearchHistory(): string[] {
  try {
    const raw = localStorage.getItem(SEARCH_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).slice(0, 15)
      : [];
  } catch {
    return [];
  }
}

export function addSearchHistory(query: string): string[] {
  const trimmed = query.trim();
  if (!trimmed) return getSearchHistory();
  const prev = getSearchHistory();
  const lower = trimmed.toLowerCase();
  const next = [trimmed, ...prev.filter((item) => item.toLowerCase() !== lower)].slice(0, 15);
  try {
    localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota
  }
  return next;
}

export function removeSearchHistoryItem(query: string): string[] {
  const lower = query.trim().toLowerCase();
  const next = getSearchHistory().filter((item) => item.toLowerCase() !== lower);
  try {
    localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

export function clearSearchHistory(): void {
  try {
    localStorage.removeItem(SEARCH_HISTORY_KEY);
  } catch {
    // ignore
  }
}

export function getPickedSearchItems(): PickedSearchItem[] {
  try {
    const raw = localStorage.getItem(PICKED_ITEMS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is PickedSearchItem =>
          Boolean(item) && typeof item.videoId === 'string' && typeof item.title === 'string'
      )
      .slice(0, 20);
  } catch {
    return [];
  }
}

export function recordPickedTrack(track: Track, isVideo = false): PickedSearchItem[] {
  if (!track?.videoID) return getPickedSearchItems();
  const entry: PickedSearchItem = {
    videoId: track.videoID,
    title: track.title,
    artist: track.channelName || 'YouTube',
    thumbnail: track.thumbnailURL || `https://i.ytimg.com/vi/${track.videoID}/hqdefault.jpg`,
    duration: Number(track.duration) || 0,
    isVideo: Boolean(isVideo || (track.duration > 480)),
  };
  const prev = getPickedSearchItems();
  const next = [entry, ...prev.filter((item) => item.videoId !== entry.videoId)].slice(0, 20);
  try {
    localStorage.setItem(PICKED_ITEMS_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

export function removePickedSearchItem(videoId: string): PickedSearchItem[] {
  const next = getPickedSearchItems().filter((item) => item.videoId !== videoId);
  try {
    localStorage.setItem(PICKED_ITEMS_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

export function clearPickedSearchItems(): void {
  try {
    localStorage.removeItem(PICKED_ITEMS_KEY);
  } catch {
    // ignore
  }
}

export async function fetchYouTubeAuthStatus(): Promise<YouTubeAuthStatus> {
  await ensureFreshYouTubeOAuth();
  const status = await fetchJson<YouTubeAuthStatus>('/auth/youtube/status');
  const existing = getStoredYouTubeOAuth();
  if (status.newAccessToken) {
    saveYouTubeOAuth({
      access_token: status.newAccessToken,
      refresh_token: existing?.refresh_token,
      expires_in: status.expiresIn ?? 3600,
      name: status.accountName ?? existing?.name ?? null,
      email: status.accountEmail ?? existing?.email ?? null,
      avatar: status.accountAvatar ?? existing?.avatar ?? null,
    });
  } else if (status.loggedIn && existing?.access_token) {
    saveYouTubeOAuth({
      access_token: existing.access_token,
      refresh_token: existing.refresh_token,
      expires_in: Math.max(60, Math.round((existing.expires_at - Date.now()) / 1000) + 60),
      name: status.accountName ?? existing.name ?? null,
      email: status.accountEmail ?? existing.email ?? null,
      avatar: status.accountAvatar ?? existing.avatar ?? null,
    });
  }
  return status;
}

export async function startGoogleWebLogin(): Promise<void> {
  const { url } = await fetchJson<{ url: string }>('/auth/google', { method: 'POST' });
  window.location.assign(url);
}

export async function logoutYouTubeServer(): Promise<DeviceEntitlement | null> {
  const response = await fetchJson<{ entitlement: DeviceEntitlement | null }>('/auth/logout', { method: 'POST' });
  logoutYouTubeAll();
  invalidateClientHomeCache();
  try {
    localStorage.removeItem('binmusic_entitlement_cache_v1');
    sessionStorage.removeItem('binmusic_entitlement_cache_v1');
  } catch {
    // ignore storage errors
  }
  return response.entitlement;
}

const CLIENT_HOME_CACHE_KEY = 'binmusic_home_cache_v2';
const CLIENT_HOME_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const _homeFeedCache = new Map<HomeFeedMode, { page: HomeFeedPage; expiresAt: number }>();
let _homeCacheHydrated = false;

function hydrateHomeFeedCache(): void {
  if (_homeCacheHydrated) return;
  _homeCacheHydrated = true;
  try {
    const raw = localStorage.getItem(CLIENT_HOME_CACHE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<
      string,
      { page?: HomeFeedPage; expiresAt?: number }
    >;
    const now = Date.now();
    for (const [mode, entry] of Object.entries(parsed || {})) {
      if (entry?.page && typeof entry.expiresAt === 'number' && entry.expiresAt > now) {
        _homeFeedCache.set(mode as HomeFeedMode, {
          page: entry.page,
          expiresAt: entry.expiresAt,
        });
      }
    }
  } catch {
    // ignore storage errors
  }
}

function persistHomeFeedCache(): void {
  try {
    const now = Date.now();
    const out: Record<string, { page: HomeFeedPage; expiresAt: number }> = {};
    for (const [mode, entry] of _homeFeedCache.entries()) {
      if (entry.expiresAt > now) {
        out[mode] = entry;
      }
    }
    localStorage.setItem(CLIENT_HOME_CACHE_KEY, JSON.stringify(out));
  } catch {
    // ignore storage quota errors
  }
}

export function invalidateClientHomeCache(): void {
  _homeFeedCache.clear();
  try {
    localStorage.removeItem(CLIENT_HOME_CACHE_KEY);
  } catch {
    // ignore
  }
}

export function getCachedHomeFeed(mode: HomeFeedMode): HomeFeedPage | null {
  hydrateHomeFeedCache();
  const entry = _homeFeedCache.get(mode);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    _homeFeedCache.delete(mode);
    persistHomeFeedCache();
    return null;
  }
  return entry.page;
}

const homeRequestRevisions = new Map<HomeFeedMode, number>();

export async function fetchHomeFeed(
  mode: HomeFeedMode,
  continuation?: string | null,
  forceRefresh = false
): Promise<HomeFeedPage> {
  if (!continuation && !forceRefresh) {
    const cached = getCachedHomeFeed(mode);
    if (cached) return cached;
  }
  const revision = (homeRequestRevisions.get(mode) ?? 0) + 1;
  if (!continuation) homeRequestRevisions.set(mode, revision);
  await ensureFreshYouTubeOAuth();
  const params = new URLSearchParams({ mode });
  if (continuation) {
    params.set('continuation', continuation);
  }
  if (forceRefresh) {
    params.set('refresh', '1');
    params.set('t', String(Date.now()));
  }
  const page = await fetchJson<HomeFeedPage>(`/home?${params.toString()}`, {
    cache: 'no-store',
    headers: { 'X-BinMusic-Recent-Tracks': getStoredRecentPlayedIds().slice(0, 20).join(',') },
  });
  if (page.newAccessToken) {
    const existing = getStoredYouTubeOAuth();
    saveYouTubeOAuth({
      access_token: page.newAccessToken,
      refresh_token: existing?.refresh_token,
      expires_in: page.expiresIn ?? 3600,
    });
  }
  if (!continuation && homeRequestRevisions.get(mode) === revision) {
    _homeFeedCache.set(mode, { page, expiresAt: Date.now() + CLIENT_HOME_CACHE_TTL_MS });
    persistHomeFeedCache();
  }
  return page;
}

export async function fetchRemotePlaylistTracks(playlist: RemotePlaylist, signal?: AbortSignal): Promise<Track[]> {
  const params = new URLSearchParams();
  if (playlist.browseId) params.set('browseId', playlist.browseId);
  if (playlist.playlistId) params.set('playlistId', playlist.playlistId);
  if (playlist.seedVideoId) params.set('seedVideoId', playlist.seedVideoId);
  if (playlist.isMix) params.set('isMix', 'true');
  const data = await fetchJson<{ tracks: Track[] }>(`/playlist?${params.toString()}`, { signal });
  return data.tracks ?? [];
}

const CLIENT_COLLECTIONS_KEY = 'binmusic_collections_cache_v1';
const CLIENT_COLLECTIONS_TTL_MS = 15 * 60 * 1000; // 15 minutes
const CLIENT_COLLECTION_DETAIL_KEY = 'binmusic_collection_detail_v1';
const CLIENT_COLLECTION_DETAIL_TTL_MS = 30 * 60 * 1000; // 30 minutes
const CLIENT_COLLECTION_DETAIL_MAX = 20;

let _collectionsClientCache: { items: RemotePlaylist[]; expiresAt: number } | null = null;
let _collectionsHydrated = false;
const _collectionDetailCache = new Map<string, { detail: CollectionDetail; expiresAt: number }>();
let _collectionDetailHydrated = false;

function hydrateCollectionsCache(): void {
  if (_collectionsHydrated) return;
  _collectionsHydrated = true;
  try {
    const raw = localStorage.getItem(CLIENT_COLLECTIONS_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { items?: RemotePlaylist[]; expiresAt?: number };
    if (Array.isArray(parsed?.items) && typeof parsed.expiresAt === 'number' && parsed.expiresAt > Date.now()) {
      _collectionsClientCache = { items: parsed.items, expiresAt: parsed.expiresAt };
    }
  } catch {
    // ignore
  }
}

export function getCachedHomeCollections(): RemotePlaylist[] | null {
  hydrateCollectionsCache();
  if (!_collectionsClientCache) return null;
  if (_collectionsClientCache.expiresAt <= Date.now()) {
    _collectionsClientCache = null;
    try {
      localStorage.removeItem(CLIENT_COLLECTIONS_KEY);
    } catch {
      // ignore
    }
    return null;
  }
  return _collectionsClientCache.items;
}

export function invalidateClientCollectionsCache(): void {
  _collectionsClientCache = null;
  _collectionDetailCache.clear();
  try {
    localStorage.removeItem(CLIENT_COLLECTIONS_KEY);
    localStorage.removeItem(CLIENT_COLLECTION_DETAIL_KEY);
  } catch {
    // ignore
  }
}

export async function fetchHomeCollections(
  limit = 12,
  forceRefresh = false
): Promise<RemotePlaylist[]> {
  if (!forceRefresh) {
    const cached = getCachedHomeCollections();
    if (cached) return cached;
  }
  const params = new URLSearchParams({ limit: String(limit) });
  if (forceRefresh) {
    params.set('refresh', '1');
  }
  const data = await fetchJson<{ collections?: RemotePlaylist[] }>(
    `/home/collections?${params.toString()}`
  );
  const items = Array.isArray(data?.collections) ? data.collections : [];
  if (items.length > 0) {
    _collectionsClientCache = {
      items,
      expiresAt: Date.now() + CLIENT_COLLECTIONS_TTL_MS,
    };
    try {
      localStorage.setItem(CLIENT_COLLECTIONS_KEY, JSON.stringify(_collectionsClientCache));
    } catch {
      // ignore quota errors
    }
  }
  return items;
}

function hydrateCollectionDetailCache(): void {
  if (_collectionDetailHydrated) return;
  _collectionDetailHydrated = true;
  try {
    const raw = localStorage.getItem(CLIENT_COLLECTION_DETAIL_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<
      string,
      { detail?: CollectionDetail; expiresAt?: number }
    >;
    const now = Date.now();
    for (const [k, v] of Object.entries(parsed || {})) {
      if (v?.detail && typeof v.expiresAt === 'number' && v.expiresAt > now) {
        _collectionDetailCache.set(k, { detail: v.detail, expiresAt: v.expiresAt });
      }
    }
  } catch {
    // ignore
  }
}

function persistCollectionDetailCache(): void {
  try {
    const now = Date.now();
    const entries = Array.from(_collectionDetailCache.entries())
      .filter(([, v]) => v.expiresAt > now)
      .slice(-CLIENT_COLLECTION_DETAIL_MAX);
    const out: Record<string, { detail: CollectionDetail; expiresAt: number }> = {};
    for (const [k, v] of entries) {
      out[k] = v;
    }
    localStorage.setItem(CLIENT_COLLECTION_DETAIL_KEY, JSON.stringify(out));
  } catch {
    // ignore
  }
}

export async function fetchCollectionDetail(playlistId: string): Promise<CollectionDetail> {
  hydrateCollectionDetailCache();
  const cached = _collectionDetailCache.get(playlistId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.detail;
  }
  const detail = await fetchJson<CollectionDetail>(`/collections/${encodeURIComponent(playlistId)}`);
  if (detail?.tracks?.length) {
    _collectionDetailCache.set(playlistId, {
      detail,
      expiresAt: Date.now() + CLIENT_COLLECTION_DETAIL_TTL_MS,
    });
    persistCollectionDetailCache();
  }
  return detail;
}

export async function fetchRadioTracks(
  seedTrack: Track,
  excludeVideoIDs: string[],
  limit = 20,
  signal?: AbortSignal
): Promise<Track[]> {
  const params = new URLSearchParams({
    title: seedTrack.title,
    duration: String(seedTrack.duration || 0),
    exclude_ids: excludeVideoIDs.slice(0, 80).join(','),
    limit: String(limit),
  });
  const data = await fetchJson<{ tracks: Track[] }>(
    `/radio/${encodeURIComponent(seedTrack.videoID)}?${params.toString()}`,
    { signal }
  );
  return data.tracks ?? [];
}

export async function fetchUpNext(
  seed: Track, continuation: string | null, excludeIds: string[],
  allowLong: boolean, signal: AbortSignal,
): Promise<{ tracks: Track[]; continuation: string | null }> {
  await ensureFreshYouTubeOAuth();
  const params = new URLSearchParams({
    video_id: seed.videoID, limit: '20', exclude_ids: excludeIds.slice(0, 50).join(','),
    allow_long: String(allowLong), title: seed.title.slice(0, 240), artist: seed.channelName.slice(0, 180),
  });
  if (continuation) params.set('continuation', continuation);
  return fetchJson(`/queue/up-next?${params}`, { signal, cache: 'no-store' });
}

export function getLyricOffset(videoId: string, signal: AbortSignal) {
  return fetchJson<{ offset_sec: number | null }>(
    `/lyrics/${encodeURIComponent(videoId)}/offset`, { signal, cache: 'no-store' },
  );
}

export function saveLyricOffset(videoId: string, offset: number) {
  return fetchJson<{ offset_sec: number }>(`/lyrics/${encodeURIComponent(videoId)}/offset`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ offset_sec: offset }),
  });
}

const CLIENT_LYRICS_CACHE_KEY = 'binmusic_lyrics_cache_v3';
const CLIENT_LYRICS_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const CLIENT_LYRICS_MAX = 60;
const _clientLyricsCache = new Map<string, { lyrics: TrackLyrics | null; expiresAt: number }>();
let _clientLyricsHydrated = false;

function hydrateClientLyricsCache(): void {
  if (_clientLyricsHydrated) return;
  _clientLyricsHydrated = true;
  try {
    const raw = localStorage.getItem(CLIENT_LYRICS_CACHE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<
      string,
      { lyrics: TrackLyrics | null; expiresAt?: number }
    >;
    const now = Date.now();
    for (const [vid, entry] of Object.entries(parsed || {})) {
      if (entry && typeof entry.expiresAt === 'number' && entry.expiresAt > now) {
        _clientLyricsCache.set(vid, { lyrics: entry.lyrics ?? null, expiresAt: entry.expiresAt });
      }
    }
  } catch {
    // ignore
  }
}

function persistClientLyricsCache(): void {
  try {
    const now = Date.now();
    const entries = Array.from(_clientLyricsCache.entries())
      .filter(([, v]) => v.expiresAt > now)
      .slice(-CLIENT_LYRICS_MAX);
    const out: Record<string, { lyrics: TrackLyrics | null; expiresAt: number }> = {};
    for (const [k, v] of entries) {
      out[k] = v;
    }
    localStorage.setItem(CLIENT_LYRICS_CACHE_KEY, JSON.stringify(out));
  } catch {
    // ignore quota errors
  }
}

export async function fetchTrackLyrics(
  track: Track,
  signal?: AbortSignal
): Promise<TrackLyrics | null> {
  hydrateClientLyricsCache();
  const cacheKey = `${track.videoID}:${track.duration || 0}`;
  const cached = _clientLyricsCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.lyrics;
  }
  const params = new URLSearchParams({
    title: track.title,
    artist: track.channelName,
    duration: String(track.duration || 0),
    sync: 'auto',
  });
  const data = await fetchJson<{ lyrics: TrackLyrics | null }>(
    `/lyrics/${encodeURIComponent(track.videoID)}?${params.toString()}`,
    { signal }
  );
  const lyrics = data.lyrics ?? null;
  _clientLyricsCache.set(cacheKey, {
    lyrics,
    expiresAt: Date.now() + CLIENT_LYRICS_TTL_MS,
  });
  persistClientLyricsCache();
  return lyrics;
}

export interface SpotifyResolveResult {
  source_id?: string;
  spotify_track_id?: string;
  youtube_video_id: string;
  videoID: string;
  stream_url?: string | null;
  content_type?: string | null;
  expires_at?: number | null;
}

const _externalResolveMem = new Map<string, string>();

/**
 * Resolves a Deezer (dz_track_...) or Spotify (sp_...) track to its matched YouTube video_id
 * via POST /api/stream/resolve. Automatically warms _directStreamCache if stream_url is returned.
 */
export async function resolveSpotifyTrackToYouTube(
  track: Track,
  quality: AudioQuality = 'high',
  signal?: AbortSignal
): Promise<SpotifyResolveResult | null> {
  const sourceId =
    track.sourceTrackId ||
    (track.videoID.startsWith('dz_track_') ? track.videoID : '') ||
    (track.spotifyTrackId ? `sp_${track.spotifyTrackId}` : '') ||
    (track.videoID.startsWith('sp_') ? track.videoID : '');
  if (!sourceId) return null;

  const memYtId = _externalResolveMem.get(sourceId);
  if (memYtId) {
    return {
      source_id: sourceId,
      youtube_video_id: memYtId,
      videoID: memYtId,
    };
  }

  try {
    const res = await fetchJson<SpotifyResolveResult>('/stream/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source_id: sourceId,
        title: track.title,
        artist: track.channelName,
        duration: track.duration || 0,
        quality,
      }),
      signal,
    });
    if (res?.youtube_video_id) {
      _externalResolveMem.set(sourceId, res.youtube_video_id);
      if (res.stream_url) {
        const expMs = res.expires_at ? res.expires_at * 1000 : Date.now() + 90 * 60 * 1000;
        _directStreamCache.set(`${res.youtube_video_id}_${quality}`, {
          info: {
            stream_url: res.stream_url,
            duration: track.duration || 0,
            title: track.title,
            channelName: track.channelName,
            thumbnailURL: track.thumbnailURL,
            mimeType: res.content_type || 'audio/mp4',
          },
          expiresAt: expMs,
        });
      }
      return res;
    }
    return null;
  } catch {
    return null;
  }
}

export interface SponsorBlockSegment {
  start: number;
  end: number;
  category: string;
}

export interface SponsorBlockResult {
  videoID: string;
  segments: SponsorBlockSegment[];
  introSkipTo: number | null;
  outroStartAt: number | null;
}

const _sponsorBlockCache = new Map<string, SponsorBlockResult>();

export async function fetchSponsorBlockSegments(
  videoID: string,
  externalSignal?: AbortSignal
): Promise<SponsorBlockResult> {
  const empty: SponsorBlockResult = {
    videoID,
    segments: [],
    introSkipTo: null,
    outroStartAt: null,
  };
  if (!videoID || externalSignal?.aborted) return empty;
  const cached = _sponsorBlockCache.get(videoID);
  if (cached) return cached;

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const timeoutId = window.setTimeout(() => controller.abort(), 1600);
  try {
    const data = await fetchJson<SponsorBlockResult>(
      `/sponsorblock/${encodeURIComponent(videoID)}`,
      { signal: controller.signal }
    );
    const normalized: SponsorBlockResult = {
      videoID,
      segments: Array.isArray(data?.segments) ? data.segments : [],
      introSkipTo: typeof data?.introSkipTo === 'number' ? data.introSkipTo : null,
      outroStartAt: typeof data?.outroStartAt === 'number' ? data.outroStartAt : null,
    };
    if (_sponsorBlockCache.size >= 300) {
      const oldest = _sponsorBlockCache.keys().next().value;
      if (oldest) _sponsorBlockCache.delete(oldest);
    }
    _sponsorBlockCache.set(videoID, normalized);
    return normalized;
  } catch {
    return empty;
  } finally {
    window.clearTimeout(timeoutId);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

export async function testBackendHealth(customUrl?: string): Promise<string> {
  const target = (customUrl ?? '').trim().replace(/\/+$/, '') || getApiBaseUrl();
  const res = await fetch(`${target}/health`);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const json = (await res.json()) as { status?: string };
  return `Kết nối thành công (${json.status ?? 'ok'})`;
}

export async function clearBackendCache(): Promise<void> {
  await fetchJson('/cache/clear', { method: 'POST' });
}

// ---------------------------------------------------------------------------
// Device Entitlement, License Activation & Billing API
// ---------------------------------------------------------------------------

export async function fetchDeviceEntitlement(forceRefresh = false): Promise<DeviceEntitlement> {
  const q = forceRefresh ? '?refresh=1' : '';
  return fetchJson<DeviceEntitlement>(`/device/entitlement${q}`);
}

export async function sendDeviceHeartbeat(state: {
  isPlaying: boolean;
  currentTrack: string | null;
  currentVideoId?: string | null;
  currentArtist?: string | null;
  currentThumbnail?: string | null;
  currentDuration?: number | null;
}): Promise<void> {
  try {
    const model = await getDetailedDeviceName();
    await fetchJson('/device/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device_id: getDeviceIdSync(),
        device_model: model,
        device_hardware: getDeviceHardware(),
        is_playing: state.isPlaying,
        current_track: state.currentTrack,
        current_video_id: state.currentVideoId ?? null,
        current_artist: state.currentArtist ?? null,
        current_thumbnail: state.currentThumbnail ?? null,
        current_duration: state.currentDuration ?? null,
      }),
    });
  } catch {
    // non-critical telemetry — ignore transient failures
  }
}

export function sendDeviceOfflineBeacon(): void {
  try {
    const base = getApiBaseUrl();
    const url = `${base}/device/offline`;
    const body = JSON.stringify({ device_id: getDeviceIdSync() });
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([body], { type: 'application/json' });
      navigator.sendBeacon(url, blob);
    }
  } catch {
    // ignore
  }
}

export async function activateLicenseKey(code: string): Promise<{
  ok: boolean;
  code: string;
  planType: string;
  entitlement: DeviceEntitlement;
}> {
  return fetchJson('/license/activate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: code.trim(), device_id: getDeviceIdSync() }),
  });
}

export async function createBillingOrder(plan: 'MONTHLY' | 'YEARLY'): Promise<BillingOrder> {
  await ensureFreshYouTubeOAuth();
  const oauth = getStoredYouTubeOAuth();
  return fetchJson<BillingOrder>('/billing/order', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      device_id: getDeviceIdSync(),
      plan,
      user_email: oauth?.email || oauth?.name || undefined,
    }),
  });
}

export async function fetchBillingOrderStatus(orderCode: string): Promise<BillingOrder> {
  return fetchJson<BillingOrder>(`/billing/order/${encodeURIComponent(orderCode)}`);
}

// ---------------------------------------------------------------------------
// Admin API (uses X-Admin-Token entered at /admin, never hardcoded in frontend)
// ---------------------------------------------------------------------------

async function fetchAdminJson<T>(
  path: string,
  adminToken: string,
  init?: RequestInit
): Promise<T> {
  const base = getApiBaseUrl();
  const res = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      'X-Device-Id': getDeviceIdSync(),
      'X-Admin-Token': adminToken.trim(),
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    let message = `HTTP ${res.status}`;
    try {
      const errBody = await res.json();
      if (errBody?.detail) message = String(errBody.detail);
    } catch {
      // ignore
    }
    throw new Error(message);
  }
  return res.json() as Promise<T>;
}

export async function adminFetchStats(adminToken: string): Promise<AdminStats> {
  return fetchAdminJson<AdminStats>('/admin/stats', adminToken);
}

export async function adminFetchDevices(
  adminToken: string,
  query = '',
  limit = 150
): Promise<AdminDeviceRecord[]> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (query.trim()) params.set('q', query.trim());
  const data = await fetchAdminJson<{ devices: AdminDeviceRecord[] }>(
    `/admin/devices?${params.toString()}`,
    adminToken
  );
  return data.devices ?? [];
}

export async function adminFetchDeviceHistory(
  adminToken: string,
  deviceId: string,
  limit = 100
): Promise<AdminHistoryResponse> {
  return fetchAdminJson<AdminHistoryResponse>(
    `/admin/devices/${encodeURIComponent(deviceId)}/history?limit=${limit}`,
    adminToken
  );
}

export async function adminFetchAccountHistory(
  adminToken: string,
  email: string,
  limit = 100
): Promise<AdminHistoryResponse> {
  const params = new URLSearchParams({ email, limit: String(limit) });
  return fetchAdminJson<AdminHistoryResponse>(
    `/admin/accounts/history?${params.toString()}`,
    adminToken
  );
}

export async function adminUpdateDevice(
  adminToken: string,
  deviceId: string,
  payload: {
    plan?: DevicePlan;
    extend_days?: number;
    is_blocked?: boolean;
    device_name?: string;
  }
): Promise<AdminDeviceRecord> {
  const data = await fetchAdminJson<{ device: AdminDeviceRecord }>(
    `/admin/devices/${encodeURIComponent(deviceId)}`,
    adminToken,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }
  );
  return data.device;
}

export async function adminFetchKeys(
  adminToken: string,
  query = '',
  status = ''
): Promise<AdminLicenseKey[]> {
  const params = new URLSearchParams({ limit: '200' });
  if (query.trim()) params.set('q', query.trim());
  if (status.trim()) params.set('status', status.trim());
  const data = await fetchAdminJson<{ keys: AdminLicenseKey[] }>(
    `/admin/keys?${params.toString()}`,
    adminToken
  );
  return data.keys ?? [];
}

export async function adminCreateKeys(
  adminToken: string,
  payload: {
    plan_type: LicensePlanType;
    quantity: number;
    max_devices: number;
    note: string;
    assigned_device_id?: string | null;
    auto_activate?: boolean;
  }
): Promise<AdminLicenseKey[]> {
  const data = await fetchAdminJson<{ keys: AdminLicenseKey[] }>('/admin/keys', adminToken, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return data.keys ?? [];
}

export async function adminRevokeKey(
  adminToken: string,
  code: string
): Promise<AdminLicenseKey> {
  const data = await fetchAdminJson<{ key: AdminLicenseKey }>(
    `/admin/keys/${encodeURIComponent(code)}/revoke`,
    adminToken,
    { method: 'POST' }
  );
  return data.key;
}

export async function adminMarkOrderPaid(
  adminToken: string,
  orderCode: string
): Promise<{ ok: boolean; issuedKey: string; deviceId: string }> {
  return fetchAdminJson(`/admin/orders/${encodeURIComponent(orderCode)}/mark-paid`, adminToken, {
    method: 'POST',
  });
}
