import type { CSSProperties } from 'react';
import { Volume2, VolumeX } from 'lucide-react';
import { usePlayerVolume } from '../context/PlayerContext';
import { isIOSHardwareVolumeLocked } from '../store/playerStore';

export function PlayerVolumeControl() {
  const { volume, setVolume } = usePlayerVolume();
  if (isIOSHardwareVolumeLocked()) return null;
  const percent = Math.round(volume * 100);
  const Icon = percent === 0 ? VolumeX : Volume2;

  return (
    <label className="player-volume">
      <Icon size={16} aria-hidden="true" />
      <input
        type="range"
        style={{ '--volume-fill': `${percent}%` } as CSSProperties}
        aria-label="Âm lượng"
        aria-valuetext={`${percent}%`}
        min={0}
        max={100}
        value={percent}
        onChange={event => setVolume(event.currentTarget.valueAsNumber / 100)}
      />
    </label>
  );
}
