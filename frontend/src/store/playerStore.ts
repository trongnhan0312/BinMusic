import {
  DirectAudioInfo,
  getAudioCorsProxyUrl,
  getCachedDirectAudioInfo,
  prefetchBatchDirectStreams,
} from '../services/api';
import { AudioQuality, AudioQualityMode, Track } from '../types/music';

export const AUDIO_QUALITY_KEY = 'binmusic_audio_quality';
export const AUDIO_QUALITY_MODE_KEY = 'binmusic_audio_quality_mode';
export const PLAYBACK_STATE_KEY = 'binmusic_last_playback_state';
export const PRE_RESOLVED_STREAMS_KEY = 'binmusic_preresolved_streams_v1';

export const SKIP_DEBOUNCE_MS = 180;
export const AUTO_DOWNGRADE_STALL_MS = 3500;
export const STALL_RECOVERY_DELAY_MS = 5000;
export const PERSIST_INTERVAL_MS = 3000;
export const RETRY_BACKOFF_DELAYS_MS = [1000, 2000, 4000, 8000, 8000] as const;

// ---------------------------------------------------------------------------
// Pre-Resolved Stream Map (RAM + localStorage) for 0ms Lock-Screen / CarPlay Skip
// ---------------------------------------------------------------------------

export interface PreResolvedStreamEntry {
  videoId: string;
  url: string;
  duration: number;
  corsOk: boolean;
  expiresAt: number;
}

const PRE_RESOLVED_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
const PRE_RESOLVED_MAX = 80;

export const preResolvedStreams = new Map<string, PreResolvedStreamEntry>();
let _preResolvedHydrated = false;

function hydratePreResolvedStreams(): void {
  if (_preResolvedHydrated) return;
  _preResolvedHydrated = true;
  try {
    const raw = localStorage.getItem(PRE_RESOLVED_STREAMS_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, PreResolvedStreamEntry>;
    if (!parsed || typeof parsed !== 'object') return;
    const now = Date.now();
    for (const [key, entry] of Object.entries(parsed)) {
      if (entry && entry.url && typeof entry.expiresAt === 'number' && entry.expiresAt > now) {
        preResolvedStreams.set(key, entry);
      }
    }
  } catch {
    // ignore storage errors
  }
}

function persistPreResolvedStreams(): void {
  try {
    const now = Date.now();
    const valid: Array<[string, PreResolvedStreamEntry]> = [];
    for (const [key, entry] of preResolvedStreams.entries()) {
      if (entry.expiresAt > now && entry.url) {
        valid.push([key, entry]);
      } else {
        preResolvedStreams.delete(key);
      }
    }
    const trimmed = valid.slice(-PRE_RESOLVED_MAX);
    const serialized: Record<string, PreResolvedStreamEntry> = {};
    for (const [k, v] of trimmed) {
      serialized[k] = v;
    }
    localStorage.setItem(PRE_RESOLVED_STREAMS_KEY, JSON.stringify(serialized));
  } catch {
    // ignore quota errors
  }
}

function computeStreamExpiry(url: string): number {
  const now = Date.now();
  let exp = now + PRE_RESOLVED_TTL_MS;
  try {
    const u = new URL(url);
    const expParam = u.searchParams.get('expire');
    if (expParam) {
      const sec = Number(expParam);
      if (Number.isFinite(sec) && sec > 0) {
        const safe = (sec - 120) * 1000;
        if (safe > now) exp = Math.min(exp, safe);
      }
    }
  } catch {
    // ignore
  }
  return exp;
}

export function setPreResolvedStream(
  videoId: string,
  quality: AudioQuality,
  info: { url: string; duration?: number; corsOk?: boolean }
): void {
  hydratePreResolvedStreams();
  if (!videoId || !info.url) return;
  const key = `${videoId}_${quality}`;
  const entry: PreResolvedStreamEntry = {
    videoId,
    url: info.url,
    duration: Number(info.duration) || 0,
    corsOk: Boolean(info.corsOk),
    expiresAt: computeStreamExpiry(info.url),
  };
  preResolvedStreams.delete(key);
  preResolvedStreams.set(key, entry);
  if (preResolvedStreams.size > PRE_RESOLVED_MAX) {
    const oldest = preResolvedStreams.keys().next().value;
    if (oldest) preResolvedStreams.delete(oldest);
  }
  persistPreResolvedStreams();
}

export function getPreResolvedStreamSync(
  videoId: string,
  quality: AudioQuality = getStoredAudioQuality()
): PreResolvedStreamEntry | null {
  hydratePreResolvedStreams();
  const key = `${videoId}_${quality}`;
  const hit = preResolvedStreams.get(key);
  if (hit && hit.expiresAt > Date.now() && hit.url) {
    return hit;
  }
  if (hit) {
    preResolvedStreams.delete(key);
  }
  // Fallback to api.ts direct stream cache synchronously (0ms)
  const apiCached = getCachedDirectAudioInfo(videoId, quality);
  if (apiCached?.stream_url) {
    const entry: PreResolvedStreamEntry = {
      videoId,
      url: apiCached.stream_url,
      duration: Number(apiCached.duration) || 0,
      corsOk: Boolean(apiCached.cors_ok),
      expiresAt: computeStreamExpiry(apiCached.stream_url),
    };
    preResolvedStreams.set(key, entry);
    return entry;
  }
  return null;
}

export function invalidatePreResolvedStream(videoId: string, quality?: AudioQuality): void {
  hydratePreResolvedStreams();
  if (quality) {
    preResolvedStreams.delete(`${videoId}_${quality}`);
  } else {
    preResolvedStreams.delete(`${videoId}_high`);
    preResolvedStreams.delete(`${videoId}_saver`);
  }
  persistPreResolvedStreams();
}

/**
 * Resolves the optimal playback URL for a given DirectAudioInfo / PreResolvedStreamEntry:
 * If Web Audio API graph is active and the direct googlevideo.com URL lacks CORS headers,
 * routes through the lightweight Range-only /api/stream/cors-proxy/{video_id} so iOS
 * Safari GainNode never outputs silence.
 */
export function selectPlayableStreamUrl(
  videoId: string,
  quality: AudioQuality,
  directUrl: string | null,
  corsOk: boolean,
  requireCorsForWebAudio: boolean
): { src: string; mode: 'direct' | 'proxy' } {
  if (directUrl && (!requireCorsForWebAudio || corsOk)) {
    return { src: directUrl, mode: 'direct' };
  }
  return {
    src: getAudioCorsProxyUrl(videoId, { quality }),
    mode: 'proxy',
  };
}

// ---------------------------------------------------------------------------
// Persistent Dual-Deck <audio> Elements (Created ONCE for entire app lifetime)
// ---------------------------------------------------------------------------

let _persistentDeckA: HTMLAudioElement | null = null;
let _persistentDeckB: HTMLAudioElement | null = null;
let _decksUnlocked = false;

export function getPersistentAudioDecks(): {
  deckA: HTMLAudioElement;
  deckB: HTMLAudioElement;
} | null {
  if (typeof document === 'undefined' && typeof Audio === 'undefined') return null;
  if (!_persistentDeckA || !_persistentDeckB) {
    const createPersistentDeck = (id: string) => {
      const el =
        typeof document !== 'undefined'
          ? document.createElement('audio')
          : new Audio();
      el.dataset.binmusicDeck = id;
      el.preload = 'auto';
      el.crossOrigin = 'anonymous';
      el.setAttribute('playsinline', 'true');
      el.setAttribute('webkit-playsinline', 'true');
      (el as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;
      return el;
    };
    _persistentDeckA = createPersistentDeck('A');
    _persistentDeckB = createPersistentDeck('B');
  }
  return { deckA: _persistentDeckA, deckB: _persistentDeckB };
}

// Tiny valid silent WAV (44 bytes) used once to unlock standby deck on iOS first user gesture
const SILENT_UNLOCK_WAV =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

export function unlockPersistentAudioDecks(activeDeck?: HTMLAudioElement | null): void {
  if (_decksUnlocked) return;
  const decks = getPersistentAudioDecks();
  if (!decks) return;
  _decksUnlocked = true;

  for (const deck of [decks.deckA, decks.deckB]) {
    if (deck === activeDeck || deck.getAttribute('src')) continue;
    try {
      const prevMuted = deck.muted;
      deck.muted = true;
      deck.src = SILENT_UNLOCK_WAV;
      const p = deck.play();
      if (p && typeof p.then === 'function') {
        p.then(() => {
          deck.pause();
          deck.removeAttribute('src');
          deck.load();
          deck.muted = prevMuted;
        }).catch(() => {
          deck.removeAttribute('src');
          deck.muted = prevMuted;
        });
      } else {
        deck.pause();
        deck.removeAttribute('src');
        deck.muted = prevMuted;
      }
    } catch {
      // ignore unlock errors
    }
  }
}

// ---------------------------------------------------------------------------
// Apple Music Style Web Audio AutoMix Graph + Silent Keep-Alive Oscillator
// Deck -> MediaElementAudioSource -> Highpass BiquadFilter -> Gain -> Compressor -> Analyser -> Destination
// ---------------------------------------------------------------------------

interface DeckAudioChain {
  source: MediaElementAudioSourceNode;
  highpass: BiquadFilterNode;
  gain: GainNode;
}

class WebAudioAutoMixEngine {
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private chains = new WeakMap<HTMLAudioElement, DeckAudioChain>();
  private keepAliveOsc: OscillatorNode | null = null;
  private keepAliveGain: GainNode | null = null;
  private timeDomainBuf: Float32Array<ArrayBuffer> | null = null;
  private attached = false;
  private activeDeck: HTMLAudioElement | null = null;
  private playbackIntentActive = false;
  private voiceSessionActive = false;
  private visibilityListenerBound = false;

  isAttached(): boolean {
    return this.attached && this.ctx !== null;
  }

  getContext(): AudioContext | null {
    return this.ctx;
  }

  getAnalyser(): AnalyserNode | null {
    return this.analyser;
  }

  setActiveDeck(deck: HTMLAudioElement | null): void {
    this.activeDeck = deck;
  }

  getActiveDeck(): HTMLAudioElement | null {
    return this.activeDeck;
  }

  setPlaybackActive(active: boolean): void {
    this.playbackIntentActive = active;
  }

  setVoiceSessionActive(active: boolean): void {
    this.voiceSessionActive = active;
  }

  ensureGraph(deckA: HTMLAudioElement, deckB: HTMLAudioElement): boolean {
    if (!this.activeDeck) {
      this.activeDeck = deckA;
    }
    if (this.attached && this.ctx) {
      if ((this.ctx.state as string) === 'suspended' || (this.ctx.state as string) === 'interrupted') {
        if (!this.voiceSessionActive) {
          this.ctx.resume().catch(() => {});
        }
      }
      return true;
    }
    try {
      const AudioCtxCtor =
        window.AudioContext ||
        (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtxCtor) return false;

      const ctx = new AudioCtxCtor();
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.setValueAtTime(-12, ctx.currentTime);
      compressor.knee.setValueAtTime(18, ctx.currentTime);
      compressor.ratio.setValueAtTime(3.5, ctx.currentTime);
      compressor.attack.setValueAtTime(0.005, ctx.currentTime);
      compressor.release.setValueAtTime(0.18, ctx.currentTime);

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.68;

      compressor.connect(analyser);
      analyser.connect(ctx.destination);

      const attachDeck = (deck: HTMLAudioElement, initialGain: number) => {
        const source = ctx.createMediaElementSource(deck);
        const highpass = ctx.createBiquadFilter();
        highpass.type = 'highpass';
        highpass.frequency.setValueAtTime(20, ctx.currentTime);
        highpass.Q.setValueAtTime(0.707, ctx.currentTime);

        const gain = ctx.createGain();
        gain.gain.setValueAtTime(initialGain, ctx.currentTime);

        source.connect(highpass);
        highpass.connect(gain);
        gain.connect(compressor);

        this.chains.set(deck, { source, highpass, gain });
      };

      attachDeck(deckA, 1);
      attachDeck(deckB, 0);

      // Auto-recover whenever iOS interrupts or suspends the AudioContext (calls, Siri, mic, route change)
      ctx.onstatechange = () => {
        const st = ctx.state as string;
        if (
          (st === 'interrupted' || st === 'suspended') &&
          this.playbackIntentActive &&
          !this.voiceSessionActive &&
          typeof document !== 'undefined' &&
          !document.hidden
        ) {
          ctx.resume().catch(() => {});
        }
      };

      if (!this.visibilityListenerBound && typeof document !== 'undefined') {
        this.visibilityListenerBound = true;
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden && this.ctx && this.playbackIntentActive && !this.voiceSessionActive) {
            const st = this.ctx.state as string;
            if (st === 'interrupted' || st === 'suspended') {
              this.ctx.resume().catch(() => {});
            }
          }
        });
      }

      this.ctx = ctx;
      this.analyser = analyser;
      this.timeDomainBuf = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
      this.attached = true;

      if ((ctx.state as string) === 'suspended' || (ctx.state as string) === 'interrupted') {
        ctx.resume().catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
  }

  async resumeContext(): Promise<void> {
    if (!this.ctx) return;
    const st = this.ctx.state as string;
    if (st === 'suspended' || st === 'interrupted') {
      try {
        await this.ctx.resume();
      } catch {
        // ignore resume errors without user gesture
      }
    }
  }

  /**
   * Smoothly restores a deck's GainNode to targetGain (default 1.0) using setTargetAtTime
   * and resets high-pass filter to 20Hz.
   */
  restoreDeckGainSmooth(
    deck: HTMLAudioElement | null,
    targetGain = 1.0,
    timeConstant = 0.08
  ): boolean {
    if (!deck || !this.ctx) return false;
    const chain = this.chains.get(deck);
    if (!chain) return false;
    const clamped = Math.max(0.0, Math.min(1.0, targetGain));
    try {
      const now = this.ctx.currentTime;
      chain.highpass.frequency.cancelScheduledValues(now);
      chain.highpass.frequency.setValueAtTime(20, now);
      chain.gain.gain.cancelScheduledValues(now);
      chain.gain.gain.setTargetAtTime(clamped, now, timeConstant);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Maintains an inaudible 0.0001-gain oscillator while playing so iOS never puts
   * the Web Audio session to sleep between tracks or during lock-screen skips.
   */
  startKeepAlive(): void {
    if (!this.ctx) return;
    this.resumeContext();
    if (this.keepAliveOsc) return;
    try {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(24, this.ctx.currentTime);
      gain.gain.setValueAtTime(0.0001, this.ctx.currentTime);
      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.start();
      this.keepAliveOsc = osc;
      this.keepAliveGain = gain;
    } catch {
      // ignore
    }
  }

  stopKeepAlive(): void {
    if (this.keepAliveOsc) {
      try {
        this.keepAliveOsc.stop();
        this.keepAliveOsc.disconnect();
      } catch {
        // ignore
      }
      this.keepAliveOsc = null;
    }
    if (this.keepAliveGain) {
      try {
        this.keepAliveGain.disconnect();
      } catch {
        // ignore
      }
      this.keepAliveGain = null;
    }
  }

  setDeckGain(deck: HTMLAudioElement | null, level: number): boolean {
    if (!deck || !this.ctx) return false;
    const chain = this.chains.get(deck);
    if (!chain) return false;
    const clamped = Math.max(0.0, Math.min(1.0, level));
    try {
      const now = this.ctx.currentTime;
      chain.gain.gain.cancelScheduledValues(now);
      chain.gain.gain.setValueAtTime(clamped, now);
      return true;
    } catch {
      return false;
    }
  }

  setDeckHighPass(deck: HTMLAudioElement | null, freqHz: number): void {
    if (!deck || !this.ctx) return;
    const chain = this.chains.get(deck);
    if (!chain) return;
    const safeHz = Math.max(20, Math.min(400, freqHz));
    try {
      const now = this.ctx.currentTime;
      chain.highpass.frequency.cancelScheduledValues(now);
      chain.highpass.frequency.setValueAtTime(safeHz, now);
    } catch {
      // ignore
    }
  }

  /**
   * Hardware C++ thread crossfade via linearRampToValueAtTime for iOS lock-screen
   * (document.hidden === true) where requestAnimationFrame is throttled or paused.
   */
  scheduleLockScreenCrossfade(
    outDeck: HTMLAudioElement,
    inDeck: HTMLAudioElement,
    durationSec: number,
    withBassSwap: boolean
  ): boolean {
    if (!this.ctx) return false;
    const outChain = this.chains.get(outDeck);
    const inChain = this.chains.get(inDeck);
    if (!outChain || !inChain) return false;
    try {
      this.resumeContext();
      const now = this.ctx.currentTime;
      const dur = Math.max(0.5, durationSec);
      const mid = now + dur * 0.5;
      const end = now + dur;

      // Outgoing deck: ramp gain 1 -> 0
      outChain.gain.gain.cancelScheduledValues(now);
      outChain.gain.gain.setValueAtTime(1.0, now);
      outChain.gain.gain.linearRampToValueAtTime(0.0001, end);

      // Outgoing deck bass swap: raise highpass 20Hz -> 130Hz in second half
      outChain.highpass.frequency.cancelScheduledValues(now);
      outChain.highpass.frequency.setValueAtTime(20, now);
      if (withBassSwap) {
        outChain.highpass.frequency.setValueAtTime(20, mid);
        outChain.highpass.frequency.linearRampToValueAtTime(130, end);
      }

      // Incoming deck: ramp gain 0 -> 1 with flat 20Hz highpass
      inChain.highpass.frequency.cancelScheduledValues(now);
      inChain.highpass.frequency.setValueAtTime(20, now);
      inChain.gain.gain.cancelScheduledValues(now);
      inChain.gain.gain.setValueAtTime(0.0001, now);
      inChain.gain.gain.linearRampToValueAtTime(1.0, end);

      return true;
    } catch {
      return false;
    }
  }

  /**
   * Computes current time-domain RMS amplitude (0.0 .. 1.0) from AnalyserNode
   * for Smart Tail/Head Silence Trim during the last 12s / first 8s.
   */
  getCurrentRMS(): number | null {
    if (!this.analyser || !this.timeDomainBuf || !this.ctx || this.ctx.state !== 'running') {
      return null;
    }
    try {
      this.analyser.getFloatTimeDomainData(this.timeDomainBuf);
      let sumSq = 0;
      const len = this.timeDomainBuf.length;
      for (let i = 0; i < len; i++) {
        const s = this.timeDomainBuf[i];
        sumSq += s * s;
      }
      return Math.sqrt(sumSq / len);
    } catch {
      return null;
    }
  }
}

export const webAudioEngine = new WebAudioAutoMixEngine();

// ---------------------------------------------------------------------------
// Voice Search Audio Handoff (iOS HFP/PlayAndRecord -> Stereo A2DP Recovery)
// ---------------------------------------------------------------------------

let _wasPlayingBeforeVoice = false;
let _voiceRestoreToken = 0;

export function cancelPendingVoiceRestore(): void {
  _voiceRestoreToken += 1;
  _wasPlayingBeforeVoice = false;
  webAudioEngine.setVoiceSessionActive(false);
}

/**
 * Call immediately BEFORE starting SpeechRecognition / getUserMedia.
 * Saves current playback state and pauses the active deck cleanly so iOS does not
 * force the running <audio> stream into muffled 16kHz HFP voice-call mode.
 */
export function prepareAudioForVoiceSearch(
  activeDeck: HTMLAudioElement | null,
  isCurrentlyPlaying: boolean
): boolean {
  _voiceRestoreToken += 1;
  const deck = activeDeck ?? webAudioEngine.getActiveDeck();
  const wasPlaying = Boolean(isCurrentlyPlaying || (deck && !deck.paused));
  _wasPlayingBeforeVoice = wasPlaying;
  webAudioEngine.setVoiceSessionActive(true);
  webAudioEngine.stopKeepAlive();

  if (deck && !deck.paused) {
    try {
      deck.pause();
    } catch {
      // ignore
    }
  }
  return wasPlaying;
}

/**
 * Call AFTER the microphone / SpeechRecognition session has completely stopped.
 * Waits 400ms for iOS to switch audio routing from HFP/PlayAndRecord back to Stereo A2DP,
 * resumes suspended/interrupted AudioContext, smoothly restores GainNode to 1.0,
 * and resumes playback if music was playing beforehand (or if auto-playing a new track).
 */
export async function restoreAudioAfterVoice(
  shouldAutoPlayNewTrack = false,
  activeDeck?: HTMLAudioElement | null,
  onResume?: () => void
): Promise<void> {
  const token = ++_voiceRestoreToken;
  const shouldResume = Boolean(shouldAutoPlayNewTrack || _wasPlayingBeforeVoice);
  _wasPlayingBeforeVoice = false;
  webAudioEngine.setVoiceSessionActive(false);

  // Wait 400ms for iOS / Bluetooth / CarPlay to exit PlayAndRecord (HFP 16kHz) -> Stereo A2DP
  await new Promise<void>((resolve) => {
    window.setTimeout(resolve, 400);
  });

  // Abort if user already started a new track or reopened voice search during the 400ms window
  if (token !== _voiceRestoreToken) return;

  const deck = activeDeck ?? webAudioEngine.getActiveDeck();
  await webAudioEngine.resumeContext();

  if (deck) {
    webAudioEngine.restoreDeckGainSmooth(deck, 1.0, 0.08);
    try {
      deck.muted = false;
      if (!isIOSHardwareVolumeLocked()) {
        deck.volume = 1.0;
      }
    } catch {
      // ignore hardware volume lock on iOS
    }
  }

  if (shouldResume) {
    webAudioEngine.setPlaybackActive(true);
    webAudioEngine.startKeepAlive();
    if (onResume) {
      onResume();
    } else if (deck && deck.getAttribute('src')) {
      try {
        await deck.play();
      } catch {
        // ignore autoplay rejection if gesture expired
      }
    }
  }
}

export interface NetworkConnectionLike {
  effectiveType?: string;
  downlink?: number;
  saveData?: boolean;
  addEventListener?: EventTarget['addEventListener'];
  removeEventListener?: EventTarget['removeEventListener'];
}

export function getNetworkConnection(): NetworkConnectionLike | null {
  if (typeof navigator === 'undefined') return null;
  const nav = navigator as Navigator & {
    connection?: NetworkConnectionLike;
    mozConnection?: NetworkConnectionLike;
    webkitConnection?: NetworkConnectionLike;
  };
  return nav.connection || nav.mozConnection || nav.webkitConnection || null;
}

export function detectNetworkQuality(): AudioQuality {
  const conn = getNetworkConnection();
  if (!conn) return 'high';
  if (conn.saveData) return 'saver';
  const eff = (conn.effectiveType || '').toLowerCase();
  if (eff === 'slow-2g' || eff === '2g' || eff === '3g') {
    return 'saver';
  }
  if (typeof conn.downlink === 'number' && conn.downlink > 0 && conn.downlink < 2.0) {
    return 'saver';
  }
  return 'high';
}

export function shouldUseFastStartSaverQuality(mode: AudioQualityMode): boolean {
  if (mode === 'saver') return true;
  if (mode === 'high') return false;
  return detectNetworkQuality() === 'saver';
}

export function getStoredAudioQualityMode(): AudioQualityMode {
  try {
    const saved = localStorage.getItem(AUDIO_QUALITY_MODE_KEY)?.trim().toLowerCase();
    if (saved === 'high' || saved === 'saver' || saved === 'auto') {
      return saved;
    }
    return 'auto';
  } catch {
    return 'auto';
  }
}

export function setStoredAudioQualityMode(mode: AudioQualityMode): void {
  try {
    localStorage.setItem(AUDIO_QUALITY_MODE_KEY, mode);
  } catch {
    // ignore storage quota errors
  }
}

export interface PersistedPlaybackState {
  lastQueue: Track[];
  lastIndex: number;
  lastPosition: number;
  wasPlayingBeforeSuspend: boolean;
  updatedAt: number;
}

export function getStoredAudioQuality(): AudioQuality {
  const mode = getStoredAudioQualityMode();
  if (mode === 'high') return 'high';
  if (mode === 'saver') return 'saver';
  return detectNetworkQuality();
}

export function setStoredAudioQuality(quality: AudioQuality): void {
  try {
    localStorage.setItem(AUDIO_QUALITY_KEY, quality);
  } catch {
    // ignore storage quota errors
  }
}

export function savePersistedPlaybackState(state: PersistedPlaybackState): void {
  try {
    if (!state.lastQueue.length || state.lastIndex < 0 || state.lastIndex >= state.lastQueue.length) {
      return;
    }
    // Keep up to 80 tracks around active index so localStorage never overflows
    const MAX_SAVED_TRACKS = 80;
    let savedQueue = state.lastQueue;
    let savedIndex = state.lastIndex;
    if (savedQueue.length > MAX_SAVED_TRACKS) {
      const start = Math.max(0, Math.min(savedIndex - 20, savedQueue.length - MAX_SAVED_TRACKS));
      savedQueue = savedQueue.slice(start, start + MAX_SAVED_TRACKS);
      savedIndex = savedIndex - start;
    }
    const payload: PersistedPlaybackState = {
      lastQueue: savedQueue,
      lastIndex: savedIndex,
      lastPosition: Number.isFinite(state.lastPosition) && state.lastPosition >= 0 ? state.lastPosition : 0,
      wasPlayingBeforeSuspend: Boolean(state.wasPlayingBeforeSuspend),
      updatedAt: Date.now(),
    };
    localStorage.setItem(PLAYBACK_STATE_KEY, JSON.stringify(payload));
  } catch {
    // ignore storage quota errors
  }
}

export function loadPersistedPlaybackState(): PersistedPlaybackState | null {
  try {
    const raw = localStorage.getItem(PLAYBACK_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedPlaybackState>;
    if (
      !Array.isArray(parsed.lastQueue) ||
      parsed.lastQueue.length === 0 ||
      typeof parsed.lastIndex !== 'number' ||
      parsed.lastIndex < 0 ||
      parsed.lastIndex >= parsed.lastQueue.length
    ) {
      return null;
    }
    return {
      lastQueue: parsed.lastQueue,
      lastIndex: parsed.lastIndex,
      lastPosition:
        typeof parsed.lastPosition === 'number' && Number.isFinite(parsed.lastPosition) && parsed.lastPosition >= 0
          ? parsed.lastPosition
          : 0,
      wasPlayingBeforeSuspend: Boolean(parsed.wasPlayingBeforeSuspend),
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function clearPersistedPlaybackState(): void {
  try {
    localStorage.removeItem(PLAYBACK_STATE_KEY);
  } catch {
    // ignore
  }
}

export function resetAudioElement(
  audio: HTMLAudioElement | null,
  preloadMode: '' | 'none' | 'metadata' | 'auto' = 'metadata'
): void {
  if (!audio) return;
  try {
    audio.pause();
    audio.src = '';
    audio.removeAttribute('src');
    audio.preload = preloadMode;
    audio.load();
  } catch {
    // ignore
  }
}

/**
 * Aggressively releases an idle/secondary HTMLAudioElement so iOS Safari frees its
 * hardware audio decoder immediately before loading the next track.
 */
export function releaseInactiveAudioDeck(deck: HTMLAudioElement | null): void {
  resetAudioElement(deck, 'metadata');
}

export interface PlaybackErrorState {
  consecutiveErrors: number;
  lastErrorMessage: string | null;
}

export function formatAudioErrorMessage(trackTitle: string, mediaError: MediaError | null): string {
  const code = mediaError?.code;
  const label =
    code === 1
      ? 'MEDIA_ERR_ABORTED'
      : code === 2
        ? 'MEDIA_ERR_NETWORK'
        : code === 3
          ? 'MEDIA_ERR_DECODE'
          : code === 4
            ? 'MEDIA_ERR_SRC_NOT_SUPPORTED'
            : 'UNKNOWN';

  if (code !== undefined) {
    return `Không thể phát "${trackTitle}" (Mã lỗi audio: ${code} - ${label}).`;
  }
  return `Không thể phát "${trackTitle}". Vui lòng thử bài khác hoặc kiểm tra kết nối.`;
}

export class AudioErrorGuard {
  consecutiveErrors = 0;

  reset(): void {
    this.consecutiveErrors = 0;
  }

  /**
   * Exponential backoff retry guard: up to 5 attempts (1s, 2s, 4s, 8s, 8s).
   */
  registerRetry(): { shouldRetry: boolean; delayMs: number; attempt: number } {
    const attempt = this.consecutiveErrors + 1;
    if (attempt > RETRY_BACKOFF_DELAYS_MS.length) {
      return { shouldRetry: false, delayMs: 0, attempt };
    }
    this.consecutiveErrors = attempt;
    return {
      shouldRetry: true,
      delayMs: RETRY_BACKOFF_DELAYS_MS[attempt - 1],
      attempt,
    };
  }
}

export function prefetchUpcomingQueueTracks(
  queue: Track[],
  activeIndex: number,
  quality: AudioQuality = getStoredAudioQuality(),
  signal?: AbortSignal
): void {
  const upcomingIds: string[] = [];
  for (let offset = 1; offset <= 4; offset++) {
    const idx = activeIndex + offset;
    const item = queue[idx];
    if (
      item?.videoID &&
      !item.videoID.startsWith('dz_track_') &&
      !item.videoID.startsWith('sp_') &&
      !item.needsResolve &&
      !upcomingIds.includes(item.videoID)
    ) {
      upcomingIds.push(item.videoID);
    }
  }
  if (upcomingIds.length > 0) {
    prefetchBatchDirectStreams(upcomingIds, quality, signal)
      .then((streams: Record<string, DirectAudioInfo>) => {
        for (const [vid, info] of Object.entries(streams)) {
          const url = info.stream_url || info.url;
          if (url) {
            setPreResolvedStream(vid, quality, {
              url,
              duration: info.duration,
              corsOk: Boolean(info.cors_ok),
            });
          }
        }
      })
      .catch(() => {});
  }
}

export type TransitionMode = 'automix' | 'crossfade' | 'off';

const TRANSITION_MODE_KEY = 'binmusic_transition_mode';
const CROSSFADE_STORAGE_KEY = 'binmusic_crossfade_seconds';

export const MIN_CROSSFADE_SECONDS = 1;
export const MAX_CROSSFADE_SECONDS = 12;

export function clampCrossfadeSeconds(seconds: number): number {
  const rounded = Math.round(Number(seconds) || 6);
  return Math.max(MIN_CROSSFADE_SECONDS, Math.min(MAX_CROSSFADE_SECONDS, rounded));
}

export function getStoredTransitionMode(): TransitionMode {
  try {
    const raw = localStorage.getItem(TRANSITION_MODE_KEY)?.trim().toLowerCase();
    if (raw === 'automix' || raw === 'crossfade' || raw === 'off') {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return 'automix';
}

export function setStoredTransitionMode(mode: TransitionMode): void {
  try {
    localStorage.setItem(TRANSITION_MODE_KEY, mode);
  } catch {
    // ignore storage errors
  }
}

export function getNextTransitionMode(current: TransitionMode): TransitionMode {
  if (current === 'automix') return 'crossfade';
  if (current === 'crossfade') return 'off';
  return 'automix';
}

export function getStoredCrossfadeSeconds(): number {
  try {
    const raw = localStorage.getItem(CROSSFADE_STORAGE_KEY);
    if (raw === null) return 6;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= MIN_CROSSFADE_SECONDS && parsed <= MAX_CROSSFADE_SECONDS) {
      return Math.round(parsed);
    }
  } catch {
    // ignore storage errors
  }
  return 6;
}

export function setStoredCrossfadeSeconds(seconds: number): void {
  try {
    localStorage.setItem(CROSSFADE_STORAGE_KEY, String(clampCrossfadeSeconds(seconds)));
  } catch {
    // ignore storage errors
  }
}

const SPONSORBLOCK_ENABLED_KEY = 'binmusic_sponsorblock_enabled';

export function getStoredSponsorBlockEnabled(): boolean {
  try {
    const raw = localStorage.getItem(SPONSORBLOCK_ENABLED_KEY);
    if (raw === null) return true; // enabled by default
    return raw !== '0' && raw !== 'false';
  } catch {
    return true;
  }
}

export function setStoredSponsorBlockEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(SPONSORBLOCK_ENABLED_KEY, enabled ? '1' : '0');
  } catch {
    // ignore storage errors
  }
}

const SONGS_SINCE_LAST_AD_KEY = 'binmusic_songs_since_last_ad';
const SKIPS_SINCE_LAST_AD_KEY = 'binmusic_skips_since_last_ad';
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

export function getStoredSongsSinceLastAd(): number {
  try {
    const raw = localStorage.getItem(SONGS_SINCE_LAST_AD_KEY);
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
  } catch {
    return 0;
  }
}

export function setStoredSongsSinceLastAd(count: number): void {
  try {
    const safe = Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0;
    localStorage.setItem(SONGS_SINCE_LAST_AD_KEY, String(safe));
  } catch {
    // ignore storage quota errors
  }
}

export function getStoredSkipsSinceLastAd(): number {
  try {
    const raw = localStorage.getItem(SKIPS_SINCE_LAST_AD_KEY);
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
  } catch {
    return 0;
  }
}

export function setStoredSkipsSinceLastAd(count: number): void {
  try {
    const safe = Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0;
    localStorage.setItem(SKIPS_SINCE_LAST_AD_KEY, String(safe));
  } catch {
    // ignore storage quota errors
  }
}

/**
 * Detects iOS / iPadOS devices where HTMLAudioElement.volume is hardware-locked to 1.0.
 */
export function isIOSHardwareVolumeLocked(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  if (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) return true;
  return false;
}

/**
 * Performs a short (~150ms) linear volume ramp to eliminate audio pop/click
 * at ad <-> music transitions on desktop/Android (no-op on iOS where volume is hardware-locked).
 */
export function rampAudioVolume(
  audio: HTMLAudioElement | null,
  fromVolume: number,
  toVolume: number,
  durationMs = 150
): void {
  if (!audio || isIOSHardwareVolumeLocked()) return;
  const startVol = Math.max(0, Math.min(1, fromVolume));
  const endVol = Math.max(0, Math.min(1, toVolume));
  try {
    audio.volume = startVol;
  } catch {
    return;
  }
  if (durationMs <= 0 || Math.abs(endVol - startVol) < 0.01) {
    try {
      audio.volume = endVol;
    } catch {
      // ignore
    }
    return;
  }
  const startedAt = performance.now();
  const step = (now: number) => {
    const progress = Math.min(1, (now - startedAt) / durationMs);
    const val = startVol + (endVol - startVol) * progress;
    try {
      audio.volume = Math.max(0, Math.min(1, val));
    } catch {
      return;
    }
    if (progress < 1) {
      window.requestAnimationFrame(step);
    }
  };
  window.requestAnimationFrame(step);
}

// ---------------------------------------------------------------------------
// SponsorBlock Effective Musical Bounds (synced with AutoMix & Crossfade)
// ---------------------------------------------------------------------------

export interface SponsorBlockSegmentItem {
  start: number;
  end: number;
  category: string;
}

export interface SponsorMidSegment {
  id: string;
  start: number;
  end: number;
  category: string;
}

export interface TrackSponsorTimeline {
  effectiveStart: number;
  effectiveEnd: number;
  hasOutroCut: boolean;
  midSegments: SponsorMidSegment[];
}

/**
 * Computes effectiveStart, effectiveEnd, and mid-track non-music segments from SponsorBlock data.
 * - Intro segment starting <= 2.0s defines effectiveStart = segment.end
 * - Outro segment ending >= duration - 3.0s (or categorized 'outro' when duration unknown) defines effectiveEnd = segment.start
 * - Remaining segments strictly between effectiveStart and effectiveEnd become midSegments (for 120ms micro-fade skip)
 */
export function computeSponsorTimeline(
  segments: SponsorBlockSegmentItem[] | null | undefined,
  duration: number
): TrackSponsorTimeline {
  const safeDur = Number.isFinite(duration) && duration > 0 ? duration : 0;
  if (!Array.isArray(segments) || segments.length === 0) {
    return {
      effectiveStart: 0,
      effectiveEnd: safeDur,
      hasOutroCut: false,
      midSegments: [],
    };
  }

  const valid = segments
    .filter(
      (s) =>
        s &&
        Number.isFinite(s.start) &&
        Number.isFinite(s.end) &&
        s.end > s.start + 0.5 &&
        s.start >= 0
    )
    .sort((a, b) => a.start - b.start);

  let effectiveStart = 0;
  const introUsed = new Set<number>();

  for (let i = 0; i < valid.length; i++) {
    const seg = valid[i];
    if (seg.start <= 2.0) {
      if (safeDur <= 0 || seg.end < safeDur - 10) {
        effectiveStart = Math.max(effectiveStart, seg.end);
        introUsed.add(i);
      }
    }
  }

  let effectiveEnd = safeDur;
  let hasOutroCut = false;
  const outroUsed = new Set<number>();

  for (let i = valid.length - 1; i >= 0; i--) {
    if (introUsed.has(i)) continue;
    const seg = valid[i];
    const isNearEnd =
      safeDur > 0 ? seg.end >= safeDur - 3.0 : seg.category === 'outro';
    if (isNearEnd && seg.start > Math.max(15, effectiveStart + 8)) {
      effectiveEnd = effectiveEnd > 0 ? Math.min(effectiveEnd, seg.start) : seg.start;
      hasOutroCut = true;
      outroUsed.add(i);
    }
  }

  const midSegments: SponsorMidSegment[] = [];
  for (let i = 0; i < valid.length; i++) {
    if (introUsed.has(i) || outroUsed.has(i)) continue;
    const seg = valid[i];
    if (seg.end <= effectiveStart + 0.5) continue;
    if (effectiveEnd > 0 && seg.start >= effectiveEnd - 0.5) continue;
    const clampedEnd = effectiveEnd > 0 ? Math.min(seg.end, effectiveEnd - 0.2) : seg.end;
    if (clampedEnd <= seg.start + 0.5) continue;
    midSegments.push({
      id: `${Math.round(seg.start * 10)}-${Math.round(clampedEnd * 10)}-${seg.category}`,
      start: seg.start,
      end: clampedEnd,
      category: seg.category,
    });
  }

  return {
    effectiveStart,
    effectiveEnd,
    hasOutroCut,
    midSegments,
  };
}
