import { Track } from '../types/music';
import { getAudioStreamProxyUrl, getStoredPasscode } from './api';

export interface OfflineTrackRecord {
  videoID: string;
  title: string;
  channelName: string;
  duration: number;
  thumbnailURL: string;
  fileSizeBytes: number;
  mimeType: string;
  downloadedAt: number;
}

const DB_NAME = 'binmusic_offline_db';
const DB_VERSION = 1;
const STORE_META = 'meta';
const STORE_BLOBS = 'blobs';
const OFFLINE_IDS_KEY = 'binmusic_offline_ids';

function readOfflineIdSet(): Set<string> {
  try {
    const raw = localStorage.getItem(OFFLINE_IDS_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? new Set(arr.filter((x) => typeof x === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

function writeOfflineIdSet(ids: Set<string>): void {
  try {
    localStorage.setItem(OFFLINE_IDS_KEY, JSON.stringify(Array.from(ids)));
  } catch {
    // ignore
  }
}

export function hasOfflineTrackSync(videoID: string): boolean {
  return readOfflineIdSet().has(videoID);
}

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'videoID' });
      }
      if (!db.objectStoreNames.contains(STORE_BLOBS)) {
        db.createObjectStore(STORE_BLOBS);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function listOfflineRecords(): Promise<OfflineTrackRecord[]> {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readonly');
      const store = tx.objectStore(STORE_META);
      const req = store.getAll();
      req.onsuccess = () => {
        const list = (req.result as OfflineTrackRecord[]) ?? [];
        list.sort((a, b) => b.downloadedAt - a.downloadedAt);
        writeOfflineIdSet(new Set(list.map((r) => r.videoID)));
        resolve(list);
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function getOfflineBlobUrl(videoID: string): Promise<string | null> {
  try {
    const db = await openDB();
    const blob = await new Promise<Blob | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE_BLOBS, 'readonly');
      const req = tx.objectStore(STORE_BLOBS).get(videoID);
      req.onsuccess = () => resolve(req.result as Blob | undefined);
      req.onerror = () => reject(req.error);
    });
    if (!blob || blob.size === 0) return null;
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

export async function downloadTrackOffline(track: Track): Promise<OfflineTrackRecord> {
  const url = getAudioStreamProxyUrl(track.videoID);
  const headers: Record<string, string> = {};
  const passcode = getStoredPasscode();
  if (passcode) {
    headers['X-Access-Passcode'] = passcode;
  }

  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const blob = await res.blob();
  if (blob.size === 0) {
    throw new Error('Dữ liệu âm thanh rỗng');
  }

  const record: OfflineTrackRecord = {
    videoID: track.videoID,
    title: track.title,
    channelName: track.channelName,
    duration: track.duration,
    thumbnailURL: track.thumbnailURL,
    fileSizeBytes: blob.size,
    mimeType: blob.type || 'audio/mp4',
    downloadedAt: Date.now(),
  };

  const db = await openDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_META, STORE_BLOBS], 'readwrite');
    tx.objectStore(STORE_META).put(record);
    tx.objectStore(STORE_BLOBS).put(blob, track.videoID);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });

  const nextIds = readOfflineIdSet();
  nextIds.add(track.videoID);
  writeOfflineIdSet(nextIds);

  return record;
}

export async function deleteOfflineTrack(videoID: string): Promise<void> {
  const db = await openDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_META, STORE_BLOBS], 'readwrite');
    tx.objectStore(STORE_META).delete(videoID);
    tx.objectStore(STORE_BLOBS).delete(videoID);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  const nextIds = readOfflineIdSet();
  nextIds.delete(videoID);
  writeOfflineIdSet(nextIds);
}

export async function clearAllOfflineTracks(): Promise<void> {
  const db = await openDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_META, STORE_BLOBS], 'readwrite');
    tx.objectStore(STORE_META).clear();
    tx.objectStore(STORE_BLOBS).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 KB';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(0)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}
