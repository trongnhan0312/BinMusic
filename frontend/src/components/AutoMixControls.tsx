import { useEntitlement } from '../context/EntitlementContext';
import { usePlayer } from '../context/PlayerContext';
import { MIN_CROSSFADE_SECONDS, TRANSITION_MODES, isDjTransitionMode } from '../store/playerStore';

export function AutoMixControls() {
  const { canUseAutoMix, maxCrossfadeSeconds } = useEntitlement();
  const { transitionMode, setTransitionMode, crossfadeSeconds, setCrossfadeSeconds } = usePlayer();
  const minSeconds = Math.min(MIN_CROSSFADE_SECONDS, maxCrossfadeSeconds);
  const seconds = Math.min(crossfadeSeconds, maxCrossfadeSeconds);

  return (
    <div className="dj-controls">
      <div className="dj-mode-options" role="group" aria-label="Kiểu chuyển bài">
        {TRANSITION_MODES.map(({ key, label }) => (
          <button type="button" key={key} className="dj-mode-option"
            aria-pressed={transitionMode === key} onClick={() => setTransitionMode(key)}>
            {label}{isDjTransitionMode(key) && key !== 'automix' && !canUseAutoMix ? ' · Pro' : ''}
          </button>
        ))}
      </div>
      {transitionMode !== 'off' && (
        <label className="dj-duration">
          <span>Thời lượng chuyển <strong>{seconds} giây</strong></span>
          <input className="bin-range-slider" type="range" min={minSeconds} max={maxCrossfadeSeconds}
            value={seconds} step={1} disabled={minSeconds === maxCrossfadeSeconds}
            onChange={event => setCrossfadeSeconds(Number(event.target.value))} />
        </label>
      )}
    </div>
  );
}
