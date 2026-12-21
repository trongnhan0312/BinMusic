import {
  getAudioCorsProxyUrl,
  getCachedDirectAudioInfo,
  prewarmNextTracks,
} from '../services/api';
import { AudioQuality, AudioQualityMode, Track } from '../types/music';
import {
  ActiveStemHandle,
  DecodedStemBundle,
  DjDeck,
  DjTransition,
  clampTrimGain,
  createReverbImpulseResponse,
  prepareDjDeck,
  resetDjDeck,
  scheduleDjMix,
  scheduleNeuralStemMix,
} from '../audio/DJAutoMixEngine';

export const AUDIO_QUALITY_KEY = 'binmusic_audio_quality';
export const AUDIO_QUALITY_MODE_KEY = 'binmusic_audio_quality_mode';
export const PLAYBACK_STATE_KEY = 'binmusic_last_playback_state';
export const PRE_RESOLVED_STREAMS_KEY = 'binmusic_preresolved_streams_v1';

export const SKIP_DEBOUNCE_MS = 150;
export const AUTO_DOWNGRADE_STALL_MS = 3500;
export const STALL_RECOVERY_DELAY_MS = 5000;
export const PERSIST_INTERVAL_MS = 10000;
export const AUDIO_RETRY_DELAY_MS = 400;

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

function mountDeckInBody(el: HTMLAudioElement): void {
  if (typeof document === 'undefined') return;
  el.style.display = 'none';
  if (document.body) {
    if (!el.parentNode) {
      document.body.appendChild(el);
    }
  } else {
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        if (document.body && !el.parentNode) {
          document.body.appendChild(el);
        }
      },
      { once: true }
    );
  }
}

function createFreshAudioDeck(id: 'A' | 'B'): HTMLAudioElement {
  const el =
    typeof document !== 'undefined'
      ? document.createElement('audio')
      : new Audio();
  el.dataset.binmusicDeck = id;
  el.preload = 'auto';
  el.setAttribute('playsinline', 'true');
  el.setAttribute('webkit-playsinline', 'true');
  (el as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;
  mountDeckInBody(el);
  return el;
}

export function getPersistentAudioDecks(): {
  deckA: HTMLAudioElement;
  deckB: HTMLAudioElement;
} | null {
  if (typeof document === 'undefined' && typeof Audio === 'undefined') return null;
  if (!_persistentDeckA || !_persistentDeckB) {
    _persistentDeckA = createFreshAudioDeck('A');
    _persistentDeckB = createFreshAudioDeck('B');
  }
  return { deckA: _persistentDeckA, deckB: _persistentDeckB };
}

/**
 * Replaces the module-level persistent dual-deck <audio> elements with brand-new instances.
 * Required on iOS WebKit after a phone-call interruption because createMediaElementSource()
 * permanently locks an <audio> element 1-to-1 to its original AudioContext.
 */
export function replacePersistentAudioDecks(): {
  oldDeckA: HTMLAudioElement | null;
  oldDeckB: HTMLAudioElement | null;
  deckA: HTMLAudioElement;
  deckB: HTMLAudioElement;
} {
  const oldDeckA = _persistentDeckA;
  const oldDeckB = _persistentDeckB;
  _persistentDeckA = createFreshAudioDeck('A');
  _persistentDeckB = createFreshAudioDeck('B');
  _decksUnlocked = false;
  return {
    oldDeckA,
    oldDeckB,
    deckA: _persistentDeckA,
    deckB: _persistentDeckB,
  };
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

interface DeckAudioChain extends DjDeck {
  source: MediaElementAudioSourceNode;
  highpass: BiquadFilterNode;
  gain: GainNode;
}

export interface RebuildAudioEngineResult {
  newDeckA: HTMLAudioElement;
  newDeckB: HTMLAudioElement;
  savedSrc: string;
  savedTime: number;
  savedPlaybackRate: number;
  savedCrossOrigin: string | null;
  shouldPlay: boolean;
  attachedWebAudio: boolean;
}

export interface RebuildAudioEngineOptions {
  attachWebAudio?: boolean;
  reason?: string;
  forcePlay?: boolean;
  savedTimeOverride?: number;
}

const POST_CALL_HFP_A2DP_WAIT_MS = 1200;
const OUTPUT_VOLUME_KEY = 'binmusic_output_volume';

function loadOutputVolume(): number {
  try {
    const value = localStorage.getItem(OUTPUT_VOLUME_KEY);
    if (value !== null && value.trim() !== '') {
      const volume = Number(value);
      if (Number.isFinite(volume) && volume >= 0 && volume <= 1) return volume;
    }
  } catch {
    // Storage can be unavailable in private browsing.
  }
  return 1;
}

class WebAudioAutoMixEngine {
  private ctx: AudioContext | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private analyser: AnalyserNode | null = null;
  private outputGain: GainNode | null = null;
  private outputVolume = loadOutputVolume();
  private spatial8DEnabled = getStoredSpatial8DEnabled();
  private spatialPanner: StereoPannerNode | null = null;
  private spatialDepthFilter: BiquadFilterNode | null = null;
  private spatialReverbSend: GainNode | null = null;
  private spatialLfoOsc: OscillatorNode | null = null;
  private spatialPanDepth: GainNode | null = null;
  private spatialFilterDepth: GainNode | null = null;
  private activeRiserStop: (() => void) | null = null;
  private activeStemHandle: ActiveStemHandle | null = null;
  private nativeDeckGains = new WeakMap<HTMLAudioElement, number>();
  private chains = new WeakMap<HTMLAudioElement, DeckAudioChain>();
  private keepAliveOsc: OscillatorNode | null = null;
  private keepAliveGain: GainNode | null = null;
  private timeDomainBuf: Float32Array<ArrayBuffer> | null = null;
  private attached = false;
  private autoMixEnabled = false;
  private deckA: HTMLAudioElement | null = null;
  private deckB: HTMLAudioElement | null = null;
  private activeDeck: HTMLAudioElement | null = null;
  private playbackIntentActive = false;
  private userInitiatedPause = false;
  private voiceSessionActive = false;
  private crossfadingActive = false;
  private wasInterrupted = false;
  private interruptedWhilePlaying = false;
  private savedTimeBeforeInterruption = 0;
  private interruptionRecoveryToken = 0;
  private interruptionRecoveryTimer: number | null = null;
  private isRebuildingEngine = false;
  private isRebindingCoreAudio = false;
  private switchingTrack = false;
  private boundDeckHandlers: Array<{
    deck: HTMLAudioElement;
    onPlay: () => void;
    onPlaying: () => void;
    onPause: () => void;
  }> = [];
  private lifecycleListenersBound = false;
  private onPlaybackSyncCallback: ((playing: boolean) => void) | null = null;
  private onBeforeRebuildCallback: (() => void) | null = null;
  private onEngineRebuiltCallback: ((result: RebuildAudioEngineResult) => void) | null = null;
  private playbackStateProvider:
    | (() => { isPlaying: boolean; autoMixEnabled: boolean })
    | null = null;

  isAttached(): boolean {
    return this.attached && this.ctx !== null;
  }

  getContext(): AudioContext | null {
    return this.ctx;
  }

  getAnalyser(): AnalyserNode | null {
    return this.analyser;
  }

  getOutputVolume(): number {
    return this.outputVolume;
  }

  setOutputVolume(volume: number): void {
    if (!Number.isFinite(volume) || isIOSHardwareVolumeLocked()) return;
    this.outputVolume = Math.max(0, Math.min(1, volume));
    try {
      localStorage.setItem(OUTPUT_VOLUME_KEY, String(this.outputVolume));
    } catch {
      // The current session still uses the chosen volume.
    }
    if (this.outputGain) this.outputGain.gain.value = this.outputVolume;
    for (const deck of [this.deckA, this.deckB]) {
      if (deck && !this.chains.has(deck)) this.setNativeDeckGain(deck, this.nativeDeckGains.get(deck) ?? 1);
    }
  }

  setNativeDeckGain(deck: HTMLAudioElement | null, level: number): void {
    if (!deck || isIOSHardwareVolumeLocked()) return;
    const gain = Math.max(0, Math.min(1, level));
    this.nativeDeckGains.set(deck, gain);
    deck.volume = gain * this.outputVolume;
  }

  setAutoMixEnabled(enabled: boolean): void {
    this.autoMixEnabled = Boolean(enabled);
  }

  isAutoMixEnabled(): boolean {
    return this.autoMixEnabled;
  }

  setActiveDeck(deck: HTMLAudioElement | null): void {
    this.activeDeck = deck;
    if (deck && !deck.paused) {
      scheduleMediaSessionPlaybackSync(deck);
    }
  }

  getActiveDeck(): HTMLAudioElement | null {
    return this.activeDeck;
  }

  setPlaybackActive(active: boolean): void {
    this.playbackIntentActive = active;
    if (active) {
      this.userInitiatedPause = false;
    }
  }

  markUserPaused(paused: boolean): void {
    this.userInitiatedPause = paused;
    if (paused) {
      this.interruptedWhilePlaying = false;
      this.wasInterrupted = false;
    }
  }

  setCrossfading(active: boolean): void {
    this.crossfadingActive = active;
  }

  isCrossfading(): boolean {
    return this.crossfadingActive;
  }

  setSwitchingTrack(active: boolean): void {
    this.switchingTrack = Boolean(active);
  }

  isSwitchingTrack(): boolean {
    return this.switchingTrack;
  }

  isRebindingOutput(): boolean {
    return this.isRebindingCoreAudio || this.isRebuildingEngine;
  }

  isRecoveringFromInterruption(): boolean {
    return (
      this.wasInterrupted ||
      this.interruptedWhilePlaying ||
      this.interruptionRecoveryTimer !== null ||
      this.isRebuildingEngine
    );
  }

  setPlaybackSyncCallback(cb: ((playing: boolean) => void) | null): void {
    this.onPlaybackSyncCallback = cb;
  }

  setOnBeforeRebuildCallback(cb: (() => void) | null): void {
    this.onBeforeRebuildCallback = cb;
  }

  setOnEngineRebuiltCallback(cb: ((result: RebuildAudioEngineResult) => void) | null): void {
    this.onEngineRebuiltCallback = cb;
  }

  setPlaybackStateProvider(
    provider: (() => { isPlaying: boolean; autoMixEnabled: boolean }) | null
  ): void {
    this.playbackStateProvider = provider;
  }

  setVoiceSessionActive(active: boolean): void {
    this.voiceSessionActive = active;
    if (active) {
      this.stopSilentWatchdog();
    }
  }

  isVoiceSessionActive(): boolean {
    return this.voiceSessionActive;
  }

  /**
   * Hard-sets active deck GainNode = 1.0, inactive deck GainNode = 0, highpass = 20Hz,
   * and unmutes activeDeck with volume = 1.0 whenever not in an active AutoMix crossfade.
   */
  enforceStandardDeckGains(activeDeckOverride?: HTMLAudioElement | null): void {
    if (this.crossfadingActive || !this.ctx) return;
    const active = activeDeckOverride ?? this.activeDeck ?? this.deckA;
    if (!active) return;
    const inactive =
      active === this.deckA ? this.deckB : active === this.deckB ? this.deckA : null;

    const now = this.ctx.currentTime;
    const activeChain = this.chains.get(active);
    if (activeChain) {
      try {
        activeChain.highpass.frequency.cancelScheduledValues(now);
        activeChain.highpass.frequency.setValueAtTime(20, now);
        activeChain.gain.gain.cancelScheduledValues(now);
        activeChain.gain.gain.setValueAtTime(1.0, now);
      } catch {
        // ignore
      }
    }
    if (inactive) {
      const inactiveChain = this.chains.get(inactive);
      if (inactiveChain) {
        try {
          inactiveChain.highpass.frequency.cancelScheduledValues(now);
          inactiveChain.highpass.frequency.setValueAtTime(20, now);
          inactiveChain.gain.gain.cancelScheduledValues(now);
          inactiveChain.gain.gain.setValueAtTime(0, now);
        } catch {
          // ignore
        }
      }
    }

    try {
      active.muted = false;
      active.volume = 1.0;
    } catch {
      // ignore hardware volume lock on iOS
    }
  }

  private detachBoundDeckListeners(): void {
    for (const entry of this.boundDeckHandlers) {
      try {
        entry.deck.removeEventListener('play', entry.onPlay);
        entry.deck.removeEventListener('playing', entry.onPlaying);
        entry.deck.removeEventListener('pause', entry.onPause);
      } catch {
        // ignore
      }
    }
    this.boundDeckHandlers = [];
  }

  bindDeckListeners(deckA: HTMLAudioElement, deckB: HTMLAudioElement): void {
    const alreadyBound =
      this.boundDeckHandlers.length === 2 &&
      this.boundDeckHandlers[0].deck === deckA &&
      this.boundDeckHandlers[1].deck === deckB;
    if (alreadyBound) return;

    this.detachBoundDeckListeners();
    this.deckA = deckA;
    this.deckB = deckB;

    const onDeckAutoPlay = async (deck: HTMLAudioElement) => {
      if (deck !== this.activeDeck) return;
      if (this.voiceSessionActive || getVoiceCooldownRemainingMs() > 0) return;

      this.playbackIntentActive = true;
      this.onPlaybackSyncCallback?.(true);
      syncMediaSessionPlaybackState(deck);
      scheduleMediaSessionPlaybackSync(deck);

      if (this.isRebindingCoreAudio || this.isRebuildingEngine) return;

      if (this.interruptedWhilePlaying || this.wasInterrupted) {
        void this.recoverFromInterruption();
        return;
      }

      if (this.attached && this.ctx) {
        const st = this.ctx.state as string;
        if (st === 'interrupted') {
          this.wasInterrupted = true;
          this.interruptedWhilePlaying = true;
          this.savedTimeBeforeInterruption =
            Number.isFinite(deck.currentTime) && deck.currentTime > 0 ? deck.currentTime : 0;
          void this.recoverFromInterruption();
          return;
        }

        setBrowserAudioSessionType('playback');
        if (st !== 'running') {
          try {
            await this.ctx.resume();
          } catch {
            // ignore
          }
        }

        if (!this.crossfadingActive) {
          this.enforceStandardDeckGains(deck);
        }
        this.startKeepAlive();
      }
    };

    for (const deck of [deckA, deckB]) {
      if (!this.chains.has(deck)) {
        this.setNativeDeckGain(deck, this.nativeDeckGains.get(deck) ?? (deck === this.activeDeck ? 1 : 0));
      }
      const onPlay = () => {
        void onDeckAutoPlay(deck);
      };
      const onPlaying = () => {
        void onDeckAutoPlay(deck);
      };
      const onPause = () => {
        // Strictly ignore pause events from inactiveDeck or during crossfade / track switch / rebuild
        if (
          deck !== this.activeDeck ||
          this.crossfadingActive ||
          this.switchingTrack ||
          this.isRebindingCoreAudio ||
          this.isRebuildingEngine
        ) {
          if (this.activeDeck && !this.activeDeck.paused) {
            scheduleMediaSessionPlaybackSync(this.activeDeck);
          }
          return;
        }
        // Detect involuntary OS / CarPlay phone-call interruption pause
        if (
          !this.userInitiatedPause &&
          !this.voiceSessionActive &&
          this.playbackIntentActive &&
          !deck.ended
        ) {
          this.interruptedWhilePlaying = true;
          this.wasInterrupted = true;
          this.savedTimeBeforeInterruption =
            Number.isFinite(deck.currentTime) && deck.currentTime > 0 ? deck.currentTime : 0;
        }
        this.onPlaybackSyncCallback?.(false);
        syncMediaSessionPlaybackState(deck);
      };
      deck.addEventListener('play', onPlay);
      deck.addEventListener('playing', onPlaying);
      deck.addEventListener('pause', onPause);
      this.boundDeckHandlers.push({ deck, onPlay, onPlaying, onPause });
    }
  }

  /**
   * Resumes AudioContext with up to `maxRetries` retries spaced `retryDelayMs` apart
   * when iOS CarPlay / Bluetooth is transitioning back from an OS interruption.
   */
  private async resumeContextWithRetry(
    token: number,
    maxRetries = 3,
    retryDelayMs = 400
  ): Promise<boolean> {
    if (!this.ctx) return false;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (token !== this.interruptionRecoveryToken || this.voiceSessionActive || !this.ctx) {
        return false;
      }
      if ((this.ctx.state as string) === 'running') {
        return true;
      }
      try {
        await this.ctx.resume();
      } catch {
        // retry on next step
      }
      if ((this.ctx.state as string) === 'running') {
        return true;
      }
      if (attempt < maxRetries) {
        await new Promise<void>((resolve) => {
          window.setTimeout(resolve, retryDelayMs);
        });
      }
    }
    return Boolean(this.ctx && (this.ctx.state as string) === 'running');
  }

  // AnalyserNode silent watchdog is intentionally disabled so quiet intros never trigger false resets.
  startSilentWatchdog(): void {
    // no-op
  }

  stopSilentWatchdog(): void {
    // no-op
  }

  /**
   * Completely destroys old <audio> decks (removing them from DOM) + old AudioContext
   * and creates brand-new DOM-mounted HTMLAudioElements + a fresh 48kHz AudioContext,
   * restoring src, currentTime, playbackRate, and automatically resuming playback.
   */
  async rebuildAudioEngine(
    options?: RebuildAudioEngineOptions
  ): Promise<RebuildAudioEngineResult | null> {
    if (this.isRebuildingEngine) return null;
    if (typeof document === 'undefined' && typeof Audio === 'undefined') return null;

    this.isRebuildingEngine = true;
    this.isRebindingCoreAudio = true;
    this.wasInterrupted = false;
    this.interruptedWhilePlaying = false;
    const token = ++this.interruptionRecoveryToken;
    if (this.interruptionRecoveryTimer !== null) {
      window.clearTimeout(this.interruptionRecoveryTimer);
      this.interruptionRecoveryTimer = null;
    }

    try {
      // 1. Capture exact live playback state from old activeDeck
      const oldActive = this.activeDeck ?? this.deckA ?? _persistentDeckA;
      const savedSrc = oldActive?.getAttribute('src') || oldActive?.currentSrc || '';
      const rawTime =
        oldActive && Number.isFinite(oldActive.currentTime) && oldActive.currentTime > 0
          ? oldActive.currentTime
          : 0;
      const savedTime =
        options?.savedTimeOverride !== undefined && options.savedTimeOverride > 0
          ? options.savedTimeOverride
          : rawTime > 0
            ? rawTime
            : this.savedTimeBeforeInterruption;
      const savedPlaybackRate =
        oldActive && Number.isFinite(oldActive.playbackRate) && oldActive.playbackRate > 0
          ? oldActive.playbackRate
          : 1.0;
      const savedCrossOrigin = oldActive?.getAttribute('crossorigin') ?? null;

      const providerState = this.playbackStateProvider?.();
      const shouldPlay = Boolean(
        options?.forcePlay ||
          (oldActive && !oldActive.paused) ||
          providerState?.isPlaying ||
          this.playbackIntentActive
      );
      const shouldAttachWebAudio =
        options?.attachWebAudio !== undefined
          ? Boolean(options.attachWebAudio)
          : Boolean(providerState?.autoMixEnabled ?? this.autoMixEnabled);

      // 2. Detach listeners, stop keep-alive, destroy & remove old decks from DOM, close old AudioContext
      this.onBeforeRebuildCallback?.();
      this.stopKeepAlive();
      this.detachBoundDeckListeners();

      const oldDeckCandidates = new Set<HTMLAudioElement>();
      if (this.deckA) oldDeckCandidates.add(this.deckA);
      if (this.deckB) oldDeckCandidates.add(this.deckB);
      if (_persistentDeckA) oldDeckCandidates.add(_persistentDeckA);
      if (_persistentDeckB) oldDeckCandidates.add(_persistentDeckB);

      for (const oldDeck of oldDeckCandidates) {
        try {
          oldDeck.pause();
          oldDeck.src = '';
          oldDeck.removeAttribute('src');
          oldDeck.remove();
        } catch {
          // ignore
        }
      }

      if (this.spatialLfoOsc) {
        try {
          this.spatialLfoOsc.stop();
          this.spatialLfoOsc.disconnect();
        } catch {
          // ignore
        }
      }
      this.spatialLfoOsc = null;
      this.spatialPanner = null;
      this.spatialDepthFilter = null;
      this.spatialReverbSend = null;
      this.spatialPanDepth = null;
      this.spatialFilterDepth = null;
      this.compressor = null;
      const oldCtx = this.ctx;
      this.ctx = null;
      this.analyser = null;
      this.outputGain = null;
      this.timeDomainBuf = null;
      this.attached = false;
      this.chains = new WeakMap<HTMLAudioElement, DeckAudioChain>();
      if (oldCtx) {
        oldCtx.onstatechange = null;
        try {
          if (oldCtx.state !== 'closed') {
            await oldCtx.close();
          }
        } catch {
          // ignore close errors on iOS Safari
        }
      }

      // 3. Create brand-new DOM-mounted <audio playsInline preload="auto"> elements & fresh 48kHz AudioContext
      const { deckA: newDeckA, deckB: newDeckB } = replacePersistentAudioDecks();
      this.deckA = newDeckA;
      this.deckB = newDeckB;
      this.activeDeck = newDeckA;
      this.crossfadingActive = false;
      this.autoMixEnabled = shouldAttachWebAudio;

      setBrowserAudioSessionType('playback');

      let attachedWebAudio = false;
      if (shouldAttachWebAudio) {
        attachedWebAudio = this.ensureGraph(newDeckA, newDeckB, true);
        if (attachedWebAudio) {
          await this.resumeContextWithRetry(token, 3, 400);
          this.enforceStandardDeckGains(newDeckA);
        }
      } else {
        this.bindDeckListeners(newDeckA, newDeckB);
        try {
          newDeckA.muted = false;
          this.setNativeDeckGain(newDeckA, 1);
        } catch {
          // ignore hardware volume lock on iOS
        }
      }

      const result: RebuildAudioEngineResult = {
        newDeckA,
        newDeckB,
        savedSrc,
        savedTime,
        savedPlaybackRate,
        savedCrossOrigin,
        shouldPlay,
        attachedWebAudio,
      };

      // Sync new decks into PlayerContext BEFORE calling .play() so refs & listeners switch cleanly
      this.onEngineRebuiltCallback?.(result);

      // 4. Restore src, currentTime, playbackRate and resume playback on brand-new deck
      if (savedSrc) {
        if (attachedWebAudio || savedCrossOrigin === 'anonymous') {
          newDeckA.crossOrigin = 'anonymous';
        } else {
          newDeckA.removeAttribute('crossorigin');
        }
        newDeckA.preload = 'auto';
        newDeckA.muted = false;
        newDeckA.playbackRate = savedPlaybackRate;
        newDeckA.src = savedSrc;

        if (savedTime > 0) {
          const applySavedSeek = () => {
            try {
              if (Math.abs(newDeckA.currentTime - savedTime) > 0.35) {
                newDeckA.currentTime = savedTime;
              }
            } catch {
              // ignore seek edge errors
            }
          };
          newDeckA.addEventListener('loadedmetadata', applySavedSeek, { once: true });
          applySavedSeek();
        }

        if (shouldPlay) {
          if (attachedWebAudio) {
            await this.resumeContext({ force: true });
            this.enforceStandardDeckGains(newDeckA);
          }
          try {
            await newDeckA.play();
            this.playbackIntentActive = true;
            this.userInitiatedPause = false;
            if (attachedWebAudio) {
              this.enforceStandardDeckGains(newDeckA);
              this.startKeepAlive();
            }
            this.onPlaybackSyncCallback?.(true);
            syncMediaSessionPlaybackState(newDeckA);
            scheduleMediaSessionPlaybackSync(newDeckA);
          } catch {
            // ignore if autoplay blocked without gesture; MediaSession/tap will resume cleanly
          }
        } else {
          syncMediaSessionPlaybackState(newDeckA);
        }
      }

      this.savedTimeBeforeInterruption = 0;
      return result;
    } finally {
      this.isRebindingCoreAudio = false;
      this.isRebuildingEngine = false;
    }
  }

  /**
   * Post-call iOS Safari & CarPlay AudioContext interruption recovery:
   * 1. Clears interruptedWhilePlaying / wasInterrupted flags.
   * 2. Waits exactly 1200ms (1.2s) for CarPlay Bluetooth HFP (16kHz) -> Stereo A2DP (48kHz) route switch.
   * 3. Calls rebuildAudioEngine() to recreate 48kHz AudioContext + DOM <audio> decks and auto-play.
   */
  async recoverFromInterruption(): Promise<void> {
    if (!this.wasInterrupted && !this.interruptedWhilePlaying) return;
    if (this.voiceSessionActive || getVoiceCooldownRemainingMs() > 0) return;

    const savedPos = this.savedTimeBeforeInterruption;
    this.wasInterrupted = false;
    this.interruptedWhilePlaying = false;
    const token = ++this.interruptionRecoveryToken;
    if (this.interruptionRecoveryTimer !== null) {
      window.clearTimeout(this.interruptionRecoveryTimer);
      this.interruptionRecoveryTimer = null;
    }

    // Wait 1200ms so CarPlay Bluetooth finishes disconnecting 16kHz HFP -> 48kHz Stereo A2DP
    await new Promise<void>((resolve) => {
      this.interruptionRecoveryTimer = window.setTimeout(() => {
        this.interruptionRecoveryTimer = null;
        resolve();
      }, POST_CALL_HFP_A2DP_WAIT_MS);
    });

    if (token !== this.interruptionRecoveryToken || this.voiceSessionActive || this.userInitiatedPause) {
      return;
    }

    await this.rebuildAudioEngine({
      reason: 'interruption-recovery',
      forcePlay: true,
      savedTimeOverride: savedPos,
    });
  }

  ensureGraph(
    deckA: HTMLAudioElement,
    deckB: HTMLAudioElement,
    forceAttach = false
  ): boolean {
    this.deckA = deckA;
    this.deckB = deckB;
    if (!this.activeDeck) {
      this.activeDeck = deckA;
    }
    // Always bind guarded dual-deck pause/play listeners so inactiveDeck never flips Lock Screen / CarPlay to ▶
    this.bindDeckListeners(deckA, deckB);

    // Only attach Web Audio (createMediaElementSource) when AutoMix is actually enabled (Pro).
    // When AutoMix is OFF or on Free tier, let <audio> play directly via native iOS AVFoundation
    // so CarPlay handles post-call audio routing 100% natively with zero silence risk.
    if (!this.autoMixEnabled && !forceAttach) {
      return false;
    }
    if (this.attached && this.ctx) {
      if ((this.ctx.state as string) === 'suspended' || (this.ctx.state as string) === 'interrupted') {
        if (!this.voiceSessionActive && getVoiceCooldownRemainingMs() === 0) {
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

      // Create 48kHz AudioContext for crisp stereo A2DP / CarPlay output (safe fallback if unsupported)
      let ctx: AudioContext;
      try {
        ctx = new AudioCtxCtor({ sampleRate: 48000 });
      } catch {
        ctx = new AudioCtxCtor();
      }
      const compressor = ctx.createDynamicsCompressor();
      compressor.threshold.setValueAtTime(-2, ctx.currentTime);
      compressor.knee.setValueAtTime(6, ctx.currentTime);
      compressor.ratio.setValueAtTime(4, ctx.currentTime);
      compressor.attack.setValueAtTime(0.005, ctx.currentTime);
      compressor.release.setValueAtTime(0.12, ctx.currentTime);

      // Shared Algorithmic Stereo Reverb Wash Bus (2.2s JS-generated Impulse Response)
      const reverbConvolver = ctx.createConvolver();
      reverbConvolver.buffer = createReverbImpulseResponse(ctx, 2.2, 2.8);
      const reverbReturn = ctx.createGain();
      reverbReturn.gain.setValueAtTime(0.42, ctx.currentTime);
      reverbConvolver.connect(reverbReturn);
      reverbReturn.connect(compressor);

      // 8D Spatial Audio Bus: 360-degree LFO panning + head-shadow depth lowpass + subtle room air
      const spatialBus = ctx.createGain();
      spatialBus.gain.setValueAtTime(1.0, ctx.currentTime);
      const spatialDepthFilter = ctx.createBiquadFilter();
      spatialDepthFilter.type = 'lowpass';
      spatialDepthFilter.frequency.setValueAtTime(this.spatial8DEnabled ? 12800 : 20000, ctx.currentTime);
      spatialDepthFilter.Q.setValueAtTime(0.6, ctx.currentTime);

      const spatialReverbSend = ctx.createGain();
      spatialReverbSend.gain.setValueAtTime(this.spatial8DEnabled ? 0.24 : 0, ctx.currentTime);

      let spatialPanner: StereoPannerNode | null = null;
      let spatialLfoOsc: OscillatorNode | null = null;
      let spatialPanDepth: GainNode | null = null;
      let spatialFilterDepth: GainNode | null = null;

      spatialBus.connect(spatialDepthFilter);
      if (typeof ctx.createStereoPanner === 'function') {
        spatialPanner = ctx.createStereoPanner();
        spatialPanner.pan.setValueAtTime(0, ctx.currentTime);
        spatialDepthFilter.connect(spatialPanner);
        spatialPanner.connect(compressor);
        spatialPanner.connect(spatialReverbSend);
        spatialReverbSend.connect(reverbConvolver);

        // 0.125 Hz sine LFO = 1 silky 360-degree orbit every 8 seconds (runs on C++ audio thread)
        spatialLfoOsc = ctx.createOscillator();
        spatialLfoOsc.type = 'sine';
        spatialLfoOsc.frequency.setValueAtTime(0.125, ctx.currentTime);

        spatialPanDepth = ctx.createGain();
        spatialPanDepth.gain.setValueAtTime(this.spatial8DEnabled ? 0.86 : 0, ctx.currentTime);
        spatialLfoOsc.connect(spatialPanDepth);
        spatialPanDepth.connect(spatialPanner.pan);

        spatialFilterDepth = ctx.createGain();
        spatialFilterDepth.gain.setValueAtTime(this.spatial8DEnabled ? 4200 : 0, ctx.currentTime);
        spatialLfoOsc.connect(spatialFilterDepth);
        spatialFilterDepth.connect(spatialDepthFilter.frequency);

        spatialLfoOsc.start();
      } else {
        spatialDepthFilter.connect(compressor);
        spatialDepthFilter.connect(spatialReverbSend);
        spatialReverbSend.connect(reverbConvolver);
      }

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 4096;
      analyser.smoothingTimeConstant = 0.68;

      compressor.connect(analyser);
      const outputGain = isIOSHardwareVolumeLocked() ? null : ctx.createGain();
      if (outputGain) {
        outputGain.gain.value = this.outputVolume;
        analyser.connect(outputGain);
        outputGain.connect(ctx.destination);
      } else {
        analyser.connect(ctx.destination);
      }

      const attachDeck = (deck: HTMLAudioElement, initialGain: number) => {
        const source = ctx.createMediaElementSource(deck);

        // LUFS Auto-Gain Trim Node
        const trimGain = ctx.createGain();
        trimGain.gain.setValueAtTime(1.0, ctx.currentTime);

        // 3-Band Club DJ EQ: Low 180Hz, Mid 1200Hz (Q=0.9), High 4000Hz
        const low = ctx.createBiquadFilter();
        low.type = 'lowshelf';
        low.frequency.value = 180;
        const mid = ctx.createBiquadFilter();
        mid.type = 'peaking';
        mid.frequency.value = 1200;
        mid.Q.value = 0.9;
        const high = ctx.createBiquadFilter();
        high.type = 'highshelf';
        high.frequency.value = 4000;

        // Filter Sweep nodes (HP + LP)
        const highpass = ctx.createBiquadFilter();
        highpass.type = 'highpass';
        highpass.frequency.setValueAtTime(20, ctx.currentTime);
        highpass.Q.setValueAtTime(0.707, ctx.currentTime);
        const lowpass = ctx.createBiquadFilter();
        lowpass.type = 'lowpass';
        lowpass.frequency.value = 20000;
        lowpass.Q.value = 0.707;

        // Crossfade Gain Node
        const gain = ctx.createGain();
        gain.gain.setValueAtTime(initialGain, ctx.currentTime);

        source.connect(trimGain);
        trimGain.connect(low);
        low.connect(mid);
        mid.connect(high);
        high.connect(highpass);
        highpass.connect(lowpass);
        lowpass.connect(gain);
        gain.connect(spatialBus);

        // Parallel Send 1: Tempo-Synced Dub Echo Bus (HP 350Hz, feedback <= 0.52)
        const echoSend = ctx.createGain();
        echoSend.gain.value = 0;
        const echoWet = ctx.createGain();
        echoWet.gain.value = 0;
        const echoDelay = ctx.createDelay(1.0);
        const echoFilter = ctx.createBiquadFilter();
        echoFilter.type = 'highpass';
        echoFilter.frequency.value = 350;
        echoFilter.Q.value = 0.707;
        const echoFeedback = ctx.createGain();
        echoFeedback.gain.value = 0.42;
        gain.connect(echoSend);
        echoSend.connect(echoDelay);
        echoDelay.connect(echoFilter);
        echoFilter.connect(echoFeedback);
        echoFeedback.connect(echoDelay);
        echoFilter.connect(echoWet);
        echoWet.connect(compressor);

        // Parallel Send 2: Algorithmic Reverb Wash Bus
        const reverbSend = ctx.createGain();
        reverbSend.gain.value = 0;
        gain.connect(reverbSend);
        reverbSend.connect(reverbConvolver);

        this.chains.set(deck, {
          source,
          trimGain,
          highpass,
          lowpass,
          gain,
          low,
          mid,
          high,
          echoSend,
          echoWet,
          echoDelay,
          echoFeedback,
          reverbSend,
        });
        if (outputGain) deck.volume = 1;
      };

      attachDeck(deckA, 1);
      attachDeck(deckB, 0);

      this.ctx = ctx;
      this.compressor = compressor;
      this.analyser = analyser;
      this.outputGain = outputGain;
      this.spatialPanner = spatialPanner;
      this.spatialDepthFilter = spatialDepthFilter;
      this.spatialReverbSend = spatialReverbSend;
      this.spatialLfoOsc = spatialLfoOsc;
      this.spatialPanDepth = spatialPanDepth;
      this.spatialFilterDepth = spatialFilterDepth;
      this.timeDomainBuf = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
      this.attached = true;

      // Dedicated iOS Safari & CarPlay 'interrupted' state handler (phone calls, Siri, route change)
      ctx.onstatechange = () => {
        if (this.ctx !== ctx) return;
        const st = ctx.state as string;
        if (st === 'interrupted') {
          if (!this.voiceSessionActive) {
            this.wasInterrupted = true;
            if (this.playbackIntentActive && !this.userInitiatedPause) {
              this.interruptedWhilePlaying = true;
              const cur = this.activeDeck;
              if (cur && Number.isFinite(cur.currentTime) && cur.currentTime > 0) {
                this.savedTimeBeforeInterruption = cur.currentTime;
              }
            }
          }
          return;
        }

        // Exited 'interrupted' state -> wait 1200ms for HFP->A2DP 48kHz then rebuildAudioEngine()
        if (
          (this.wasInterrupted || this.interruptedWhilePlaying) &&
          !this.voiceSessionActive &&
          getVoiceCooldownRemainingMs() === 0
        ) {
          void this.recoverFromInterruption();
          return;
        }

        if (
          st === 'suspended' &&
          this.playbackIntentActive &&
          !this.voiceSessionActive &&
          getVoiceCooldownRemainingMs() === 0 &&
          typeof document !== 'undefined' &&
          !document.hidden
        ) {
          ctx.resume().catch(() => {});
        }
      };

      // Attach direct 'play' & 'playing' listeners to BOTH deckA and deckB so CarPlay auto-resume
      // after hanging up a phone call (even with screen locked) immediately triggers recovery
      this.bindDeckListeners(deckA, deckB);

      if (!this.lifecycleListenersBound && typeof document !== 'undefined') {
        this.lifecycleListenersBound = true;
        const triggerPostCallCheck = () => {
          if (this.voiceSessionActive || getVoiceCooldownRemainingMs() > 0) {
            return;
          }
          if (this.wasInterrupted || this.interruptedWhilePlaying) {
            void this.recoverFromInterruption();
            return;
          }
          if (
            this.attached &&
            this.ctx &&
            !document.hidden &&
            this.playbackIntentActive &&
            ((this.ctx.state as string) === 'interrupted' || (this.ctx.state as string) === 'suspended')
          ) {
            this.ctx.resume().catch(() => {});
          }
        };

        document.addEventListener('visibilitychange', () => {
          if (!document.hidden) {
            triggerPostCallCheck();
          }
        });
        if (typeof window !== 'undefined') {
          window.addEventListener('pageshow', triggerPostCallCheck);
          window.addEventListener('focus', triggerPostCallCheck);
        }
      }

      if (
        !this.voiceSessionActive &&
        getVoiceCooldownRemainingMs() === 0 &&
        ((ctx.state as string) === 'suspended' || (ctx.state as string) === 'interrupted')
      ) {
        ctx.resume().catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Cleanly suspends AudioContext before starting SpeechRecognition / mic capture
   * so WebKit releases its CoreAudio / CarPlay Main Audio render unit before iOS
   * switches CarPlay to its Voice/HFP input channel.
   */
  async suspendContext(): Promise<void> {
    if (!this.ctx) return;
    if (this.ctx.state === 'running') {
      try {
        await this.ctx.suspend();
      } catch {
        // ignore suspend errors
      }
    }
  }

  async resumeContext(options?: { force?: boolean }): Promise<void> {
    if (!this.ctx) return;
    if (!options?.force && (this.voiceSessionActive || getVoiceCooldownRemainingMs() > 0)) {
      return;
    }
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
    if (!this.ctx || !this.attached || this.voiceSessionActive || !this.playbackIntentActive) return;
    if (getVoiceCooldownRemainingMs() > 0) return;
    void this.resumeContext();
    this.startSilentWatchdog();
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
    this.stopSilentWatchdog();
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

  setSpatial8DEnabled(enabled: boolean): void {
    this.spatial8DEnabled = enabled;
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const tau = 0.08;
    try {
      if (this.spatialPanDepth) {
        this.spatialPanDepth.gain.cancelScheduledValues(now);
        this.spatialPanDepth.gain.setTargetAtTime(enabled ? 0.86 : 0, now, tau);
      }
      if (this.spatialPanner && !enabled) {
        this.spatialPanner.pan.cancelScheduledValues(now);
        this.spatialPanner.pan.setTargetAtTime(0, now, tau);
      }
      if (this.spatialFilterDepth) {
        this.spatialFilterDepth.gain.cancelScheduledValues(now);
        this.spatialFilterDepth.gain.setTargetAtTime(enabled ? 4200 : 0, now, tau);
      }
      if (this.spatialDepthFilter) {
        this.spatialDepthFilter.frequency.cancelScheduledValues(now);
        this.spatialDepthFilter.frequency.setTargetAtTime(enabled ? 12800 : 20000, now, tau);
      }
      if (this.spatialReverbSend) {
        this.spatialReverbSend.gain.cancelScheduledValues(now);
        this.spatialReverbSend.gain.setTargetAtTime(enabled ? 0.24 : 0, now, tau);
      }
    } catch {
      // ignore audio param transition errors
    }
  }

  setDeckTrimDb(deck: HTMLAudioElement | null, gainTrimDb?: number): void {
    const chain = deck && this.chains.get(deck);
    if (!chain || !this.ctx) return;
    const target = clampTrimGain(gainTrimDb);
    const now = this.ctx.currentTime;
    try {
      chain.trimGain.gain.cancelScheduledValues(now);
      chain.trimGain.gain.setTargetAtTime(target, now, 0.08);
    } catch {
      chain.trimGain.gain.value = target;
    }
  }

  stopActiveRiser(): void {
    if (this.activeRiserStop) {
      try {
        this.activeRiserStop();
      } catch {
        // ignore
      }
      this.activeRiserStop = null;
    }
  }

  stopActiveStemMix(): void {
    if (this.activeStemHandle) {
      try {
        this.activeStemHandle.stop();
      } catch {
        // ignore
      }
      this.activeStemHandle = null;
    }
  }

  async decodeAudioBuffer(arrayBuffer: ArrayBuffer): Promise<AudioBuffer | null> {
    if (!this.ctx) return null;
    try {
      return await this.ctx.decodeAudioData(arrayBuffer.slice(0));
    } catch {
      return null;
    }
  }

  startNeuralStemMix(
    bundle: DecodedStemBundle,
    outDeck: HTMLAudioElement,
    inDeck: HTMLAudioElement,
    outOffsetSec: number,
    durationSec: number,
    rateRatio: number,
  ): boolean {
    if (!this.ctx || !this.compressor) return false;
    this.stopActiveStemMix();
    const outTrim = this.chains.get(outDeck)?.trimGain.gain.value ?? 1.0;
    const inTrim = this.chains.get(inDeck)?.trimGain.gain.value ?? 1.0;
    try {
      void this.resumeContext();
      this.activeStemHandle = scheduleNeuralStemMix(
        this.ctx,
        this.compressor,
        bundle,
        outTrim,
        inTrim,
        outOffsetSec,
        durationSec,
        rateRatio,
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Subtle pink/white noise bandpass riser (-22dB to -18dB) into the Master Limiter
   * over 2-4 beats before a high-energy track drop.
   */
  triggerNoiseRiser(startOffsetSec: number, durationSec: number): void {
    if (!this.ctx || !this.compressor) return;
    this.stopActiveRiser();
    try {
      const ctx = this.ctx;
      const dur = Math.max(0.8, Math.min(4.5, durationSec));
      const length = Math.max(1, Math.floor(ctx.sampleRate * dur));
      const buffer = ctx.createBuffer(2, length, ctx.sampleRate);
      for (let ch = 0; ch < 2; ch++) {
        const data = buffer.getChannelData(ch);
        let b0 = 0;
        let b1 = 0;
        let b2 = 0;
        for (let i = 0; i < length; i++) {
          const white = Math.random() * 2 - 1;
          b0 = 0.997 * b0 + white * 0.029;
          b1 = 0.985 * b1 + white * 0.032;
          b2 = 0.950 * b2 + white * 0.048;
          data[i] = (b0 + b1 + b2 + white * 0.12) * 0.5;
        }
      }
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.Q.value = 1.6;
      const g = ctx.createGain();

      const t0 = ctx.currentTime + Math.max(0, startOffsetSec);
      const tEnd = t0 + dur;
      bp.frequency.setValueAtTime(380, t0);
      bp.frequency.exponentialRampToValueAtTime(3400, tEnd);

      // Subtle -22dB (~0.08) rising to -18dB (~0.125), then immediate clean cut
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.linearRampToValueAtTime(0.08, t0 + dur * 0.35);
      g.gain.linearRampToValueAtTime(0.12, tEnd - 0.05);
      g.gain.linearRampToValueAtTime(0.0001, tEnd);

      src.connect(bp);
      bp.connect(g);
      g.connect(this.compressor);
      src.start(t0, 0, dur + 0.05);

      let stopped = false;
      this.activeRiserStop = () => {
        if (stopped) return;
        stopped = true;
        try {
          src.stop();
          src.disconnect();
          bp.disconnect();
          g.disconnect();
        } catch {
          // ignore
        }
      };
      src.onended = () => {
        if (this.activeRiserStop) this.activeRiserStop();
        this.activeRiserStop = null;
      };
    } catch {
      // non-fatal
    }
  }

  resetDjFilters(deck: HTMLAudioElement | null): void {
    this.stopActiveRiser();
    this.stopActiveStemMix();
    const chain = deck && this.chains.get(deck);
    if (chain && this.ctx) resetDjDeck(chain, this.ctx.currentTime);
  }

  prepareDjFilters(deck: HTMLAudioElement, plan: DjTransition): void {
    const chain = this.chains.get(deck);
    if (chain && this.ctx) prepareDjDeck(chain, plan, this.ctx.currentTime);
  }

  /**
   * Apple Music / Club DJ Hardware AutoMix:
   * - Runs natively on iOS C++ audio thread — 100% butter-smooth in foreground AND lock screen.
   */
  scheduleHardwareAutoMixCurve(
    outDeck: HTMLAudioElement,
    inDeck: HTMLAudioElement,
    durationSec: number,
    withBassSwap: boolean,
    djPlan?: DjTransition,
  ): boolean {
    if (!this.ctx) return false;
    const outChain = this.chains.get(outDeck);
    const inChain = this.chains.get(inDeck);
    if (!outChain || !inChain) return false;
    try {
      void this.resumeContext();
      const now = this.ctx.currentTime;
      const dur = Math.max(0.6, durationSec);
      if (djPlan) {
        scheduleDjMix(outChain, inChain, djPlan, now, dur);
        if (djPlan.useRiser) {
          const riserDur = Math.max(1.2, Math.min(3.2, djPlan.swapAt * 0.7));
          const riserStart = Math.max(0, djPlan.swapAt - riserDur);
          this.triggerNoiseRiser(riserStart, riserDur);
        }
        return true;
      }
      const POINTS = 128;
      const outCurve = new Float32Array(POINTS);
      const inCurve = new Float32Array(POINTS);
      for (let i = 0; i < POINTS; i++) {
        const t = i / (POINTS - 1);
        // Hermite smoothstep S-curve for imperceptible Apple Music onset & tail
        const s = t * t * (3 - 2 * t);
        outCurve[i] = Math.max(0.0001, Math.cos(s * Math.PI * 0.5));
        inCurve[i] = Math.max(0.0001, Math.sin(s * Math.PI * 0.5));
      }
      outCurve[0] = 1.0;
      outCurve[POINTS - 1] = 0.0001;
      inCurve[0] = 0.0001;
      inCurve[POINTS - 1] = 1.0;

      // Outgoing deck: 128-point S-Curve Equal-Power fade out
      outChain.gain.gain.cancelScheduledValues(now);
      outChain.gain.gain.setValueCurveAtTime(outCurve, now, dur);

      // Dual-Deck Bass Swap EQ
      outChain.highpass.frequency.cancelScheduledValues(now);
      inChain.highpass.frequency.cancelScheduledValues(now);
      if (withBassSwap) {
        // Deck A hands off sub-bass cleanly between 25% and 75%
        outChain.highpass.frequency.setValueAtTime(20, now);
        outChain.highpass.frequency.setValueAtTime(20, now + dur * 0.25);
        outChain.highpass.frequency.exponentialRampToValueAtTime(160, now + dur * 0.75);
        outChain.highpass.frequency.setValueAtTime(160, now + dur);

        // Deck B enters tight (140Hz) and blooms full bass (20Hz) between 30% and 65%
        inChain.highpass.frequency.setValueAtTime(140, now);
        inChain.highpass.frequency.setValueAtTime(140, now + dur * 0.3);
        inChain.highpass.frequency.exponentialRampToValueAtTime(20, now + dur * 0.65);
        inChain.highpass.frequency.setValueAtTime(20, now + dur);
      } else {
        outChain.highpass.frequency.setValueAtTime(20, now);
        inChain.highpass.frequency.setValueAtTime(20, now);
      }

      // Incoming deck: 128-point S-Curve Equal-Power fade in
      inChain.gain.gain.cancelScheduledValues(now);
      inChain.gain.gain.setValueCurveAtTime(inCurve, now, dur);

      return true;
    } catch {
      return false;
    }
  }

  /**
   * 35ms micro-ramp to 0 before pausing an outgoing deck so there is zero pop/click.
   */
  fadeOutDeckBeforePause(deck: HTMLAudioElement | null, fadeMs = 35): void {
    if (!deck || !this.ctx) return;
    const chain = this.chains.get(deck);
    if (!chain) return;
    try {
      const now = this.ctx.currentTime;
      const cur = Math.max(0.0001, chain.gain.gain.value);
      chain.gain.gain.cancelScheduledValues(now);
      chain.gain.gain.setValueAtTime(cur, now);
      chain.gain.gain.linearRampToValueAtTime(0, now + fadeMs / 1000);
    } catch {
      // ignore
    }
  }

  /**
   * Hardware C++ thread crossfade via 64-point Equal-Power curve (delegates to scheduleHardwareAutoMixCurve).
   */
  scheduleLockScreenCrossfade(
    outDeck: HTMLAudioElement,
    inDeck: HTMLAudioElement,
    durationSec: number,
    withBassSwap: boolean
  ): boolean {
    return this.scheduleHardwareAutoMixCurve(outDeck, inDeck, durationSec, withBassSwap);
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

export function rebuildAudioEngine(
  options?: RebuildAudioEngineOptions
): Promise<RebuildAudioEngineResult | null> {
  return webAudioEngine.rebuildAudioEngine(options);
}

// ---------------------------------------------------------------------------
// Lock Screen & Apple CarPlay MediaSession PlaybackState Synchronization
// ---------------------------------------------------------------------------

let _mediaSessionSyncTimer: number | null = null;

/**
 * Forces navigator.mediaSession.playbackState and setPositionState to match the true live
 * state of activeDeck so iPhone Lock Screen & Apple CarPlay always display Pause (⏸) when
 * audio is playing and never get stuck on Play (▶) after a deck swap or rebuild.
 */
export function syncMediaSessionPlaybackState(
  activeDeck?: HTMLAudioElement | null,
  durationOverride?: number
): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  const deck = activeDeck ?? webAudioEngine.getActiveDeck();
  if (!deck) return;
  try {
    const actuallyPlaying = !deck.paused && !deck.ended && deck.readyState >= 2;
    navigator.mediaSession.playbackState = actuallyPlaying ? 'playing' : 'paused';
    const rawDur = Number.isFinite(deck.duration) && deck.duration > 0 ? deck.duration : 0;
    const dur =
      durationOverride && Number.isFinite(durationOverride) && durationOverride > 0
        ? rawDur > 0 && rawDur <= durationOverride + 5
          ? rawDur
          : durationOverride
        : rawDur;
    if (
      actuallyPlaying &&
      Number.isFinite(dur) &&
      dur > 0 &&
      typeof navigator.mediaSession.setPositionState === 'function'
    ) {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: deck.playbackRate || 1,
        position: Math.max(0, Math.min(deck.currentTime || 0, dur)),
      });
    }
  } catch {
    // ignore on unsupported browsers
  }
}

/**
 * Runs syncMediaSessionPlaybackState immediately and again after 80ms to override any
 * delayed iOS Safari MPNowPlayingInfoCenter reset triggered by an inactive deck pausing.
 */
export function scheduleMediaSessionPlaybackSync(
  activeDeck?: HTMLAudioElement | null,
  durationOverride?: number
): void {
  syncMediaSessionPlaybackState(activeDeck, durationOverride);
  if (typeof window === 'undefined') return;
  if (_mediaSessionSyncTimer !== null) {
    window.clearTimeout(_mediaSessionSyncTimer);
  }
  _mediaSessionSyncTimer = window.setTimeout(() => {
    _mediaSessionSyncTimer = null;
    syncMediaSessionPlaybackState(activeDeck ?? webAudioEngine.getActiveDeck(), durationOverride);
  }, 80);
}

// ---------------------------------------------------------------------------
// iOS Safari Audio Session API (CarPlay Main Audio vs Voice/HFP Routing)
// ---------------------------------------------------------------------------

export type BrowserAudioSessionType =
  | 'auto'
  | 'playback'
  | 'transient'
  | 'transient-solo'
  | 'ambient'
  | 'play-and-record';

interface NavigatorAudioSessionLike {
  type: BrowserAudioSessionType;
  readonly state?: string;
}

export function registerPlaybackMediaSessionActions(
  handlers: Array<[MediaSessionAction, MediaSessionActionHandler | null]>
): void {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  // CarPlay should expose track changes instead of the seek-forward/back buttons.
  const actions: typeof handlers = [...handlers, ['seekbackward', null], ['seekforward', null]];
  for (const [action, handler] of actions) {
    try {
      navigator.mediaSession.setActionHandler(action, handler);
    } catch {
      // Individual actions may be unavailable on this browser.
    }
  }
}

export function setBrowserAudioSessionType(type: BrowserAudioSessionType): void {
  if (typeof navigator === 'undefined') return;
  try {
    const nav = navigator as Navigator & { audioSession?: NavigatorAudioSessionLike };
    if (nav.audioSession && nav.audioSession.type !== type) {
      nav.audioSession.type = type;
    }
  } catch {
    // ignore on browsers without W3C Audio Session API
  }
}

// ---------------------------------------------------------------------------
// Voice Search Audio Handoff (iOS CarPlay / HFP -> Stereo Main Audio Recovery)
// ---------------------------------------------------------------------------

export const VOICE_CARPLAY_COOLDOWN_MS = 600;
const POST_VOICE_SYNC_PLAY_WINDOW_MS = 15000;

let _wasPlayingBeforeVoice = false;
let _voiceRestoreToken = 0;
let _voiceEndedAt = 0;
let _lastVoiceSessionAt = 0;
let _voiceRestoreTimer: number | null = null;

function clearVoiceRestoreTimer(): void {
  if (_voiceRestoreTimer !== null) {
    window.clearTimeout(_voiceRestoreTimer);
    _voiceRestoreTimer = null;
  }
}

export function markVoiceSessionEnded(): void {
  const now = Date.now();
  _voiceEndedAt = now;
  _lastVoiceSessionAt = now;
}

/**
 * Returns remaining milliseconds (0 .. VOICE_CARPLAY_COOLDOWN_MS) while iOS / Apple CarPlay
 * is still tearing down the Speech/HFP voice channel after SpeechRecognition ended.
 */
export function getVoiceCooldownRemainingMs(): number {
  if (webAudioEngine.isVoiceSessionActive() && _voiceEndedAt === 0) {
    return VOICE_CARPLAY_COOLDOWN_MS;
  }
  if (_voiceEndedAt <= 0) return 0;
  return Math.max(0, VOICE_CARPLAY_COOLDOWN_MS - (Date.now() - _voiceEndedAt));
}

/**
 * True briefly after a voice search so iOS playback prefers a 0ms synchronous stream start
 * inside the user's tap gesture instead of waiting on an async fetch.
 */
export function isRecentPostVoiceWindow(): boolean {
  return _lastVoiceSessionAt > 0 && Date.now() - _lastVoiceSessionAt < POST_VOICE_SYNC_PLAY_WINDOW_MS;
}

export function cancelPendingVoiceRestore(): void {
  if (webAudioEngine.isVoiceSessionActive() && _voiceEndedAt === 0) {
    markVoiceSessionEnded();
  }
  _voiceRestoreToken += 1;
  clearVoiceRestoreTimer();
  _wasPlayingBeforeVoice = false;
  webAudioEngine.setVoiceSessionActive(false);
}

/**
 * Call immediately BEFORE starting SpeechRecognition / getUserMedia.
 * Cleanly pauses the active deck, stops keep-alive oscillator, suspends AudioContext,
 * and yields navigator.audioSession to 'auto' so SFSpeechRecognizer does not collide
 * with a running CoreAudio / CarPlay Main Audio render unit.
 */
export function prepareAudioForVoiceSearch(
  activeDeck: HTMLAudioElement | null,
  isCurrentlyPlaying: boolean
): boolean {
  _voiceRestoreToken += 1;
  clearVoiceRestoreTimer();
  _voiceEndedAt = 0;
  const deck = activeDeck ?? webAudioEngine.getActiveDeck();
  const wasPlaying = Boolean(isCurrentlyPlaying || (deck && !deck.paused));
  _wasPlayingBeforeVoice = wasPlaying;
  webAudioEngine.setVoiceSessionActive(true);
  webAudioEngine.setPlaybackActive(false);
  webAudioEngine.stopKeepAlive();

  if (deck && !deck.paused) {
    try {
      deck.pause();
    } catch {
      // ignore
    }
  }

  // Suspend AudioContext BEFORE SpeechRecognition claims CarPlay's Speech/HFP channel
  void webAudioEngine.suspendContext();
  // Release 'playback' lock so iOS SFSpeechRecognizer enters Voice/Mic without category clash
  setBrowserAudioSessionType('auto');
  return wasPlaying;
}

export interface RestoreAudioAfterVoiceOptions {
  /**
   * Only resume previous music when voice search was canceled / failed / empty.
   * When voice search succeeded with a query, stay cleanly paused while user picks a result
   * so background resume never races or collides with tapping a track on Apple CarPlay.
   */
  shouldResumePrevious?: boolean;
  activeDeck?: HTMLAudioElement | null;
  onResume?: () => void;
}

/**
 * Call AFTER SpeechRecognition has actually ended (onend / fallback).
 * Keeps voiceSessionActive locked throughout the CarPlay HFP teardown window (~600ms),
 * then explicitly restores navigator.audioSession.type = 'playback' (CarPlay Main Audio),
 * smoothly resets deck gain to 1.0, and optionally resumes previous playback if canceled/failed.
 */
export async function restoreAudioAfterVoice(
  options?: RestoreAudioAfterVoiceOptions
): Promise<void> {
  const token = ++_voiceRestoreToken;
  clearVoiceRestoreTimer();
  const shouldResume = Boolean(options?.shouldResumePrevious && _wasPlayingBeforeVoice);
  _wasPlayingBeforeVoice = false;

  if (_voiceEndedAt === 0) {
    markVoiceSessionEnded();
  }

  const waitMs = Math.max(VOICE_CARPLAY_COOLDOWN_MS, getVoiceCooldownRemainingMs());

  // Wait for iOS / Apple CarPlay to cleanly close Speech/HFP before re-entering Playback
  await new Promise<void>((resolve) => {
    _voiceRestoreTimer = window.setTimeout(() => {
      _voiceRestoreTimer = null;
      resolve();
    }, waitMs);
  });

  // Abort if user already tapped a new track or reopened voice search during cooldown
  if (token !== _voiceRestoreToken) return;

  // Explicitly transition iOS AVAudioSession back to AVAudioSessionCategoryPlayback (CarPlay Main Audio)
  setBrowserAudioSessionType('playback');
  webAudioEngine.setVoiceSessionActive(false);

  const deck = options?.activeDeck ?? webAudioEngine.getActiveDeck();
  if (deck) {
    webAudioEngine.restoreDeckGainSmooth(deck, 1.0, 0.08);
    try {
      deck.muted = false;
      if (!webAudioEngine.isAttached()) webAudioEngine.setNativeDeckGain(deck, 1);
    } catch {
      // ignore hardware volume lock on iOS
    }
  }

  if (shouldResume) {
    await webAudioEngine.resumeContext({ force: true });
    if (token !== _voiceRestoreToken) return;
    webAudioEngine.setPlaybackActive(true);
    if (options?.onResume) {
      options.onResume();
    } else if (deck && deck.getAttribute('src')) {
      try {
        await deck.play();
        webAudioEngine.startKeepAlive();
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
  radioSeed?: Track;
  radioContinuation?: string | null;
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
      radioSeed: state.radioSeed,
      radioContinuation: state.radioContinuation,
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
      radioSeed: parsed.radioSeed,
      radioContinuation: typeof parsed.radioContinuation === 'string' ? parsed.radioContinuation : null,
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
    const hadSrc = Boolean(audio.getAttribute('src') || audio.currentSrc);
    audio.preload = preloadMode;
    if (hadSrc) {
      audio.src = '';
      audio.removeAttribute('src');
      audio.load();
    }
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
  private retried = false;

  reset(): void {
    this.retried = false;
  }

  registerRetry(): boolean {
    if (this.retried) return false;
    this.retried = true;
    return true;
  }
}

export function prepareNextDeck(
  deck: HTMLAudioElement,
  src: string,
  useCors: boolean,
  onMetadata: () => void,
  signal: AbortSignal
): void {
  deck.pause();
  deck.muted = true;
  deck.preload = 'auto';
  if (useCors) {
    deck.crossOrigin = 'anonymous';
  } else {
    deck.removeAttribute('crossorigin');
  }
  deck.addEventListener('loadedmetadata', onMetadata, { once: true, signal });
  deck.src = src;
  deck.load();
}

export function prefetchUpcomingQueueTracks(
  queue: Track[],
  activeIndex: number,
  quality: AudioQuality = getStoredAudioQuality(),
  signal?: AbortSignal
): void {
  const upcomingIds: string[] = [];
  for (let offset = 1; offset <= 3; offset++) {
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
    void prewarmNextTracks(upcomingIds, quality, signal);
  }
}

export type TransitionMode =
  | 'automix'
  | 'eq_blend'
  | 'echo_out'
  | 'reverb_wash'
  | 'crossfade'
  | 'off';

const TRANSITION_MODE_KEY = 'binmusic_transition_mode';
const CROSSFADE_STORAGE_KEY = 'binmusic_crossfade_seconds';

export const MIN_CROSSFADE_SECONDS = 4;
export const MAX_CROSSFADE_SECONDS = 25;

export function clampCrossfadeSeconds(seconds: number): number {
  const rounded = Math.round(Number(seconds) || 6);
  return Math.max(MIN_CROSSFADE_SECONDS, Math.min(MAX_CROSSFADE_SECONDS, rounded));
}

export function getStoredTransitionMode(): TransitionMode {
  try {
    const raw = localStorage.getItem(TRANSITION_MODE_KEY)?.trim().toLowerCase();
    if (raw === 'off') return 'off';
  } catch {
    // ignore storage errors
  }
  return 'automix';
}

export function setStoredTransitionMode(mode: TransitionMode): void {
  try {
    localStorage.setItem(TRANSITION_MODE_KEY, mode === 'off' ? 'off' : 'automix');
  } catch {
    // ignore storage errors
  }
}

export function getStoredHarmonicOrderEnabled(): boolean {
  return true;
}

export function setStoredHarmonicOrderEnabled(_enabled: boolean): void {
  // Always enabled automatically when AutoMix (DJ Pro) is on.
}

export function getStoredNeuralStemEnabled(): boolean {
  return true;
}

export function setStoredNeuralStemEnabled(_enabled: boolean): void {
  // Always enabled automatically when AutoMix (DJ Pro) is on and M4 Pro stems are ready.
}

const SPATIAL_8D_STORAGE_KEY = 'binmusic_spatial_8d_enabled';

export function getStoredSpatial8DEnabled(): boolean {
  try {
    const raw = localStorage.getItem(SPATIAL_8D_STORAGE_KEY);
    return raw === '1' || raw === 'true';
  } catch {
    return false;
  }
}

export function setStoredSpatial8DEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(SPATIAL_8D_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // ignore storage errors
  }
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
export { addStoredRecentPlayedId, getStoredRecentPlayedIds } from '../utils/listeningHistory';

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
    webAudioEngine.setNativeDeckGain(audio, startVol);
  } catch {
    return;
  }
  if (durationMs <= 0 || Math.abs(endVol - startVol) < 0.01) {
    try {
      webAudioEngine.setNativeDeckGain(audio, endVol);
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
      webAudioEngine.setNativeDeckGain(audio, val);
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
