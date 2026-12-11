import { getApiBaseUrl, getStoredPasscode } from '../services/api';

export type MediaSkipAction = 'nexttrack' | 'previoustrack';
export type PlaybackSource = 'blob_cache' | 'network_stream' | 'offline';

export interface PlaybackLog {
  event: 'media_skip' | 'slow_load' | 'stream_error';
  hidden: boolean;
  action?: MediaSkipAction;
  source?: PlaybackSource;
  outcome?: 'playing' | 'failed' | 'unavailable' | 'superseded';
  video_id?: string;
  elapsed_ms?: number;
  status?: number;
}

export function reportPlaybackLog(entry: PlaybackLog): void {
  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const passcode = getStoredPasscode();
    if (passcode) headers['X-Access-Passcode'] = passcode;
    void fetch(`${getApiBaseUrl()}/debug/client-log`, {
      method: 'POST',
      headers,
      keepalive: true,
      body: JSON.stringify(entry),
    }).catch(() => {});
  } catch {
    // Diagnostics must not interfere with playback or media action callbacks.
  }
}
