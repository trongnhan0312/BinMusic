import {
  AudioQuality,
  HomeFeedMode,
  HomeFeedPage,
  RemotePlaylist,
  SponsorBlockSegment,
  Track,
  TrackLyrics,
} from '../types/music';

const API_BASE_KEY = 'binmusic_api_base_url';
const YOUTUBE_COOKIE_KEY = 'binmusic_youtube_cookie';
const YOUTUBE_OAUTH_KEY = 'binmusic_youtube_oauth';
const ACCESS_PASSCODE_KEY = 'binmusic_access_passcode';
const AUDIO_QUALITY_KEY = 'binmusic_audio_quality';

function readActiveAudioQuality(): AudioQuality {
  try {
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
}

export function getStoredPasscode(): string {
  return localStorage.getItem(ACCESS_PASSCODE_KEY)?.trim() ?? '';
}

export function setStoredPasscode(code: string): void {
  const trimmed = code.trim();
  if (!trimmed) {
    localStorage.removeItem(ACCESS_PASSCODE_KEY);
  } else {
    localStorage.setItem(ACCESS_PASSCODE_KEY, trimmed);
  }
}

export function getApiBaseUrl(): string {
  const saved = localStorage.getItem(API_BASE_KEY)?.trim() ?? '';
  if (!saved) {
    return '/api';
  }
  return saved.replace(/\/+$/, '');
}

export function setApiBaseUrl(url: string): void {
  const trimmed = url.trim().replace(/\/+$/, '');
  if (!trimmed) {
    localStorage.removeItem(API_BASE_KEY);
  } else {
    localStorage.setItem(API_BASE_KEY, trimmed);
  }
}

export function getStoredYouTubeCookie(): string {
  return localStorage.getItem(YOUTUBE_COOKIE_KEY)?.trim() ?? '';
}

export function saveYouTubeCookie(rawCookie: string): boolean {
  const cleaned = rawCookie.replace(/[\r\n]/g, '').trim();
  if (!cleaned) {
    return false;
  }
  const hasSapisid = /(?:^|;\s*)(SAPISID|__Secure-3PAPISID)=([^;]+)/.test(cleaned);
  if (!hasSapisid) {
    return false;
  }
  localStorage.setItem(YOUTUBE_COOKIE_KEY, cleaned);
  return true;
}

export function clearYouTubeCookie(): void {
  localStorage.removeItem(YOUTUBE_COOKIE_KEY);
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
}): void {
  const existing = getStoredYouTubeOAuth();
  const expiresAt = Date.now() + Math.max(60, (data.expires_in ?? 3600) - 60) * 1000;
  const payload: YouTubeOAuthTokens = {
    access_token: data.access_token,
    refresh_token: data.refresh_token ?? existing?.refresh_token,
    expires_at: expiresAt,
  };
  localStorage.setItem(YOUTUBE_OAUTH_KEY, JSON.stringify(payload));
}

export function clearYouTubeOAuth(): void {
  localStorage.removeItem(YOUTUBE_OAUTH_KEY);
}

export function isYouTubeLoggedIn(): boolean {
  return Boolean(getStoredYouTubeCookie() || getStoredYouTubeOAuth());
}

export function logoutYouTubeAll(): void {
  clearYouTubeCookie();
  clearYouTubeOAuth();
}

function buildHeaders(): HeadersInit {
  const headers: Record<string, string> = {};
  const cookie = getStoredYouTubeCookie();
  if (cookie) {
    headers['X-YouTube-Cookie'] = cookie;
  }
  const oauth = getStoredYouTubeOAuth();
  if (oauth?.access_token) {
    headers['X-YouTube-OAuth'] = oauth.access_token;
  }
  const passcode = getStoredPasscode();
  if (passcode) {
    headers['X-Access-Passcode'] = passcode;
  }
  return headers;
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

export async function prefetchAudioInfo(
  videoID: string,
  quality: AudioQuality = readActiveAudioQuality()
): Promise<{
  stream_url: string;
  duration: number;
  title: string;
  channelName: string;
  thumbnailURL: string;
}> {
  return fetchJson(`/audio?v=${encodeURIComponent(videoID)}&quality=${encodeURIComponent(quality)}`);
}

const _prefetchedAt = new Map<string, number>();
const PREFETCH_COOLDOWN_MS = 5 * 60 * 1000;
let _prefetchBatchTimer: number | null = null;
const _pendingBatchIds = new Set<string>();
let _pendingBatchQuality: AudioQuality = 'high';
let _prefetchAbortController: AbortController | null = null;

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
}

function _dispatchPrefetch(videoIDs: string[], quality: AudioQuality): Promise<void> {
  if (!_prefetchAbortController || _prefetchAbortController.signal.aborted) {
    _prefetchAbortController = new AbortController();
  }
  const { signal } = _prefetchAbortController;
  return fetchJson('/prefetch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ videoIDs, quality }),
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
  error?: string;
}> {
  return fetchJson('/auth/youtube/device/poll', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_code: deviceCode }),
  });
}

export async function searchYouTube(query: string): Promise<Track[]> {
  const data = await fetchJson<{ tracks: Track[] }>(
    `/search?q=${encodeURIComponent(query.trim())}`
  );
  return data.tracks ?? [];
}

export async function fetchHomeFeed(
  mode: HomeFeedMode,
  continuation?: string | null
): Promise<HomeFeedPage> {
  const params = new URLSearchParams({ mode });
  if (continuation) {
    params.set('continuation', continuation);
  }
  return fetchJson<HomeFeedPage>(`/home?${params.toString()}`);
}

export async function fetchRemotePlaylistTracks(playlist: RemotePlaylist): Promise<Track[]> {
  const params = new URLSearchParams();
  if (playlist.browseId) params.set('browseId', playlist.browseId);
  if (playlist.playlistId) params.set('playlistId', playlist.playlistId);
  if (playlist.seedVideoId) params.set('seedVideoId', playlist.seedVideoId);
  if (playlist.isMix) params.set('isMix', 'true');
  const data = await fetchJson<{ tracks: Track[] }>(`/playlist?${params.toString()}`);
  return data.tracks ?? [];
}

export async function fetchRadioTracks(
  seedTrack: Track,
  excludeVideoIDs: string[],
  limit = 22
): Promise<Track[]> {
  const params = new URLSearchParams({
    v: seedTrack.videoID,
    title: seedTrack.title,
    exclude: excludeVideoIDs.join(','),
    limit: String(limit),
  });
  const data = await fetchJson<{ tracks: Track[] }>(`/radio?${params.toString()}`);
  return data.tracks ?? [];
}

export async function fetchTrackLyrics(track: Track): Promise<TrackLyrics | null> {
  const params = new URLSearchParams({
    title: track.title,
    artist: track.channelName,
    duration: String(track.duration || 0),
  });
  const data = await fetchJson<{ lyrics: TrackLyrics | null }>(`/lyrics?${params.toString()}`);
  return data.lyrics ?? null;
}

export async function fetchSponsorBlockSegments(videoID: string): Promise<SponsorBlockSegment[]> {
  const data = await fetchJson<{ segments: SponsorBlockSegment[] }>(
    `/sponsorblock?v=${encodeURIComponent(videoID)}`
  );
  return data.segments ?? [];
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
