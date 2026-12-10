import React, { useRef } from 'react';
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
    isPlayingAd,
    currentAd,
    togglePlayPause,
    nextTrack,
    previousTrack,
  } = usePlayer();

  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const swipedRef = useRef(false);

  if (!currentTrack) return null;

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (isPlayingAd) return;
    const t = e.touches[0];
    if (!t) return;
    touchStartRef.current = { x: t.clientX, y: t.clientY };
    swipedRef.current = false;
  };

  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    const start = touchStartRef.current;
    touchStartRef.current = null;
    if (isPlayingAd || !start) return;
    const t = e.changedTouches[0];
    if (!t) return;
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.3) {
      swipedRef.current = true;
      if (dx < 0) {
        nextTrack(true);
      } else {
        previousTrack();
      }
      window.setTimeout(() => {
        swipedRef.current = false;
      }, 260);
    }
  };

  const displayCover =
    isPlayingAd && currentAd
      ? currentAd.cover
      : getThumbnailFallback(currentTrack.videoID, currentTrack.thumbnailURL, 'small');
  const displayTitle = isPlayingAd && currentAd ? currentAd.title : currentTrack.title;
  const displayArtist = isPlayingAd && currentAd ? currentAd.subtitle : currentTrack.channelName;

  return (
    <div
      className="mini-player"
      onTouchStart={handleTouchStart}
      onTouchEnd={handleTouchEnd}
      onClick={() => {
        if (swipedRef.current) return;
        onOpenFullPlayer();
      }}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter') onOpenFullPlayer();
      }}
    >
      <div className="mini-player-inner">
        <img
          src={displayCover}
          alt={displayTitle}
          className="mini-player-thumb"
          decoding="async"
        />

        <div className="mini-player-info">
          <div className="mini-player-title">{displayTitle}</div>
          <div className="mini-player-artist">{displayArtist}</div>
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
            disabled={isPlayingAd}
            onClick={(e) => {
              e.stopPropagation();
              nextTrack(true);
            }}
          >
            <SkipForward size={19} fill="currentColor" />
          </button>
        </div>
      </div>

      <MiniProgressBar fallbackDuration={isPlayingAd ? 0 : currentTrack.duration} />
    </div>
  );
});
