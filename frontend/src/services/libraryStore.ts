import { Playlist, Track } from '../types/music';
import { uidForTrack } from '../utils/time';

const LIBRARY_STORAGE_KEY = 'binmusic_playlists_v1';
export const DEFAULT_FAVORITES_NAME = 'Yêu thích';

function createId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `pl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function loadPlaylists(): Playlist[] {
  try {
    const raw = localStorage.getItem(LIBRARY_STORAGE_KEY);
    const parsed: Playlist[] = raw ? JSON.parse(raw) : [];
    const list = Array.isArray(parsed) ? parsed : [];
    if (!list.some((p) => p.name === DEFAULT_FAVORITES_NAME)) {
      list.unshift({
        id: createId(),
        name: DEFAULT_FAVORITES_NAME,
        tracks: [],
        createdAt: Date.now(),
      });
      savePlaylists(list);
    }
    return list;
  } catch {
    const fallback: Playlist[] = [
      {
        id: createId(),
        name: DEFAULT_FAVORITES_NAME,
        tracks: [],
        createdAt: Date.now(),
      },
    ];
    savePlaylists(fallback);
    return fallback;
  }
}

export function savePlaylists(playlists: Playlist[]): void {
  try {
    localStorage.setItem(LIBRARY_STORAGE_KEY, JSON.stringify(playlists));
  } catch {
    // ignore storage errors in Safari Private Mode or QuotaExceededError
  }
}

export function detachTrack(track: Track): Track {
  return {
    uid: uidForTrack(track),
    videoID: track.videoID,
    title: track.title,
    channelName: track.channelName,
    duration: track.duration,
    thumbnailURL: track.thumbnailURL,
  };
}
