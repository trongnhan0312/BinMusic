const RECENT_PLAYED_IDS_KEY = 'binmusic_recent_played_ids_v1';
const MAX_RECENT_PLAYED_IDS = 50;

export function getStoredRecentPlayedIds(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_PLAYED_IDS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      .slice(0, MAX_RECENT_PLAYED_IDS);
  } catch {
    return [];
  }
}

export function addStoredRecentPlayedId(videoID: string): string[] {
  const clean = (videoID || '').trim();
  const prev = getStoredRecentPlayedIds();
  if (!clean) return prev;
  const next = [clean, ...prev.filter((id) => id !== clean)].slice(0, MAX_RECENT_PLAYED_IDS);
  try {
    localStorage.setItem(RECENT_PLAYED_IDS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
  return next;
}
