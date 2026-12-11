import { AUDIO_RETRY_DELAY_MS } from '../store/playerStore';

const MAX_TRACKS = 4;
const MAX_TRACK_BYTES = 12 * 1024 * 1024;
const PREFIX_BYTES = 512 * 1024;

type CachedAudio = { blob: Blob; url: string };

export class AudioBlobCache {
  private readonly tracks = new Map<string, CachedAudio>();
  private readonly failures = new Map<string, number>();

  get(source: string): string | undefined {
    const entry = this.tracks.get(source);
    if (!entry) return undefined;
    this.tracks.delete(source);
    this.tracks.set(source, entry);
    // Playback owns this URL and can keep using it after the cache evicts the entry.
    return URL.createObjectURL(entry.blob);
  }

  async prefetch(source: string, full: boolean, signal: AbortSignal): Promise<void> {
    if (signal.aborted || this.tracks.has(source) || (this.failures.get(source) ?? 0) > Date.now()) return;
    const options = { signal, headers: full ? undefined : { Range: `bytes=0-${PREFIX_BYTES - 1}` } };
    let response = await fetch(source, options);
    if (response.status >= 500) {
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
      response = await fetch(retrySource, options);
      if (response.status >= 500) {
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
