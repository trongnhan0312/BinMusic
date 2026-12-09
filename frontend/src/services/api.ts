import {
  AudioQuality,
  HomeFeedMode,
  HomeFeedPage,
  RemotePlaylist,
  Track,
  TrackLyrics,
  YouTubeAuthStatus,
} from '../types/music';

const API_BASE_KEY = 'binmusic_api_base_url';
const YOUTUBE_COOKIE_KEY = 'binmusic_youtube_cookie';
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

export function normalizeRawCookieInput(rawCookie: string): string | null {
  const text = rawCookie.trim();
  if (!text) return null;

  const map = new Map<string, string>();

  // 1. JSON array or object (e.g. Cookie-Editor export)
  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.cookies)
          ? parsed.cookies
          : null;
      if (list) {
        for (const entry of list) {
          if (entry && typeof entry.name === 'string' && entry.value !== undefined) {
            const k = entry.name.trim();
            const v = String(entry.value).trim();
            if (k && v) map.set(k, v);
          }
        }
      } else if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && k.trim() && v.trim()) {
            map.set(k.trim(), v.trim());
          }
        }
      }
    } catch {
      // fall through
    }
  }

  // 2. Netscape cookies.txt format (tab-separated)
  if (map.size === 0 && text.includes('\t')) {
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const parts = line.split('\t');
      if (parts.length >= 7) {
        const k = parts[5].trim();
        const v = parts[6].trim();
        if (k && v) map.set(k, v);
      }
    }
  }

  // 3. Standard HTTP Cookie header format
  if (map.size === 0) {
    let cleaned = text.replace(/^cookie\s*:\s*/i, '').replace(/[\r\n]+/g, ' ').trim();
    if (
      (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
      (cleaned.startsWith("'") && cleaned.endsWith("'"))
    ) {
      cleaned = cleaned.slice(1, -1).trim();
    }
    for (const pair of cleaned.split(';')) {
      const idx = pair.indexOf('=');
      if (idx > 0) {
        const k = pair.slice(0, idx).trim();
        const v = pair.slice(idx + 1).trim();
        if (k && v) map.set(k, v);
      }
    }
  }

  if (!map.has('SAPISID') && !map.has('__Secure-3PAPISID') && !map.has('__Secure-1PAPISID')) {
    return null;
  }

  // Keep only safe ASCII header characters
  const pairs: string[] = [];
  for (const [k, v] of map.entries()) {
    const safeK = k.replace(/[^\x21-\x7E]/g, '');
    const safeV = v.replace(/[^\x20-\x7E]/g, '');
    if (safeK && safeV) {
      pairs.push(`${safeK}=${safeV}`);
    }
  }
  return pairs.length ? pairs.join('; ') : null;
}

export function saveYouTubeCookie(rawCookie: string): boolean {
  const normalized = normalizeRawCookieInput(rawCookie);
  if (!normalized) {
    return false;
  }
  localStorage.setItem(YOUTUBE_COOKIE_KEY, normalized);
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
  return fetchJson<YouTubeAuthStatus>('/auth/youtube/status');
}

export async function saveAndVerifyYouTubeCookie(rawCookie: string): Promise<{
  ok: boolean;
  loggedIn: boolean;
  accountName?: string | null;
  expired?: boolean;
  normalizedCookie?: string;
}> {
  const res = await fetchJson<{
    ok: boolean;
    loggedIn: boolean;
    accountName?: string | null;
    expired?: boolean;
    normalizedCookie?: string;
  }>('/auth/youtube/cookie', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cookie: rawCookie }),
  });
  if (res.ok && res.loggedIn && res.normalizedCookie) {
    localStorage.setItem(YOUTUBE_COOKIE_KEY, res.normalizedCookie);
    invalidateClientHomeCache();
  }
  return res;
}

export async function logoutYouTubeServer(): Promise<void> {
  try {
    await fetchJson('/auth/youtube/logout', { method: 'POST' });
  } catch {
    // ignore network failure on logout
  } finally {
    logoutYouTubeAll();
    invalidateClientHomeCache();
  }
}

const _homeFeedCache = new Map<HomeFeedMode, HomeFeedPage>();

export function invalidateClientHomeCache(): void {
  _homeFeedCache.clear();
}

export function getCachedHomeFeed(mode: HomeFeedMode): HomeFeedPage | null {
  return _homeFeedCache.get(mode) ?? null;
}

export async function fetchHomeFeed(
  mode: HomeFeedMode,
  continuation?: string | null,
  forceRefresh = false
): Promise<HomeFeedPage> {
  if (!continuation && !forceRefresh) {
    const cached = _homeFeedCache.get(mode);
    if (cached) return cached;
  }
  const params = new URLSearchParams({ mode });
  if (continuation) {
    params.set('continuation', continuation);
  }
  if (forceRefresh) {
    params.set('refresh', '1');
  }
  const page = await fetchJson<HomeFeedPage>(`/home?${params.toString()}`);
  if (!continuation) {
    _homeFeedCache.set(mode, page);
  }
  return page;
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
  const data = await fetchJson<{ lyrics: TrackLyrics | null }>(
    `/lyrics/${encodeURIComponent(track.videoID)}?${params.toString()}`
  );
  return data.lyrics ?? null;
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
