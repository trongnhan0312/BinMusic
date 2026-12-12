export interface DjMetadata {
  bpm: number;
  first_beat: number;
  beats: number[];
  downbeats: number[];
  outro_start: number;
  intro_end: number;
  energy_profile: number[];
}

export interface DjTransition {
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
  outgoing: DjMetadata,
  incoming: DjMetadata,
  end: number,
  incomingStart: number,
  playbackRate: number,
): DjTransition | null {
  if (outgoing.bpm < 70 || outgoing.bpm > 160 || incoming.bpm < 70 || incoming.bpm > 160) return null;
  const period = 60 / outgoing.bpm;
  const startAt = outgoing.downbeats.find(time =>
    time >= Math.max(end - 45, outgoing.outro_start || end - 19) && time <= end - 7,
  );
  const incomingAt = incoming.downbeats.find(time =>
    time >= Math.max(incomingStart, incoming.intro_end || incoming.first_beat),
  );
  if (startAt === undefined || incomingAt === undefined) return null;
  const barSeconds = period * 4 / playbackRate;
  const availableBars = Math.floor((end - startAt - 0.15) / (period * 4));
  const bars = Math.min(availableBars, Math.floor(20 / barSeconds), 16, Math.max(8, Math.round(17 / barSeconds)));
  if (bars < 2) return null;
  let normalizedIncoming = incoming.bpm;
  const outEnergy = meanEnergy(outgoing.energy_profile, startAt, startAt + 8);
  const inEnergy = meanEnergy(incoming.energy_profile, incomingAt, incomingAt + 8);
  const similarEnergy = Math.min(outEnergy, inEnergy) >= 0.6 * Math.max(outEnergy, inEnergy) && outEnergy > 0;
  if (similarEnergy) {
    for (const candidate of [incoming.bpm / 2, incoming.bpm * 2]) {
      if (Math.abs(candidate / outgoing.bpm - 1) <= 0.08) normalizedIncoming = candidate;
    }
  }
  const match = Math.abs(normalizedIncoming / outgoing.bpm - 1) <= 0.18;
  const quantizedSeconds = bars * barSeconds;
  const midpoint = startAt + Math.max(1, Math.floor(bars / 2)) * period * 4;
  const swapBeat = outgoing.downbeats.filter(time => time > startAt && time < end - 0.15).reduce(
    (nearest, time) => Math.abs(time - midpoint) < Math.abs(nearest - midpoint) ? time : nearest,
    Infinity,
  );
  return {
    startAt,
    incomingAt,
    seconds: match ? quantizedSeconds : Math.min(8, quantizedSeconds),
    swapAt: ((Number.isFinite(swapBeat) ? swapBeat : midpoint) - startAt) / playbackRate,
    rateRatio: match ? outgoing.bpm / normalizedIncoming : 1,
    bpm: match ? outgoing.bpm : null,
    echoDelay: Math.max(0.12, Math.min(0.85, period / playbackRate)),
  };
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
}

export function prepareDjDeck(incoming: DjDeck, plan: DjTransition, now: number): void {
  replace(incoming.low.gain, plan.bpm === null ? 0 : -24, now);
}

export function scheduleDjMix(
  out: DjDeck, incoming: DjDeck, plan: DjTransition, now: number, duration: number,
): void {
  const outVolume = new Float32Array(64);
  const inVolume = new Float32Array(64);
  const aligned = plan.bpm !== null;
  const swap = now + Math.max(0, Math.min(duration - 0.15, aligned ? timeToSwap(plan, duration) : duration * 0.42));
  const end = now + duration;
  for (let i = 0; i < outVolume.length; i++) {
    const p = i / (outVolume.length - 1);
    outVolume[i] = Math.cos(p * Math.PI / 2);
    inVolume[i] = Math.sin(p * Math.PI / 2);
  }
  out.gain.gain.cancelScheduledValues(now);
  incoming.gain.gain.cancelScheduledValues(now);
  out.gain.gain.setValueCurveAtTime(outVolume, now, duration);
  incoming.gain.gain.setValueCurveAtTime(inVolume, now, duration);

  replace(out.low.gain, 0, now);
  out.low.gain.setValueAtTime(0, swap);
  out.low.gain.linearRampToValueAtTime(-24, swap + 0.15);
  replace(incoming.low.gain, aligned ? -24 : -12, now);
  incoming.low.gain.setValueAtTime(aligned ? -24 : -12, swap);
  incoming.low.gain.linearRampToValueAtTime(0, swap + 0.15);
  for (const band of [out.mid, out.high]) {
    replace(band.gain, 0, now);
    band.gain.setValueAtTime(0, swap);
    band.gain.linearRampToValueAtTime(-24, end);
  }
  if (!aligned) {
    replace(out.echoDelay.delayTime, plan.echoDelay, now);
    replace(out.echoSend.gain, 0, now);
    replace(out.echoWet.gain, 0.32, now);
    out.echoSend.gain.linearRampToValueAtTime(0.6, swap);
    out.echoSend.gain.linearRampToValueAtTime(0, end);
    out.echoWet.gain.linearRampToValueAtTime(0, end);
  }
}
