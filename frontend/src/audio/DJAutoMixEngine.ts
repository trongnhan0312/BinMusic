import type { TransitionMode } from '../store/playerStore';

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
}

export interface DjTransition {
  kind: 'beatmatch' | 'filter' | 'crossfade';
  startAt: number;
  incomingAt: number;
  seconds: number;
  swapAt: number;
  rateRatio: number;
  bpm: number | null;
  echoDelay: number;
}

export interface DjDeck {
  gain: GainNode;
  highpass: BiquadFilterNode;
  lowpass: BiquadFilterNode;
  low: BiquadFilterNode;
  mid: BiquadFilterNode;
  high: BiquadFilterNode;
  echoSend: GainNode;
  echoWet: GainNode;
  echoDelay: DelayNode;
}

function meanEnergy(profile: number[], start: number, end: number): number {
  const slice = profile.slice(Math.floor(start), Math.ceil(end));
  return slice.length ? slice.reduce((sum, n) => sum + n, 0) / slice.length : 0;
}

export function planDjTransition(
  outgoing: DjMetadata | undefined,
  incoming: DjMetadata | undefined,
  end: number,
  incomingStart: number,
  playbackRate: number,
  mode: Exclude<TransitionMode, 'off'>,
  requestedSeconds: number,
): DjTransition {
  const cueOut = Math.min(end, outgoing?.cue_out || end);
  const cueIn = Math.max(incomingStart, incoming?.cue_in ?? 0);
  const seconds = Math.min(requestedSeconds, cueOut / playbackRate / 2);
  const fallback: DjTransition = {
    kind: 'crossfade', startAt: cueOut - seconds * playbackRate, incomingAt: cueIn,
    seconds, swapAt: seconds / 2, rateRatio: 1, bpm: null, echoDelay: 0.35,
  };
  if (mode === 'crossfade') return fallback;

  const outBpm = outgoing?.bpm || 0;
  const inBpm = incoming?.bpm || 0;
  const period = outBpm > 0 ? 60 / outBpm : 0.5;
  const bar = period * 4;
  const grid = outgoing?.downbeats ?? [];
  const intro = Math.max(cueIn, incoming?.intro_end || incoming?.first_beat || 0);
  const incomingAt = incoming?.downbeats.find(time => time >= intro) ?? intro;
  const outro = outgoing?.outro_start || fallback.startAt;
  const outEnergy = meanEnergy(outgoing?.energy_profile ?? [], outro, outro + 6);
  const inEnergy = meanEnergy(incoming?.energy_profile ?? [], incomingAt, incomingAt + 6);
  const energyChange = outEnergy > 0 && inEnergy > 0 && Math.min(outEnergy, inEnergy) < 0.55 * Math.max(outEnergy, inEnergy);
  const match = outBpm > 0 && inBpm > 0 && Math.abs(inBpm / outBpm - 1) <= 0.070001 &&
    (mode === 'beatmatch' || !energyChange);

  if (match && mode !== 'filter' && incoming?.downbeats.includes(incomingAt)) {
    // Keep complete bars inside the chosen duration and the playable outro.
    const maxBars = Math.min(16, Math.floor(seconds * playbackRate / bar));
    const bars = maxBars >= 16 ? 16 : maxBars >= 8 ? 8 : maxBars;
    const nominalStart = cueOut - bars * bar;
    const startAt = [...grid].reverse().find(time => time >= Math.max(cueOut - 24, Math.min(outro, nominalStart - bar))
      && time + bars * bar <= cueOut + 0.08);
    if (bars >= 2 && startAt !== undefined) {
      const midpoint = startAt + Math.floor(bars / 2) * bar;
      const swapBeat = grid.reduce((nearest, time) => time > startAt &&
        Math.abs(time - midpoint) < Math.abs(nearest - midpoint) ? time : nearest, Infinity);
      return {
        kind: 'beatmatch', startAt, incomingAt, bpm: outBpm,
        seconds: bars * bar / playbackRate, rateRatio: outBpm / inBpm,
        swapAt: ((Number.isFinite(swapBeat) ? swapBeat : midpoint) - startAt) / playbackRate,
        echoDelay: period / playbackRate,
      };
    }
  }
  if (mode !== 'filter' && (!outBpm || !inBpm)) return fallback;
  return { ...fallback, kind: 'filter', incomingAt, echoDelay: period / playbackRate };
}

function timeToSwap(plan: DjTransition, duration: number): number {
  // Invert the integrated smoothstep tempo ramp to reach the outgoing downbeat.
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
  outDeck: HTMLAudioElement, inDeck: HTMLAudioElement, plan: DjTransition,
  progress: number, playbackRate: number,
): void {
  if (plan.bpm === null) return;
  const ease = progress * progress * (3 - 2 * progress);
  inDeck.playbackRate = playbackRate * (plan.rateRatio + (1 - plan.rateRatio) * ease);
  outDeck.playbackRate = inDeck.playbackRate / plan.rateRatio;
}

function replace(param: AudioParam, value: number, now: number): void {
  param.cancelScheduledValues(now);
  param.setValueAtTime(value, now);
}

export function resetDjDeck(deck: DjDeck, now: number): void {
  for (const param of [deck.low.gain, deck.mid.gain, deck.high.gain, deck.echoSend.gain, deck.echoWet.gain]) {
    replace(param, 0, now);
  }
  replace(deck.highpass.frequency, 20, now);
  replace(deck.lowpass.frequency, 20000, now);
}

export function prepareDjDeck(incoming: DjDeck, plan: DjTransition, now: number): void {
  replace(incoming.low.gain, plan.bpm === null ? 0 : -24, now);
}

export function scheduleDjMix(
  out: DjDeck, incoming: DjDeck, plan: DjTransition, now: number, duration: number,
): void {
  const aligned = plan.kind === 'beatmatch';
  const swap = now + Math.max(0, Math.min(duration - 0.15, aligned ? timeToSwap(plan, duration) : duration * 0.42));
  const end = now + duration;
  // Individual ramps can be cancelled mid-mix on Safari without overlapping curve events.
  replace(out.gain.gain, 1, now);
  replace(incoming.gain.gain, 0, now);
  for (let i = 1; i <= 48; i++) {
    const progress = i / 48;
    const at = now + duration * progress;
    out.gain.gain.linearRampToValueAtTime(Math.cos(progress * Math.PI / 2), at);
    incoming.gain.gain.linearRampToValueAtTime(Math.sin(progress * Math.PI / 2), at);
  }

  if (plan.kind === 'crossfade') return;
  if (plan.kind === 'filter') {
    const sweepStart = Math.max(now, end - plan.echoDelay * 4);
    replace(out.lowpass.frequency, 20000, now);
    out.lowpass.frequency.setValueAtTime(20000, sweepStart);
    out.lowpass.frequency.exponentialRampToValueAtTime(850, end);
    replace(incoming.lowpass.frequency, 4800, now);
    incoming.lowpass.frequency.exponentialRampToValueAtTime(20000, now + duration * 0.55);
    replace(out.echoDelay.delayTime, plan.echoDelay, now);
    replace(out.echoSend.gain, 0, now);
    replace(out.echoWet.gain, 0.34, now);
    out.echoSend.gain.setValueAtTime(0, sweepStart);
    out.echoSend.gain.linearRampToValueAtTime(0.65, end - 0.16);
    out.echoSend.gain.linearRampToValueAtTime(0, end);
    return;
  }

  replace(out.highpass.frequency, 20, now);
  out.highpass.frequency.setValueAtTime(20, swap);
  out.highpass.frequency.exponentialRampToValueAtTime(150, swap + 0.15);
  replace(incoming.low.gain, -24, now);
  incoming.low.gain.setValueAtTime(-24, swap);
  incoming.low.gain.linearRampToValueAtTime(0, swap + 0.15);
  for (const band of [out.mid, out.high]) {
    replace(band.gain, 0, now);
    band.gain.setValueAtTime(0, swap);
    band.gain.linearRampToValueAtTime(-24, end);
  }
}
