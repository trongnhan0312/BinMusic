import { getLyricOffset, saveLyricOffset } from '../services/api';

type Offset = { value: number; pending?: string };
const writes = new Map<string, Promise<void>>();
const newest = new Map<string, Offset>();

function key(id: string) {
  return `binmusic.lyric.offset.v2.${id}`;
}

export function readLyricOffset(id: string): Offset {
  try {
    const stored = localStorage.getItem(key(id));
    if (stored) {
      const offset = JSON.parse(stored) as Offset;
      if (Number.isFinite(offset.value)) return offset;
    }
    const legacy = localStorage.getItem(`binmusic.lyric.offset.${id}`);
    if (legacy !== null && Number.isFinite(Number(legacy))) {
      return { value: -Number(legacy) };
    }
  } catch { /* Use the last in-memory value if local storage is unavailable. */ }
  return newest.get(id) ?? { value: 0 };
}

function store(id: string, offset: Offset) {
  newest.set(id, offset);
  try { localStorage.setItem(key(id), JSON.stringify(offset)); } catch { /* Keep the edit in memory. */ }
}

function send(id: string, edit: Offset): Promise<void> {
  const work = (writes.get(id) ?? Promise.resolve()).then(async () => {
    if (readLyricOffset(id).pending !== edit.pending) return;
    try {
      await saveLyricOffset(id, edit.value);
      if (readLyricOffset(id).pending === edit.pending) store(id, { value: edit.value });
    } catch { /* Pending edits are retried when the lyrics are opened again. */ }
  });
  writes.set(id, work);
  void work.finally(() => { if (writes.get(id) === work) writes.delete(id); });
  return work;
}

export function changeLyricOffset(id: string, value: number): number {
  const rounded = Math.min(15, Math.max(-15, Math.round(value * 10) / 10));
  const edit = { value: rounded, pending: crypto.randomUUID?.() ?? Math.random().toString(36) };
  store(id, edit);
  void send(id, edit);
  return rounded;
}

export async function syncLyricOffset(id: string, signal: AbortSignal): Promise<number | null> {
  const start = readLyricOffset(id);
  if (start.pending) {
    await send(id, start);
    return null;
  }
  const result = await getLyricOffset(id, signal);
  const current = readLyricOffset(id);
  if (signal.aborted || current.pending || current.value !== start.value) return null;
  if (result.offset_sec !== null) {
    store(id, { value: result.offset_sec });
    return result.offset_sec;
  }
  if (start.value !== 0) changeLyricOffset(id, start.value);
  return null;
}
