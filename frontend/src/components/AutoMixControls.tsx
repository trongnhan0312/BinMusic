import type { CSSProperties } from 'react';
import { useEntitlement } from '../context/EntitlementContext';
import { usePlayer } from '../context/PlayerContext';
import { MAX_CROSSFADE_SECONDS, MIN_CROSSFADE_SECONDS } from '../store/playerStore';

export function AutoMixControls() {
  const { canUseAutoMix, maxCrossfadeSeconds } = useEntitlement();
  const {
    transitionMode,
    setTransitionMode,
    stemServerStatus,
    crossfadeSeconds,
    setCrossfadeSeconds,
  } = usePlayer();

  const enabled = canUseAutoMix && transitionMode !== 'off';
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
        <span>{canUseAutoMix ? 'AutoMix DJ Pro' : 'AutoMix DJ Pro (Pro)'}</span>
        <button
          type="button"
          role="switch"
          aria-label="AutoMix DJ Pro"
          aria-checked={enabled}
          className={`bin-toggle-switch ${enabled ? 'is-on' : ''}`}
          onClick={() => setTransitionMode(enabled ? 'off' : 'automix')}
        >
          <span className="bin-toggle-knob" />
        </button>
      </div>

      {enabled && (
        <div className="dj-pro-features" aria-label="Tính năng DJ Pro đang bật">
          <div className="dj-pro-feature-row">
            <span>Hòa âm Camelot (Tự sắp xếp hàng chờ)</span>
            <span className="dj-stem-status is-ready">Tự động</span>
          </div>
          <div className="dj-pro-feature-row">
            <span>Neural Stem DJ (Acapella-over-Beat)</span>
            <span className={`dj-stem-status ${stemAvailable ? 'is-ready' : ''}`}>
              {stemStatusText}
            </span>
          </div>
        </div>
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
