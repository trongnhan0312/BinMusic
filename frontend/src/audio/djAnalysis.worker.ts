import Essentia from 'essentia.js/dist/essentia.js-core.es.js';
import { EssentiaWASM } from 'essentia.js/dist/essentia-wasm.es.js';
import type { DjMetadata } from './DJAutoMixEngine';

const sampleRate = 44100;
const ready = new Promise<void>(resolve => {
  if (EssentiaWASM.calledRun) resolve();
  else EssentiaWASM.onRuntimeInitialized = resolve;
});

self.onmessage = async ({ data: samples }: MessageEvent<Float32Array>) => {
  try {
    await ready;
    const analyzer = new Essentia(EssentiaWASM);
    const values = analyzer.arrayToVector(samples);
    const energy: number[] = [];
    const bucket = sampleRate / 10;
    const threshold = 10 ** (-38 / 20);
    let cueIn = -1;
    let cueOut = samples.length / sampleRate;
    for (let start = 0; start < samples.length; start += bucket) {
      let power = 0;
      const end = Math.min(start + bucket, samples.length);
      for (let i = start; i < end; i++) power += samples[i] ** 2;
      const rms = Math.sqrt(power / (end - start));
      energy.push(rms);
      if (rms >= threshold) {
        if (cueIn < 0) cueIn = Math.max(0, (start - bucket) / sampleRate);
        cueOut = Math.min(samples.length, end + bucket) / sampleRate;
      }
    }
    const measured = analyzer.RhythmExtractor2013(values, 160, 'multifeature', 70);
    let beats: number[];
    try {
      beats = measured.ticks.size() > 0 ? Array.from(analyzer.vectorToArray(measured.ticks)) : [];
    } finally {
      values.delete();
      measured.ticks.delete();
      measured.estimates.delete();
      measured.bpmIntervals.delete();
    }

    const reliable = beats.length >= 12 && measured.confidence >= 1 && measured.bpm >= 70 && measured.bpm <= 160;
    const accents = [0, 0, 0, 0];
    const counts = [0, 0, 0, 0];
    beats.forEach((beat, index) => {
      const phase = index % 4;
      const at = Math.round(beat * 10);
      accents[phase] += Math.max(0, (energy[at] ?? 0) - (energy[at - 1] ?? 0));
      counts[phase]++;
    });
    const phase = accents.reduce((best, value, i) =>
      value / Math.max(1, counts[i]) > accents[best] / Math.max(1, counts[best]) ? i : best, 0);
    const peak = Math.max(0.01, ...energy);
    const profile = Array.from({ length: Math.ceil(energy.length / 10) }, (_, i) =>
      Math.max(...energy.slice(i * 10, i * 10 + 10)) / peak);
    const downbeats = reliable ? beats.filter((_, i) => i % 4 === phase) : [];
    const mean = (from: number, to: number) => {
      const samples = profile.slice(Math.max(0, from), Math.max(0, to));
      return samples.length ? samples.reduce((sum, power) => sum + power, 0) / samples.length : 0;
    };
    const boundary = (from: number, to: number, attack: boolean, preferred: number) => {
      let best = { time: 0, score: -Infinity };
      for (const time of downbeats) {
        if (time < from || time > to) continue;
        const second = Math.floor(time);
        const shift = mean(second, second + 4) - mean(second - 4, second);
        const score = (attack ? shift : -shift) - Math.abs(time - preferred) * 0.006;
        if (score > best.score) best = { time, score };
      }
      return best.time;
    };
    const result: DjMetadata = {
      bpm: reliable ? measured.bpm : 0,
      first_beat: beats[0] ?? 0,
      beats: reliable ? beats : [],
      downbeats,
      intro_end: boundary(5, Math.min(25, cueOut - 8), true, 8),
      outro_start: boundary(Math.max(5, cueOut - 45), cueOut - 20, false, cueOut - 22),
      energy_profile: profile,
      cue_in: Math.max(0, cueIn),
      cue_out: cueOut,
    };
    self.postMessage(result);
  } catch {
    self.postMessage(null);
  }
};
