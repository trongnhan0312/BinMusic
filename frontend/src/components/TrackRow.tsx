import React from 'react';
import { AudioLines, MoreHorizontal, Pause } from 'lucide-react';
import { prefetchTrackStreams } from '../services/api';
import { Track } from '../types/music';
import { formatTime, getThumbnailFallback } from '../utils/time';

interface TrackRowProps {
  track: Track;
  isCurrentTrack?: boolean;
  isPlaying?: boolean;
  onSelect: () => void;
  onMoreClick?: (e: React.MouseEvent) => void;
  trailing?: React.ReactNode;
}

export const TrackRow: React.FC<TrackRowProps> = React.memo(({
  track,
  isCurrentTrack = false,
  isPlaying = false,
  onSelect,
  onMoreClick,
  trailing,
}) => {
  const subtitle =
    track.duration > 0
      ? `${track.channelName} • ${formatTime(track.duration)}`
      : track.channelName;

  return (
    <div
      className="track-row lg-card-scroll"
      onMouseEnter={() => {
        if (
          track.videoID &&
          !track.videoID.startsWith('dz_track_') &&
          !track.videoID.startsWith('sp_') &&
          !track.needsResolve
        ) {
          prefetchTrackStreams([track.videoID], false).catch(() => {});
        }
      }}
      onClick={onSelect}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect();
        }
      }}
    >
      <img
        src={getThumbnailFallback(track.videoID, track.thumbnailURL, 'small')}
        alt={track.title}
        className={`track-thumb ${isCurrentTrack ? 'is-current' : ''}`}
        loading="lazy"
        decoding="async"
      />

      <div className="track-meta">
        <div className={`track-title ${isCurrentTrack ? 'is-current' : ''}`}>
          {track.title}
        </div>
        <div className="track-subtitle">
          {isCurrentTrack && (
            <span className="track-playing-icon">
              {isPlaying ? <AudioLines size={12} /> : <Pause size={11} />}
            </span>
          )}
          <span className="truncate">{subtitle}</span>
        </div>
      </div>

      {trailing}

      {onMoreClick && (
        <button
          type="button"
          className="icon-hit-btn"
          aria-label="Tùy chọn bài hát"
          onClick={(e) => {
            e.stopPropagation();
            onMoreClick(e);
          }}
        >
          <MoreHorizontal size={19} />
        </button>
      )}
    </div>
  );
});
