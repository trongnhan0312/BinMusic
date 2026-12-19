import type { CSSProperties } from 'react';
import { useEntitlement } from '../context/EntitlementContext';
import { usePlayer } from '../context/PlayerContext';
import {
  MAX_CROSSFADE_SECONDS,
  MIN_CROSSFADE_SECONDS,
  TransitionMode,
} from '../store/playerStore';

const MODE_OPTIONS: Array<{ value: TransitionMode; label: string }> = [
  { value: 'automix', label: 'DJ Pro (Tự phối)' },
  { value: 'eq_blend', label: 'EQ Blend' },
  { value: 'echo_out', label: 'Echo Out' },
  { value: 'reverb_wash', label: 'Reverb Bridge' },
  { value: 'crossfade', label: 'Crossfade mượt' },
  { value: 'off', label: 'Tắt' },
];

export function AutoMixControls() {
  const { canUseAutoMix, maxCrossfadeSeconds } = useEntitlement();
  const {
    transitionMode,
    setTransitionMode,
    harmonicOrderEnabled,
    setHarmonicOrderEnabled,
    neuralStemEnabled,
    setNeuralStemEnabled,
    stemServerStatus,
    crossfadeSeconds,
    setCrossfadeSeconds,
  } = usePlayer();

  const activeMode: TransitionMode = canUseAutoMix ? transitionMode : 'off';
  const enabled = canUseAutoMix && activeMode !== 'off';
  const maxSeconds = canUseAutoMix ? maxCrossfadeSeconds : MAX_CROSSFADE_SECONDS;
  const minSeconds = Math.min(MIN_CROSSFADE_SECONDS, maxSeconds);
  const seconds = Math.max(minSeconds, Math.min(crossfadeSeconds, maxSeconds));
  const progress = maxSeconds > minSeconds ? (seconds - minSeconds) / (maxSeconds - minSeconds) : 0;

  const stemAvailable = Boolean(stemServerStatus?.available);
  const stemStatusText = stemServerStatus === null
    ? 'Đang kiểm tra M4 Pro...'
    : stemAvailable
      ? 'Sẵn sàng trên M4 Pro'
      : stemServerStatus.reason || 'Chưa cài demucs-mlx';

  return (
    <div className="dj-controls">
      <div className="dj-toggle-row">
        <span>{canUseAutoMix ? 'Live DJ AutoMix' : 'Live DJ AutoMix (Pro)'}</span>
        <button
          type="button"
          role="switch"
          aria-label="AutoMix"
          aria-checked={enabled}
          className={`bin-toggle-switch ${enabled ? 'is-on' : ''}`}
          onClick={() => setTransitionMode(enabled ? 'off' : 'automix')}
        >
          <span className="bin-toggle-knob" />
        </button>
      </div>

      <div className="dj-mode-grid" role="radiogroup" aria-label="Chế độ chuyển bài DJ">
        {MODE_OPTIONS.map((opt) => {
          const isSelected = activeMode === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={isSelected}
              className={`dj-mode-chip ${isSelected ? 'is-active' : ''}`}
              onClick={() => setTransitionMode(opt.value)}
            >
              {opt.label}
            </button>
          );
        })}
      </div>

      {enabled && (
        <>
          <div className="dj-toggle-row dj-sub-toggle">
            <div className="dj-toggle-meta">
              <span>Sắp xếp bài kế tiếp theo Hòa âm (Camelot)</span>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="Sắp xếp theo Hòa âm Camelot"
              aria-checked={harmonicOrderEnabled}
              className={`bin-toggle-switch ${harmonicOrderEnabled ? 'is-on' : ''}`}
              onClick={() => setHarmonicOrderEnabled(!harmonicOrderEnabled)}
            >
              <span className="bin-toggle-knob" />
            </button>
          </div>

          <div className="dj-toggle-row dj-sub-toggle">
            <div className="dj-toggle-meta">
              <span>Neural Stem DJ (Acapella-over-Beat · M4 Pro)</span>
              <span className={`dj-stem-status ${stemAvailable ? 'is-ready' : ''}`}>
                {stemStatusText}
              </span>
            </div>
            <button
              type="button"
              role="switch"
              aria-label="Neural Stem DJ"
              aria-checked={neuralStemEnabled && stemAvailable}
              disabled={!stemAvailable}
              className={`bin-toggle-switch ${neuralStemEnabled && stemAvailable ? 'is-on' : ''}`}
              onClick={() => setNeuralStemEnabled(!neuralStemEnabled)}
            >
              <span className="bin-toggle-knob" />
            </button>
          </div>
        </>
      )}

      <label className="dj-duration">
        <span>
          Thời lượng chuyển <strong>{seconds} giây</strong>
        </span>
        <input
          className="bin-range-slider"
          type="range"
          min={minSeconds}
          max={maxSeconds}
          aria-label="Thời lượng AutoMix"
          value={seconds}
          step={1}
          style={{ '--dj-duration-fill': `${progress * 100}%` } as CSSProperties}
          disabled={!canUseAutoMix || !enabled || minSeconds === maxSeconds}
          onChange={(event) => setCrossfadeSeconds(Number(event.target.value))}
        />
      </label>
    </div>
  );
}
