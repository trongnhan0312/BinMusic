import type { DjMetadata } from './DJAutoMixEngine';

export async function analyzeDeckAudio(blob: Blob, signal: AbortSignal): Promise<DjMetadata | null> {
  if (signal.aborted || blob.size > 8 * 1024 * 1024) return null;
  const context = new OfflineAudioContext(1, 1, 44100);
  const decoded = await context.decodeAudioData(await blob.arrayBuffer());
  if (signal.aborted || decoded.duration < 12 || decoded.duration > 360) return null;

  const samples = decoded.getChannelData(0).slice();
  return new Promise(resolve => {
    const worker = new Worker(new URL('./djAnalysis.worker.ts', import.meta.url));
    const finish = (result: DjMetadata | null) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      worker.terminate();
      resolve(result);
    };
    const onAbort = () => finish(null);
    const timer = window.setTimeout(onAbort, 30000);
    signal.addEventListener('abort', onAbort, { once: true });
    worker.onmessage = (event: MessageEvent<DjMetadata | null>) => finish(event.data);
    worker.onerror = onAbort;
    worker.postMessage(samples, [samples.buffer]);
  });
}
