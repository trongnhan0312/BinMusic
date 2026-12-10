import React from 'react';
import { Loader2, Pause, Play, SkipForward } from 'lucide-react';
import { usePlayer, usePlayerProgress } from '../context/PlayerContext';
import { getThumbnailFallback } from '../utils/time';

interface MiniPlayerBarProps {
  onOpenFullPlayer: () => void;
}

const MiniProgressBar: React.FC<{ fallbackDuration: number }> = React.memo(({ fallbackDuration }) => {
  const { currentTime, duration } = usePlayerProgress();
  const effDuration = duration > 0 ? duration : fallbackDuration;
  const progressPct =
    effDuration > 0 ? Math.min(100, Math.max(0, (currentTime / effDuration) * 100)) : 0;

  return (
    <div className="mini-progress-track">
      <div className="mini-progress-fill" style={{ width: `${progressPct}%` }} />
    </div>
  );
});

export const MiniPlayerBar: React.FC<MiniPlayerBarProps> = React.memo(({ onOpenFullPlayer }) => {
  const {
    currentTrack,
    isPlaying,
    isLoading,
    isBuffering,
    togglePlayPause,
    nextTrack,
  } = usePlayer();

  if (!currentTrack) return null;

  return (
    <div
      className="mini-player"
      onClick={onOpenFullPlayer}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onOpenFullPlayer();
      }}
    >
      <div className="mini-player-inner">
        <img
          src={getThumbnailFallback(currentTrack.videoID, currentTrack.thumbnailURL)}
          alt={currentTrack.title}
          className="mini-player-thumb"
        />

        <div className="mini-player-info">
          <div className="mini-player-title">{currentTrack.title}</div>
          <div className="mini-player-artist">{currentTrack.channelName}</div>
        </div>

        <div className="mini-player-controls">
          <button
            type="button"
            className="mini-ctrl-btn"
            aria-label={isPlaying ? 'Tạm dừng' : 'Phát'}
            onClick={(e) => {
              e.stopPropagation();
              togglePlayPause();
            }}
          >
            {isLoading || isBuffering ? (
              <Loader2 size={20} className="spin accent-text" />
            ) : isPlaying ? (
              <Pause size={20} fill="currentColor" />
            ) : (
              <Play size={20} fill="currentColor" />
            )}
          </button>

          <button
            type="button"
            className="mini-ctrl-btn"
            aria-label="Bài tiếp theo"
            onClick={(e) => {
              e.stopPropagation();
              nextTrack(true);
            }}
          >
            <SkipForward size={19} fill="currentColor" />
          </button>
        </div>
      </div>

      <MiniProgressBar fallbackDuration={currentTrack.duration} />
    </div>
  );
});
