declare module 'essentia.js/dist/essentia-wasm.es.js' {
  export const EssentiaWASM: { calledRun?: boolean; onRuntimeInitialized?: () => void };
}

declare module 'essentia.js/dist/essentia.js-core.es.js' {
  interface FloatVector { delete(): void; size(): number }
  export default class Essentia {
    constructor(wasm: unknown);
    arrayToVector(values: Float32Array): FloatVector;
    vectorToArray(values: FloatVector): Float32Array;
    RhythmExtractor2013(values: FloatVector, max: number, method: string, min: number): {
      bpm: number;
      confidence: number;
      ticks: FloatVector;
      estimates: FloatVector;
      bpmIntervals: FloatVector;
    };
  }
}
