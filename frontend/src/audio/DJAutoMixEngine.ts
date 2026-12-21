export type DjScenarioKind =
  | 'neural_stem_mix'
  | 'eq_blend'
  | 'echo_out'
  | 'reverb_wash'
  | 'riser_drop'
  | 'crossfade';

export type DjUserMode =
  | 'automix'
  | 'eq_blend'
  | 'echo_out'
  | 'reverb_wash'
  | 'crossfade';

export interface VocalDensityWindow {
  start: number;
  end: number;
  vocal_ratio: number;
  rms?: number;
}

export interface DjMetadata {
  bpm: number;
  first_beat: number;
  beats: number[];
  downbeats: number[];
  outro_start: number;
  intro_end: number;
  energy_profile: number[];
  cue_in?: number;
  cue_out?: number;
  // Live DJ Set extended mix_profile fields
  camelot_key?: string;
  key_name?: string;
  key_confidence?: number;
  lufs?: number;
  gain_trim_db?: number;
  energy_level?: number;
  intro_energy?: number;
  outro_energy?: number;
  vocal_density_windows?: VocalDensityWindow[];
  best_cue_in_sec?: number;
  best_cue_out_sec?: number;
  duration?: number;
}

export interface DjTransition {
  kind: DjScenarioKind;
  /** Legacy compatibility flag: true when tempo-aligned beatmatch is active */
  beatmatched: boolean;
  startAt: number;
  incomingAt: number;
  seconds: number;
  swapAt: number;
  rateRatio: number;
  bpm: number | null;
  echoDelay: number;
  outKey: string;
  inKey: string;
  harmonicCompatible: boolean;
  useRiser: boolean;
  label: string;
}

export interface DjMixHudState {
  active: boolean;
  scenario: DjScenarioKind;
  label: string;
  bpmText: string | null;
  keyTransition: string | null;
  progress: number; // 0..1
  durationSec?: number;
}

export interface DjDeck {
  trimGain: GainNode;
  gain: GainNode;
  highpass: BiquadFilterNode;
  lowpass: BiquadFilterNode;
  low: BiquadFilterNode;
  mid: BiquadFilterNode;
  high: BiquadFilterNode;
  echoSend: GainNode;
  echoWet: GainNode;
  echoDelay: DelayNode;
  echoFeedback: GainNode;
  reverbSend: GainNode;
}

const CAMELOT_RE = /^(1[0-2]|[1-9])([AB])$/;

function parseCamelot(key?: string): { num: number; letter: 'A' | 'B' } | null {
  if (!key) return null;
  const m = CAMELOT_RE.exec(key.trim().toUpperCase());
  if (!m) return null;
  return { num: Number(m[1]), letter: m[2] as 'A' | 'B' };
}

export function isCamelotCompatible(keyA?: string, keyB?: string): boolean {
  const a = parseCamelot(keyA);
  const b = parseCamelot(keyB);
  if (!a || !b) return true; // Unknown key: do not block EQ blend solely on missing key
  const dist = Math.min((a.num - b.num + 12) % 12, (b.num - a.num + 12) % 12);
  if (dist === 0) return true; // Same key or relative major/minor (8A <-> 8B)
  if (dist === 1 && a.letter === b.letter) return true; // ±1 Camelot step
  return false;
}

export function dbToLinear(db: number): number {
  return Math.pow(10, db / 20);
}

export function clampTrimGain(gainTrimDb?: number): number {
  if (typeof gainTrimDb !== 'number' || !Number.isFinite(gainTrimDb)) return 1.0;
  const clampedDb = Math.max(-9.0, Math.min(6.0, gainTrimDb));
  return dbToLinear(clampedDb);
}

function meanEnergy(profile: number[], start: number, end: number): number {
  const slice = profile.slice(Math.max(0, Math.floor(start)), Math.max(1, Math.ceil(end)));
  return slice.length ? slice.reduce((sum, n) => sum + n, 0) / slice.length : 0;
}

export function getDjCueIn(incoming: DjMetadata | undefined, safeStart: number): number {
  const profileCue = incoming?.best_cue_in_sec ?? incoming?.cue_in ?? 0;
  const cue = Math.max(safeStart, profileCue);
  // A downbeat near the start lets the incoming intro breathe before the main handoff.
  return incoming?.downbeats.find(time => time >= cue && time <= cue + 8) ?? cue;
}

function smoothStep(value: number): number {
  const x = Math.min(1, Math.max(0, value));
  return x * x * (3 - 2 * x);
}

export function getDjMixGains(elapsed: number, duration: number, pivot: number, beatmatched: boolean) {
  const safeDur = Math.max(0.1, duration);
  const halfWindow = Math.min(beatmatched ? 7 : 2.75, safeDur * (beatmatched ? 0.38 : 0.32));
  const start = Math.max(0, pivot - halfWindow);
  const end = Math.min(safeDur, pivot + halfWindow);
  const bed = beatmatched ? 0.22 : 0.09;
  const phase = bed * smoothStep(elapsed / safeDur) +
    (1 - bed) * smoothStep((elapsed - start) / Math.max(0.01, end - start));
  return [
    Math.cos(phase * Math.PI / 2) ** 1.7,
    Math.sin(phase * Math.PI / 2) ** 1.7,
  ] as const;
}

export function formatScenarioLabel(kind: DjScenarioKind): string {
  switch (kind) {
    case 'neural_stem_mix':
      return 'Stem DJ · Acapella → Beat';
    case 'eq_blend':
      return 'EQ Blend';
    case 'echo_out':
      return 'Echo Out';
    case 'reverb_wash':
      return 'Reverb Bridge';
    case 'riser_drop':
      return 'Riser Drop';
    default:
      return 'Crossfade';
  }
}

export function formatMixHudSummary(plan: DjTransition): {
  label: string;
  bpmText: string | null;
  keyTransition: string | null;
} {
  const label = formatScenarioLabel(plan.kind);
  const bpmText = plan.bpm && plan.bpm > 0 ? `${Math.round(plan.bpm)} BPM` : null;
  const keyTransition =
    plan.outKey && plan.inKey
      ? `${plan.outKey} → ${plan.inKey}`
      : plan.inKey || plan.outKey || null;
  return { label, bpmText, keyTransition };
}

/**
 * Dynamically choreograph one of 4 Live DJ Set transition scenarios (or safe Equal-Power Crossfade):
 * 1. `eq_blend`: 3-Band EQ Sculpted Blend + downbeat Bass Swap (ΔBPM <= 6% & Camelot compatible)
 * 2. `echo_out`: Tempo-Synced Dub Echo Out (ΔBPM > 7% or distant key)
 * 3. `reverb_wash`: Ambient Reverb Bridge (Ballad / Acoustic / BPM < 92 or low energy)
 * 4. `riser_drop`: Filter Sweep + Subtle Bandpass Noise Riser (energy_B - energy_A >= 0.25)
 */
export function planDjTransition(
  outgoing: DjMetadata | undefined,
  incoming: DjMetadata | undefined,
  end: number,
  incomingStart: number,
  playbackRate: number,
  mode: DjUserMode,
  requestedSeconds: number,
): DjTransition {
  const cueOut = Math.min(end, outgoing?.best_cue_out_sec || outgoing?.cue_out || end);
  const cueIn = Math.max(incomingStart, incoming?.best_cue_in_sec ?? incoming?.cue_in ?? 0);
  const seconds = Math.max(1.5, Math.min(requestedSeconds, cueOut / playbackRate / 2));
  const outBpm = outgoing?.bpm || 0;
  const inBpm = incoming?.bpm || 0;
  const outKey = (outgoing?.camelot_key || '').trim().toUpperCase();
  const inKey = (incoming?.camelot_key || '').trim().toUpperCase();
  const harmonicCompatible = isCamelotCompatible(outKey, inKey);

  // Dotted-eighth echo delay: clamp(45 / BPM, 0.15, 0.75)
  const echoDelay = outBpm > 0
    ? Math.max(0.15, Math.min(0.75, 45 / (outBpm * playbackRate)))
    : 0.36;

  const fallback: DjTransition = {
    kind: 'crossfade',
    beatmatched: false,
    startAt: Math.max(0, cueOut - seconds * playbackRate),
    incomingAt: cueIn,
    seconds,
    swapAt: seconds / 2,
    rateRatio: 1,
    bpm: outBpm > 0 ? outBpm : null,
    echoDelay,
    outKey,
    inKey,
    harmonicCompatible,
    useRiser: false,
    label: 'Crossfade',
  };

  // Mandatory safety fallback: short tracks (< 45s) or explicit smooth crossfade
  if (mode === 'crossfade' || end < 45) return fallback;

  const period = outBpm > 0 ? 60 / outBpm : 0.5;
  const bar = period * 4;
  const grid = outgoing?.downbeats ?? [];
  const incomingAt = getDjCueIn(incoming, incomingStart);
  const outro = outgoing?.outro_start || fallback.startAt;

  const outEnergy = outgoing?.energy_level ?? meanEnergy(outgoing?.energy_profile ?? [], outro, outro + 6);
  const inEnergy = incoming?.energy_level ?? meanEnergy(incoming?.energy_profile ?? [], incomingAt, incomingAt + 6);
  const energyLift = inEnergy - outEnergy;

  // Compute effective tempo ratio (supporting half/double time) clamped to safe ±5% for iOS pitch clarity
  let rawRatio = 1;
  let bpmDiff = 1;
  if (outBpm > 0 && inBpm > 0) {
    const candidates = [outBpm / inBpm, outBpm / (inBpm * 2), outBpm / (inBpm * 0.5)];
    rawRatio = candidates.reduce((best, r) => (Math.abs(r - 1) < Math.abs(best - 1) ? r : best), 1);
    bpmDiff = Math.abs(rawRatio - 1);
  }
  const safeRateRatio = Math.max(0.95, Math.min(1.05, rawRatio));

  // Helper to compute phrase-aligned downbeat window when beatgrid is available
  const computeAlignedWindow = (targetSec: number) => {
    if (outBpm <= 0 || !grid.length) return null;
    const bars = Math.min(16, Math.max(2, Math.floor((targetSec * playbackRate) / bar)));
    const nominalStart = cueOut - bars * bar;
    const startAt = [...grid]
      .reverse()
      .find(
        time =>
          time >= Math.max(cueOut - Math.max(26, targetSec * playbackRate + bar), Math.min(outro, nominalStart - bar)) &&
          time + bars * bar <= cueOut + 0.12
      );
    if (startAt === undefined) return null;
    const midpoint = startAt + Math.floor(bars / 2) * bar;
    const swapBeat = grid.reduce(
      (nearest, time) => (time > startAt && Math.abs(time - midpoint) < Math.abs(nearest - midpoint) ? time : nearest),
      Infinity
    );
    return {
      startAt,
      seconds: (bars * bar) / playbackRate,
      swapAt: ((Number.isFinite(swapBeat) ? swapBeat : midpoint) - startAt) / playbackRate,
    };
  };

  // Determine active scenario
  let chosenKind: DjScenarioKind;
  let useRiser = false;

  if (mode === 'eq_blend') {
    chosenKind = 'eq_blend';
  } else if (mode === 'echo_out') {
    chosenKind = 'echo_out';
  } else if (mode === 'reverb_wash') {
    chosenKind = 'reverb_wash';
  } else {
    // mode === 'automix' (DJ Pro Auto Choreography)
    const isLowEnergyOrBallad =
      (outBpm > 0 && outBpm < 92) ||
      (inBpm > 0 && inBpm < 92) ||
      (outEnergy > 0 && outEnergy < 0.36 && inEnergy < 0.42);
    const isBigEnergyDrop = outEnergy > 0 && inEnergy > 0 && energyLift >= 0.25;
    const isBpmClose = outBpm > 0 && inBpm > 0 && bpmDiff <= 0.0605;
    const isBpmFar = outBpm > 0 && inBpm > 0 && bpmDiff > 0.07;

    if (isBigEnergyDrop) {
      chosenKind = 'riser_drop';
      useRiser = true;
    } else if (isLowEnergyOrBallad && !isBpmClose) {
      chosenKind = 'reverb_wash';
    } else if (isBpmClose && harmonicCompatible) {
      chosenKind = 'eq_blend';
    } else if (isBpmFar || !harmonicCompatible) {
      chosenKind = 'echo_out';
    } else if (isLowEnergyOrBallad) {
      chosenKind = 'reverb_wash';
    } else if (outBpm > 0 && inBpm > 0) {
      chosenKind = 'eq_blend';
    } else {
      return fallback;
    }
  }

  const canBeatmatch =
    (chosenKind === 'eq_blend' || chosenKind === 'riser_drop') &&
    outBpm > 0 &&
    inBpm > 0 &&
    bpmDiff <= 0.065;

  const aligned = canBeatmatch ? computeAlignedWindow(seconds) : null;
  if (chosenKind === 'reverb_wash') {
    const washDur = Math.max(3.0, Math.min(6.5, seconds));
    return {
      kind: 'reverb_wash',
      beatmatched: false,
      startAt: Math.max(0, cueOut - washDur * playbackRate),
      incomingAt,
      seconds: washDur,
      swapAt: washDur * 0.52,
      rateRatio: 1,
      bpm: outBpm > 0 ? outBpm : null,
      echoDelay,
      outKey,
      inKey,
      harmonicCompatible,
      useRiser: false,
      label: formatScenarioLabel('reverb_wash'),
    };
  }

  if (chosenKind === 'echo_out') {
    const echoDur = Math.max(2.6, Math.min(5.5, seconds));
    return {
      kind: 'echo_out',
      beatmatched: false,
      startAt: Math.max(0, cueOut - echoDur * playbackRate),
      incomingAt,
      seconds: echoDur,
      swapAt: echoDur * 0.45,
      rateRatio: 1,
      bpm: outBpm > 0 ? outBpm : null,
      echoDelay,
      outKey,
      inKey,
      harmonicCompatible,
      useRiser: false,
      label: formatScenarioLabel('echo_out'),
    };
  }

  if (aligned) {
    return {
      kind: chosenKind,
      beatmatched: true,
      startAt: aligned.startAt,
      incomingAt,
      seconds: aligned.seconds,
      swapAt: aligned.swapAt,
      rateRatio: safeRateRatio,
      bpm: outBpm,
      echoDelay,
      outKey,
      inKey,
      harmonicCompatible,
      useRiser: chosenKind === 'riser_drop' || useRiser,
      label: formatScenarioLabel(chosenKind),
    };
  }

  return {
    ...fallback,
    kind: chosenKind,
    beatmatched: false,
    incomingAt,
    useRiser: chosenKind === 'riser_drop' || useRiser,
    label: formatScenarioLabel(chosenKind),
  };
}

function timeToSwap(plan: DjTransition, duration: number): number {
  let lower = 0;
  let upper = 1;
  for (let i = 0; i < 16; i++) {
    const p = (lower + upper) / 2;
    const elapsed = duration * (p + (1 / plan.rateRatio - 1) * (p ** 3 - p ** 4 / 2));
    if (elapsed < plan.swapAt) lower = p;
    else upper = p;
  }
  return duration * (lower + upper) / 2;
}

export function preservePitch(deck: HTMLAudioElement): void {
  deck.preservesPitch = true;
  (deck as HTMLAudioElement & { webkitPreservesPitch?: boolean }).webkitPreservesPitch = true;
}

export function applyDjTempo(
  outDeck: HTMLAudioElement,
  inDeck: HTMLAudioElement,
  plan: DjTransition,
  progress: number,
  playbackRate: number,
): void {
  if (!plan.beatmatched || plan.bpm === null || Math.abs(plan.rateRatio - 1) < 0.002) return;
  const ease = progress * progress * (3 - 2 * progress);
  inDeck.playbackRate = playbackRate * (plan.rateRatio + (1 - plan.rateRatio) * ease);
  outDeck.playbackRate = inDeck.playbackRate / plan.rateRatio;
}

/**
 * Generates a smooth 2.2-second stereo Algorithmic Reverb Impulse Response in JS
 * (zero external audio asset required).
 */
export function createReverbImpulseResponse(ctx: AudioContext, durationSec = 2.2, decay = 2.8): AudioBuffer {
  const rate = ctx.sampleRate;
  const length = Math.max(1, Math.floor(rate * durationSec));
  const buffer = ctx.createBuffer(2, length, rate);
  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < length; i++) {
      const t = i / length;
      // Exponential decay with soft 18ms pre-swell and gentle high-frequency damping
      const attack = Math.min(1, i / (rate * 0.018));
      const env = attack * Math.pow(1 - t, decay);
      const white = Math.random() * 2 - 1;
      lp = lp * 0.62 + white * 0.38;
      data[i] = lp * env * 0.45;
    }
  }
  return buffer;
}

function replace(param: AudioParam, value: number, now: number): void {
  param.cancelScheduledValues(now);
  param.setValueAtTime(value, now);
}

export function resetDjDeck(deck: DjDeck, now: number): void {
  for (const param of [
    deck.low.gain,
    deck.mid.gain,
    deck.high.gain,
    deck.echoSend.gain,
    deck.echoWet.gain,
    deck.reverbSend.gain,
  ]) {
    replace(param, 0, now);
  }
  replace(deck.echoFeedback.gain, 0.42, now);
  replace(deck.highpass.frequency, 20, now);
  replace(deck.lowpass.frequency, 20000, now);
}

export function prepareDjDeck(incoming: DjDeck, plan: DjTransition, now: number): void {
  if (plan.kind === 'eq_blend' || plan.kind === 'riser_drop') {
    replace(incoming.low.gain, -18, now);
    replace(incoming.mid.gain, -8, now);
    replace(incoming.high.gain, -4, now);
  } else if (plan.kind === 'reverb_wash') {
    replace(incoming.low.gain, -10, now);
    replace(incoming.mid.gain, -4, now);
    replace(incoming.high.gain, 0, now);
  } else if (plan.kind === 'echo_out') {
    // Clean drop on Beat 1
    replace(incoming.low.gain, 0, now);
    replace(incoming.mid.gain, 0, now);
    replace(incoming.high.gain, 0, now);
  } else {
    replace(incoming.low.gain, 0, now);
    replace(incoming.mid.gain, 0, now);
    replace(incoming.high.gain, 0, now);
  }
}

export function scheduleDjMix(
  out: DjDeck,
  incoming: DjDeck,
  plan: DjTransition,
  now: number,
  duration: number,
): void {
  const safeDur = Math.max(0.8, duration);
  const end = now + safeDur;

  // Reset all sends before scheduling
  replace(out.echoSend.gain, 0, now);
  replace(out.echoWet.gain, 0, now);
  replace(out.reverbSend.gain, 0, now);
  replace(incoming.echoSend.gain, 0, now);
  replace(incoming.echoWet.gain, 0, now);
  replace(incoming.reverbSend.gain, 0, now);

  // -------------------------------------------------------------------------
  // Scenario 2: Tempo-Synced Dub Echo Out
  // -------------------------------------------------------------------------
  if (plan.kind === 'echo_out') {
    const dropPoint = now + safeDur * 0.42;
    const sweepStart = Math.max(now, dropPoint - plan.echoDelay * 2);

    replace(out.highpass.frequency, 20, now);
    out.highpass.frequency.setValueAtTime(20, sweepStart);
    out.highpass.frequency.exponentialRampToValueAtTime(420, dropPoint);

    replace(out.echoDelay.delayTime, Math.max(0.15, Math.min(0.75, plan.echoDelay)), now);
    replace(out.echoFeedback.gain, 0.48, now);
    replace(out.echoSend.gain, 0, now);
    replace(out.echoWet.gain, 0.36, now);

    // Open echo send right on the final phrase before drop, then cut dry Deck A cleanly
    out.echoSend.gain.setValueAtTime(0, sweepStart);
    out.echoSend.gain.linearRampToValueAtTime(0.65, dropPoint);
    out.echoSend.gain.linearRampToValueAtTime(0, Math.min(end, dropPoint + plan.echoDelay * 0.6));

    replace(out.gain.gain, 1, now);
    out.gain.gain.setValueAtTime(1, sweepStart);
    out.gain.gain.linearRampToValueAtTime(0.0001, Math.min(end, dropPoint + 0.18));

    // Tail out echo wet smoothly
    out.echoWet.gain.setValueAtTime(0.36, dropPoint);
    out.echoWet.gain.linearRampToValueAtTime(0, end);

    // Drop Deck B cleanly on Beat 1
    replace(incoming.low.gain, 0, now);
    replace(incoming.mid.gain, 0, now);
    replace(incoming.high.gain, 0, now);
    replace(incoming.lowpass.frequency, 20000, now);
    replace(incoming.gain.gain, 0.0001, now);
    incoming.gain.gain.setValueAtTime(0.0001, Math.max(now, dropPoint - 0.06));
    incoming.gain.gain.linearRampToValueAtTime(1, Math.min(end, dropPoint + 0.14));
    return;
  }

  // -------------------------------------------------------------------------
  // Scenario 3: Ambient Reverb Bridge (Ballad / Acoustic / Low Energy)
  // -------------------------------------------------------------------------
  if (plan.kind === 'reverb_wash') {
    const pivot = safeDur * 0.52;
    const swap = now + pivot;

    replace(out.gain.gain, 1, now);
    replace(incoming.gain.gain, 0.0001, now);
    for (let i = 1; i <= 64; i++) {
      const elapsed = (safeDur * i) / 64;
      const [outGain, inGain] = getDjMixGains(elapsed, safeDur, pivot, false);
      out.gain.gain.linearRampToValueAtTime(Math.max(0.0001, outGain), now + elapsed);
      incoming.gain.gain.linearRampToValueAtTime(Math.max(0.0001, inGain), now + elapsed);
    }

    // Swell Reverb Send + gentle warm Lowpass on outgoing tail
    replace(out.reverbSend.gain, 0, now);
    out.reverbSend.gain.linearRampToValueAtTime(0.55, swap);
    out.reverbSend.gain.linearRampToValueAtTime(0, end);

    replace(out.lowpass.frequency, 20000, now);
    out.lowpass.frequency.exponentialRampToValueAtTime(2400, swap + safeDur * 0.25);

    replace(incoming.low.gain, -10, now);
    incoming.low.gain.linearRampToValueAtTime(0, swap + safeDur * 0.2);
    replace(incoming.mid.gain, -4, now);
    incoming.mid.gain.linearRampToValueAtTime(0, swap);
    replace(incoming.high.gain, 0, now);
    return;
  }

  // -------------------------------------------------------------------------
  // Scenario 1 (`eq_blend`) & Scenario 4 (`riser_drop`) + `crossfade`
  // -------------------------------------------------------------------------
  const aligned = plan.beatmatched;
  const pivot = Math.max(
    safeDur * 0.35,
    Math.min(safeDur * 0.65, aligned ? timeToSwap(plan, safeDur) : safeDur * 0.5)
  );
  const p1End = now + safeDur * 0.35;
  const swap = now + pivot;
  const p2End = now + safeDur * 0.62;

  // Equal-Power cos/sin volume curve
  replace(out.gain.gain, 1, now);
  replace(incoming.gain.gain, 0.0001, now);
  for (let i = 1; i <= 64; i++) {
    const elapsed = (safeDur * i) / 64;
    const [outGain, inGain] = getDjMixGains(elapsed, safeDur, pivot, aligned);
    out.gain.gain.linearRampToValueAtTime(Math.max(0.0001, outGain), now + elapsed);
    incoming.gain.gain.linearRampToValueAtTime(Math.max(0.0001, inGain), now + elapsed);
  }

  if (plan.kind === 'crossfade') {
    replace(out.low.gain, 0, now);
    replace(out.mid.gain, 0, now);
    replace(out.high.gain, 0, now);
    replace(incoming.low.gain, 0, now);
    replace(incoming.mid.gain, 0, now);
    replace(incoming.high.gain, 0, now);
    return;
  }

  // Phase 1 (0-35%): Bring Deck B in with Low -18dB, Mid -8dB (anti vocal clash), High opening
  replace(incoming.low.gain, -18, now);
  replace(incoming.mid.gain, -8, now);
  replace(incoming.high.gain, -4, now);
  incoming.high.gain.linearRampToValueAtTime(0, p1End);

  // Phase 2 (35-60%): Balance Mids & execute tight Bass Swap on downbeat (`swap`)
  incoming.mid.gain.setValueAtTime(-8, p1End);
  incoming.mid.gain.linearRampToValueAtTime(0, p2End);

  const bassSwapWindow = Math.min(0.45, safeDur * 0.08);
  replace(out.low.gain, 0, now);
  out.low.gain.setValueAtTime(0, Math.max(now, swap - bassSwapWindow * 0.5));
  out.low.gain.linearRampToValueAtTime(-20, Math.min(end, swap + bassSwapWindow));

  incoming.low.gain.setValueAtTime(-18, Math.max(now, swap - bassSwapWindow * 0.5));
  incoming.low.gain.linearRampToValueAtTime(0, Math.min(end, swap + bassSwapWindow));

  // Phase 3 (60-100%): Carve outgoing Mid/High smoothly so no residual vocals clash
  replace(out.mid.gain, 0, now);
  out.mid.gain.setValueAtTime(0, p1End);
  out.mid.gain.linearRampToValueAtTime(-16, end);

  replace(out.high.gain, 0, now);
  out.high.gain.setValueAtTime(0, swap);
  out.high.gain.linearRampToValueAtTime(-10, end);

  // For Riser Drop: add gentle outgoing HP sweep leading into the drop
  if (plan.kind === 'riser_drop') {
    replace(out.highpass.frequency, 20, now);
    out.highpass.frequency.setValueAtTime(20, p1End);
    out.highpass.frequency.exponentialRampToValueAtTime(320, swap);
  }
}

export interface DecodedStemBundle {
  outroVocals: AudioBuffer;
  outroInst: AudioBuffer;
  introBeat: AudioBuffer;
  introVocals: AudioBuffer;
  introInst: AudioBuffer;
  outroStartSec: number;
  introStartSec: number;
}

export interface ActiveStemHandle {
  stop: () => void;
}

/**
 * Neural Stem DJ (Acapella-over-Beat + Vocal Clash Kill):
 * Synchronously starts AudioBufferSourceNodes for Deck A (outro_vocals + outro_inst)
 * and Deck B (intro_beat + intro_vocals + intro_inst) into the master limiter bus:
 * - Phase 1 (0-45%): Duck outro_inst while pushing intro_beat via Equal-Power curve
 *   so Track A's vocals ride cleanly over Track B's beat (intro_vocals stays muted).
 * - Phase 2 (45-80%): Right at Track B's phrase entry, fade out outro_vocals cleanly
 *   and bring up intro_vocals + intro_inst with zero vocal clash.
 * - Phase 3 (80-100%): Crossfade cleanly out of stem buffers as full Deck B takes over.
 */
export function scheduleNeuralStemMix(
  ctx: AudioContext,
  destination: AudioNode,
  bundle: DecodedStemBundle,
  outDeckTrimGain: number,
  inDeckTrimGain: number,
  outOffsetSec: number,
  durationSec: number,
  rateRatio: number,
): ActiveStemHandle {
  const now = ctx.currentTime;
  const safeDur = Math.max(2.0, Math.min(durationSec, bundle.introInst.duration - 0.15));
  const safeOutOffset = Math.max(0, Math.min(outOffsetSec, Math.max(0, bundle.outroInst.duration - 0.5)));

  const sources: AudioBufferSourceNode[] = [];
  const gains: GainNode[] = [];

  const spawn = (buffer: AudioBuffer, offset: number, playbackRate: number): GainNode => {
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.playbackRate.setValueAtTime(playbackRate, now);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, now);
    src.connect(g);
    g.connect(destination);
    src.start(now, Math.max(0, offset), safeDur + 0.25);
    sources.push(src);
    gains.push(g);
    return g;
  };

  const clampedRatio = Math.max(0.95, Math.min(1.05, rateRatio));
  const gOutVox = spawn(bundle.outroVocals, safeOutOffset, 1.0);
  const gOutInst = spawn(bundle.outroInst, safeOutOffset, 1.0);
  const gInBeat = spawn(bundle.introBeat, 0, clampedRatio);
  const gInVox = spawn(bundle.introVocals, 0, clampedRatio);
  const gInInst = spawn(bundle.introInst, 0, clampedRatio);

  // Smoothly return Track B stem playbackRate to 1.0x over the transition
  for (const src of sources.slice(2)) {
    src.playbackRate.setValueAtTime(clampedRatio, now);
    src.playbackRate.linearRampToValueAtTime(1.0, now + safeDur * 0.85);
  }

  const t1 = now + safeDur * 0.45;
  const t2 = now + safeDur * 0.78;
  const tEnd = now + safeDur;

  // Phase 1: Equal-Power swap outro_inst -> intro_beat while outro_vocals stays at full trim
  gOutInst.gain.setValueAtTime(outDeckTrimGain, now);
  gOutInst.gain.linearRampToValueAtTime(0.0001, t1);

  gOutVox.gain.setValueAtTime(outDeckTrimGain, now);
  gOutVox.gain.setValueAtTime(outDeckTrimGain, t1);
  // Phase 2: Cleanly drop outro_vocals right as intro_vocals enters (Vocal Clash Kill)
  gOutVox.gain.linearRampToValueAtTime(0.0001, t2);

  gInBeat.gain.setValueAtTime(0.0001, now);
  gInBeat.gain.linearRampToValueAtTime(inDeckTrimGain, t1);
  // Crossfade intro_beat -> full intro_inst in Phase 2 so "other" harmonics bloom in
  gInBeat.gain.setValueAtTime(inDeckTrimGain, t1);
  gInBeat.gain.linearRampToValueAtTime(0.0001, t2);

  gInInst.gain.setValueAtTime(0.0001, now);
  gInInst.gain.setValueAtTime(0.0001, t1);
  gInInst.gain.linearRampToValueAtTime(inDeckTrimGain, t2);
  gInInst.gain.setValueAtTime(inDeckTrimGain, tEnd - 0.12);
  gInInst.gain.linearRampToValueAtTime(0.0001, tEnd);

  gInVox.gain.setValueAtTime(0.0001, now);
  gInVox.gain.setValueAtTime(0.0001, t1 + safeDur * 0.08);
  gInVox.gain.linearRampToValueAtTime(inDeckTrimGain, t2);
  gInVox.gain.setValueAtTime(inDeckTrimGain, tEnd - 0.12);
  gInVox.gain.linearRampToValueAtTime(0.0001, tEnd);

  let stopped = false;
  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      const stopNow = ctx.currentTime;
      for (const g of gains) {
        try {
          g.gain.cancelScheduledValues(stopNow);
          g.gain.setValueAtTime(0, stopNow);
          g.disconnect();
        } catch {
          // ignore
        }
      }
      for (const src of sources) {
        try {
          src.stop();
          src.disconnect();
        } catch {
          // ignore
        }
      }
    },
  };
}
