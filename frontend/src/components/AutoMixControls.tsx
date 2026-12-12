import type { CSSProperties } from 'react';
import { useEntitlement } from '../context/EntitlementContext';
import { usePlayer } from '../context/PlayerContext';
import { MIN_CROSSFADE_SECONDS, MAX_CROSSFADE_SECONDS } from '../store/playerStore';

export function AutoMixControls() {
  const { canUseAutoMix, maxCrossfadeSeconds } = useEntitlement();
  const { transitionMode, setTransitionMode, crossfadeSeconds, setCrossfadeSeconds } = usePlayer();
  const enabled = canUseAutoMix && transitionMode === 'automix';
  const maxSeconds = canUseAutoMix ? maxCrossfadeSeconds : MAX_CROSSFADE_SECONDS;
  const minSeconds = Math.min(MIN_CROSSFADE_SECONDS, maxSeconds);
  const seconds = Math.max(minSeconds, Math.min(crossfadeSeconds, maxSeconds));
  const progress = maxSeconds > minSeconds ? (seconds - minSeconds) / (maxSeconds - minSeconds) : 0;

  return (
    <div className="dj-controls">
      <div className="dj-toggle-row">
        <span>{canUseAutoMix ? 'AutoMix' : 'AutoMix (Pro)'}</span>
        <button type="button" role="switch" aria-label="AutoMix" aria-checked={enabled}
          className={`bin-toggle-switch ${enabled ? 'is-on' : ''}`}
          onClick={() => setTransitionMode(enabled ? 'off' : 'automix')}>
          <span className="bin-toggle-knob" />
        </button>
      </div>
      <label className="dj-duration">
        <span>Thời lượng chuyển <strong>{seconds} giây</strong></span>
        <input className="bin-range-slider" type="range" min={minSeconds} max={maxSeconds}
          aria-label="Thời lượng AutoMix" value={seconds} step={1}
          style={{ '--dj-duration-fill': `${progress * 100}%` } as CSSProperties}
          disabled={!canUseAutoMix || minSeconds === maxSeconds}
          onChange={event => setCrossfadeSeconds(Number(event.target.value))} />
      </label>
    </div>
  );
}
