import React from 'react';
import { ArrowDown, ArrowUp, Infinity as InfinityIcon, Loader2, Trash2, X } from 'lucide-react';
import { usePlayer } from '../context/PlayerContext';
import { TrackRow } from './TrackRow';

interface QueueDrawerProps {
  isOpen: boolean;
  onClose: () => void;
}

export const QueueDrawer: React.FC<QueueDrawerProps> = ({ isOpen, onClose }) => {
  const {
    queue,
    currentIndex,
    isPlaying,
    isAutoplayEnabled,
    isRadioMode,
    isFetchingRadio,
    selectTrackAt,
    moveQueueItem,
    removeQueueItem,
    stopAndClear,
    setAutoplayEnabled,
  } = usePlayer();

  if (!isOpen) return null;

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet-panel sheet-tall" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grabber" />
        <div className="sheet-header">
          <button
            type="button"
            className="text-btn danger-text"
            disabled={queue.length === 0}
            onClick={stopAndClear}
          >
            Xóa hết
          </button>
          <h3>Hàng chờ ({queue.length})</h3>
          <button type="button" className="text-btn accent-text" onClick={onClose}>
            Xong
          </button>
        </div>

        <div className="sheet-body">
          <div className="card-block autoplay-row">
            <div className="autoplay-label">
              <InfinityIcon size={18} className="accent-text" />
              <div>
                <div className="row-main-text">Tự động phát nhạc liên quan</div>
                <div className="row-sub-text">Tự nối thêm bài cùng gu khi sắp hết hàng chờ</div>
              </div>
            </div>
            <label className="switch">
              <input
                type="checkbox"
                checked={isAutoplayEnabled}
                onChange={(e) => setAutoplayEnabled(e.target.checked)}
              />
              <span className="switch-slider" />
            </label>
          </div>

          <div className="section-label-row">
            <span>{isRadioMode ? 'Đang phát & Gợi ý tiếp theo' : 'Danh sách chờ phát'}</span>
            {isFetchingRadio && (
              <span className="inline-status">
                <Loader2 size={13} className="spin" /> Đang gợi ý...
              </span>
            )}
          </div>

          {queue.length === 0 ? (
            <div className="empty-state">
              <p>Hàng chờ trống. Chọn một bài hát để bắt đầu phát nhạc.</p>
            </div>
          ) : (
            <div className="queue-list">
              {queue.map((track, idx) => (
                <TrackRow
                  key={track.uid ?? `${track.videoID}-${idx}`}
                  track={track}
                  isCurrentTrack={idx === currentIndex}
                  isPlaying={isPlaying}
                  onSelect={() => selectTrackAt(idx)}
                  trailing={
                    <div className="queue-item-actions" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        className="icon-hit-btn-sm"
                        disabled={idx === 0}
                        onClick={() => moveQueueItem(idx, idx - 1)}
                        aria-label="Lên"
                      >
                        <ArrowUp size={15} />
                      </button>
                      <button
                        type="button"
                        className="icon-hit-btn-sm"
                        disabled={idx === queue.length - 1}
                        onClick={() => moveQueueItem(idx, idx + 1)}
                        aria-label="Xuống"
                      >
                        <ArrowDown size={15} />
                      </button>
                      <button
                        type="button"
                        className="icon-hit-btn-sm danger-text"
                        onClick={() => removeQueueItem(idx)}
                        aria-label="Xóa khỏi hàng chờ"
                      >
                        {idx === currentIndex ? <X size={15} /> : <Trash2 size={15} />}
                      </button>
                    </div>
                  }
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
