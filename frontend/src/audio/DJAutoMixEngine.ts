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

export function getDjCueIn(incoming: DjMetadata | undefined, safeStart: number): number {
  const cue = Math.max(safeStart, incoming?.cue_in ?? 0);
  // A downbeat near the start lets the incoming intro breathe before the main handoff.
  return incoming?.downbeats.find(time => time >= cue && time <= cue + 8) ?? cue;
}

function smoothStep(value: number): number {
  const x = Math.min(1, Math.max(0, value));
  return x * x * (3 - 2 * x);
}

export function getDjMixGains(elapsed: number, duration: number, pivot: number, beatmatched: boolean) {
  const halfWindow = Math.min(beatmatched ? 7 : 2.75, duration * (beatmatched ? 0.38 : 0.32));
  const start = Math.max(0, pivot - halfWindow);
  const end = Math.min(duration, pivot + halfWindow);
  const bed = beatmatched ? 0.22 : 0.09;
  const phase = bed * smoothStep(elapsed / duration) +
    (1 - bed) * smoothStep((elapsed - start) / Math.max(0.01, end - start));
  return [
    Math.cos(phase * Math.PI / 2) ** 1.7,
    Math.sin(phase * Math.PI / 2) ** 1.7,
  ] as const;
}

export function planDjTransition(
  outgoing: DjMetadata | undefined,
  incoming: DjMetadata | undefined,
  end: number,
  incomingStart: number,
  playbackRate: number,
  mode: 'automix' | 'crossfade',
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
  const incomingAt = getDjCueIn(incoming, incomingStart);
  const outro = outgoing?.outro_start || fallback.startAt;
  const outEnergy = meanEnergy(outgoing?.energy_profile ?? [], outro, outro + 6);
  const inEnergy = meanEnergy(incoming?.energy_profile ?? [], incomingAt, incomingAt + 6);
  const energyChange = outEnergy > 0 && inEnergy > 0 && Math.min(outEnergy, inEnergy) < 0.55 * Math.max(outEnergy, inEnergy);
  const match = outBpm > 0 && inBpm > 0 && Math.abs(inBpm / outBpm - 1) <= 0.070001 &&
    !energyChange;

  if (match && incoming?.downbeats.includes(incomingAt)) {
    // Keep complete bars inside the chosen duration and the playable outro.
    const bars = Math.min(16, Math.floor(seconds * playbackRate / bar));
    const nominalStart = cueOut - bars * bar;
    const startAt = [...grid].reverse().find(time => time >= Math.max(cueOut - Math.max(24, seconds * playbackRate + bar), Math.min(outro, nominalStart - bar))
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
  if (!outBpm || !inBpm) return fallback;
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
  replace(incoming.low.gain, -22, now);
  replace(incoming.mid.gain, plan.kind === 'beatmatch' ? -9 : -13, now);
}

export function scheduleDjMix(
  out: DjDeck, incoming: DjDeck, plan: DjTransition, now: number, duration: number,
): void {
  const aligned = plan.kind === 'beatmatch';
  const pivot = Math.max(duration * 0.22, Math.min(duration * 0.74,
    aligned ? timeToSwap(plan, duration) : duration / 2));
  const swap = now + pivot;
  const end = now + duration;
  const lead = Math.min(aligned ? 1.25 : 0.8, pivot * 0.65);
  const settle = Math.min(aligned ? 1.6 : 1.1, (end - swap) * 0.78);

  // Keep the new track low in the intro and shorten the overlap when the beats differ.
  // Individual ramps can be cancelled mid-mix on Safari without overlapping curve events.
  replace(out.gain.gain, 1, now);
  replace(incoming.gain.gain, 0, now);
  for (let i = 1; i <= 64; i++) {
    const elapsed = duration * i / 64;
    const [outGain, inGain] = getDjMixGains(elapsed, duration, pivot, aligned);
    out.gain.gain.linearRampToValueAtTime(outGain, now + elapsed);
    incoming.gain.gain.linearRampToValueAtTime(inGain, now + elapsed);
  }

  // Pass the low end to the incoming deck as the outgoing deck starts to make room.
  replace(out.highpass.frequency, 20, now);
  out.highpass.frequency.setValueAtTime(20, swap - lead);
  out.highpass.frequency.exponentialRampToValueAtTime(160, swap + settle * 0.4);
  replace(incoming.low.gain, -22, now);
  incoming.low.gain.setValueAtTime(-22, swap - lead * 0.18);
  incoming.low.gain.linearRampToValueAtTime(0, swap + settle * 0.65);

  // Duck the incoming vocal band first, then lower the outgoing mids as the new track takes over.
  const vocalDuck = aligned ? -9 : -13;
  replace(incoming.mid.gain, vocalDuck, now);
  incoming.mid.gain.setValueAtTime(vocalDuck, swap - lead * 0.25);
  incoming.mid.gain.linearRampToValueAtTime(0, swap + settle);
  replace(out.mid.gain, 0, now);
  out.mid.gain.setValueAtTime(0, swap - lead);
  out.mid.gain.linearRampToValueAtTime(-15, swap + settle * 0.55);

  replace(out.high.gain, 0, now);
  out.high.gain.setValueAtTime(0, swap - lead * 0.5);
  out.high.gain.linearRampToValueAtTime(-7, swap + settle);

  if (plan.kind === 'filter') {
    const sweepStart = Math.max(now, swap - plan.echoDelay * 2);
    replace(out.lowpass.frequency, 20000, now);
    out.lowpass.frequency.setValueAtTime(20000, sweepStart);
    out.lowpass.frequency.exponentialRampToValueAtTime(1000, swap + settle);
    replace(incoming.lowpass.frequency, 5200, now);
    incoming.lowpass.frequency.setValueAtTime(5200, swap - lead);
    incoming.lowpass.frequency.exponentialRampToValueAtTime(20000, swap + settle);
    replace(out.echoDelay.delayTime, plan.echoDelay, now);
    replace(out.echoSend.gain, 0, now);
    replace(out.echoWet.gain, 0.15, now);
    out.echoSend.gain.setValueAtTime(0, sweepStart);
    out.echoSend.gain.linearRampToValueAtTime(0.25, swap);
    out.echoSend.gain.linearRampToValueAtTime(0, swap + settle);
    out.echoWet.gain.setValueAtTime(0.15, swap + settle);
    out.echoWet.gain.linearRampToValueAtTime(0, Math.min(end, swap + settle + plan.echoDelay * 2));
  }
}
