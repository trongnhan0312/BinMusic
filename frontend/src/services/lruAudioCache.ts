import { AudioQuality } from '../types/music';
import { getAudioCorsProxyUrl, getStoredPasscode } from './api';

const LRU_DB_NAME = 'binmusic_lru_audio_v1';
const LRU_DB_VERSION = 1;
const STORE_ENTRIES = 'entries';
const LRU_IDS_STORAGE_KEY = 'binmusic_lru_audio_ids_v1';
const MAX_LRU_TRACKS = 12;
const MAX_LRU_FILE_BYTES = 12 * 1024 * 1024; // 12 MB per track max

interface LruAudioRecord {
  videoID: string;
  blob: Blob;
  size: number;
  lastUsedAt: number;
}

let _knownIds: Set<string> | null = null;
const _inFlightCaches = new Set<string>();

function readKnownIds(): Set<string> {
  if (_knownIds !== null) return _knownIds;
  try {
    const raw = localStorage.getItem(LRU_IDS_STORAGE_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        _knownIds = new Set(arr.filter((x): x is string => typeof x === 'string' && x.length > 0));
        return _knownIds;
      }
    }
  } catch {
    // ignore
  }
  _knownIds = new Set();
  return _knownIds;
}

function persistKnownIds(ids: Set<string>): void {
  _knownIds = ids;
  try {
    localStorage.setItem(LRU_IDS_STORAGE_KEY, JSON.stringify(Array.from(ids)));
  } catch {
    // ignore storage quota errors
  }
}

export function hasLruCachedAudioSync(videoID: string): boolean {
  if (!videoID) return false;
  return readKnownIds().has(videoID);
}

function openLruDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(LRU_DB_NAME, LRU_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_ENTRIES)) {
          db.createObjectStore(STORE_ENTRIES, { keyPath: 'videoID' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function getLruAudioBlobUrl(videoID: string): Promise<string | null> {
  if (!videoID) return null;
  const db = await openLruDb();
  if (!db) return null;
  try {
    const rec = await new Promise<LruAudioRecord | undefined>((resolve) => {
      const tx = db.transaction(STORE_ENTRIES, 'readonly');
      const req = tx.objectStore(STORE_ENTRIES).get(videoID);
      req.onsuccess = () => resolve(req.result as LruAudioRecord | undefined);
      req.onerror = () => resolve(undefined);
    });
    if (!rec?.blob || rec.blob.size === 0) {
      const ids = readKnownIds();
      if (ids.delete(videoID)) persistKnownIds(ids);
      return null;
    }
    // Touch LRU timestamp in background
    try {
      const tx = db.transaction(STORE_ENTRIES, 'readwrite');
      tx.objectStore(STORE_ENTRIES).put({ ...rec, lastUsedAt: Date.now() });
    } catch {
      // ignore touch errors
    }
    return URL.createObjectURL(rec.blob);
  } catch {
    return null;
  }
}

function shouldSkipBackgroundCacheOnNetwork(): boolean {
  if (typeof navigator === 'undefined') return true;
  if (navigator.onLine === false) return true;
  const conn = (navigator as Navigator & {
    connection?: { saveData?: boolean; effectiveType?: string };
  }).connection;
  if (conn?.saveData) return true;
  const eff = (conn?.effectiveType || '').toLowerCase();
  if (eff === 'slow-2g' || eff === '2g') return true;
  return false;
}

export async function cacheTrackAudioInBackground(
  videoID: string,
  quality: AudioQuality = 'high',
  signal?: AbortSignal
): Promise<void> {
  if (!videoID || hasLruCachedAudioSync(videoID) || _inFlightCaches.has(videoID)) return;
  if (shouldSkipBackgroundCacheOnNetwork()) return;

  _inFlightCaches.add(videoID);
  try {
    const url = getAudioCorsProxyUrl(videoID, { quality });
    const headers: Record<string, string> = {};
    const passcode = getStoredPasscode();
    if (passcode) headers['X-Access-Passcode'] = passcode;

    const resp = await fetch(url, { headers, signal });
    if (!resp.ok) return;
    const lenHdr = resp.headers.get('content-length');
    if (lenHdr && Number(lenHdr) > MAX_LRU_FILE_BYTES) {
      await resp.body?.cancel();
      return;
    }

    const blob = await resp.blob();
    if (signal?.aborted || !blob || blob.size === 0 || blob.size > MAX_LRU_FILE_BYTES) return;

    const db = await openLruDb();
    if (!db) return;

    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_ENTRIES, 'readwrite');
        const store = tx.objectStore(STORE_ENTRIES);
        store.put({
          videoID,
          blob,
          size: blob.size,
          lastUsedAt: Date.now(),
        } as LruAudioRecord);

        const allReq = store.getAll();
        allReq.onsuccess = () => {
          const all = (allReq.result as LruAudioRecord[]) || [];
          all.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
          const kept = all.slice(0, MAX_LRU_TRACKS);
          const evicted = all.slice(MAX_LRU_TRACKS);
          for (const old of evicted) {
            store.delete(old.videoID);
          }
          persistKnownIds(new Set(kept.map((r) => r.videoID)));
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  } catch {
    // ignore background cache / abort / quota errors
  } finally {
    _inFlightCaches.delete(videoID);
  }
}
