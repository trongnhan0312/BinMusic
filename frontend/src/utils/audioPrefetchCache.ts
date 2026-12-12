import { AUDIO_RETRY_DELAY_MS } from '../store/playerStore';
import { reportPlaybackLog } from './playbackTelemetry';

const MAX_TRACKS = 4;
const MAX_TRACK_BYTES = 12 * 1024 * 1024;
const PREFIX_BYTES = 512 * 1024;

type CachedAudio = { blob: Blob; url: string };

export class AudioBlobCache {
  private readonly tracks = new Map<string, CachedAudio>();
  private readonly failures = new Map<string, number>();

  getBlob(source: string): Blob | undefined {
    return this.tracks.get(source)?.blob;
  }

  get(source: string): string | undefined {
    const entry = this.tracks.get(source);
    if (!entry) return undefined;
    this.tracks.delete(source);
    this.tracks.set(source, entry);
    // Playback owns this URL and can keep using it after the cache evicts the entry.
    return URL.createObjectURL(entry.blob);
  }

  async prefetch(source: string, full: boolean, signal: AbortSignal, videoId?: string): Promise<void> {
    if (signal.aborted || this.tracks.has(source) || (this.failures.get(source) ?? 0) > Date.now()) return;
    const options = { signal, headers: full ? undefined : { Range: `bytes=0-${PREFIX_BYTES - 1}` } };
    const startedAt = performance.now();
    const fetchAudio = async (url: string) => {
      const result = await fetch(url, options);
      if (result.status === 403 || result.status >= 500) {
        reportPlaybackLog({
          event: 'stream_error', video_id: videoId, source: 'network_stream',
          hidden: document.hidden, status: result.status,
          elapsed_ms: Math.round(performance.now() - startedAt),
        });
      }
      return result;
    };
    let response = await fetchAudio(source);
    if (response.status === 403 || response.status >= 500) {
      await response.body?.cancel();
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          resolve();
        };
        const timer = setTimeout(finish, AUDIO_RETRY_DELAY_MS);
        signal.addEventListener('abort', finish, { once: true });
        if (signal.aborted) finish();
      });
      if (signal.aborted) return;
      const retrySource = source.replace(/([?&]quality=)saver(?=&|$)/, '$1standard');
      response = await fetchAudio(retrySource);
      if (response.status === 403 || response.status >= 500) {
        this.failures.delete(source);
        this.failures.set(source, Date.now() + 30_000);
        if (this.failures.size > 24) {
          const oldest = this.failures.keys().next().value;
          if (oldest !== undefined) this.failures.delete(oldest);
        }
      }
    }
    const expectedStatus = full ? 200 : 206;
    const limit = full ? MAX_TRACK_BYTES : PREFIX_BYTES;
    const type = response.headers.get('Content-Type')?.split(';')[0].trim();
    if (response.status !== expectedStatus || type !== 'audio/mp4' ||
        Number(response.headers.get('Content-Length')) > limit) {
      await response.body?.cancel();
      return;
    }

    // Read to completion to give the browser a chance to reuse the HTTP range.
    // A prefix by itself is not a playable MP4 file.
    const reader = response.body?.getReader();
    if (!reader) return;
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          await reader.cancel();
          return;
        }
        if (full) chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    if (!full || signal.aborted || !size || this.tracks.has(source)) return;
    const elapsedMs = Math.round(performance.now() - startedAt);
    if (elapsedMs > 1200) {
      reportPlaybackLog({
        event: 'slow_load', video_id: videoId, source: 'network_stream',
        hidden: document.hidden, elapsed_ms: elapsedMs,
      });
    }
    const blob = new Blob(chunks, { type });
    this.tracks.set(source, { blob, url: URL.createObjectURL(blob) });
    while (this.tracks.size > MAX_TRACKS) {
      const oldest = this.tracks.keys().next().value;
      if (oldest === undefined) break;
      URL.revokeObjectURL(this.tracks.get(oldest)!.url);
      this.tracks.delete(oldest);
    }
  }

  clear(): void {
    for (const { url } of this.tracks.values()) URL.revokeObjectURL(url);
    this.tracks.clear();
    this.failures.clear();
  }
}
