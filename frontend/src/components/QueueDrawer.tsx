import React, { useRef, useState } from 'react';
import { GripVertical, Loader2, Trash2, X } from 'lucide-react';
import { usePlayer } from '../context/PlayerContext';
import { TrackRow } from './TrackRow';

interface QueueDrawerProps {
  isOpen: boolean;
  onClose: () => void;
}

export const QueueDrawer: React.FC<QueueDrawerProps> = React.memo(({ isOpen, onClose }) => {
  const {
    queue,
    currentIndex,
    isPlaying,
    isRadioMode,
    isFetchingRadio,
    selectTrackAt,
    moveQueueItem,
    removeQueueItem,
    stopAndClear,
  } = usePlayer();

  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const [isTouchDragging, setIsTouchDragging] = useState(false);

  const itemRefs = useRef<Array<HTMLDivElement | null>>([]);
  const touchDragFromRef = useRef<number | null>(null);
  const touchDragOverRef = useRef<number | null>(null);

  if (!isOpen) return null;

  const resetDragState = () => {
    setDragIndex(null);
    setDragOverIndex(null);
    setIsTouchDragging(false);
    touchDragFromRef.current = null;
    touchDragOverRef.current = null;
  };

  // HTML5 Desktop Drag-and-Drop
  const handleDragStart = (e: React.DragEvent<HTMLDivElement>, idx: number) => {
    setDragIndex(idx);
    setDragOverIndex(idx);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(idx));
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>, idx: number) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (dragOverIndex !== idx) {
      setDragOverIndex(idx);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>, idx: number) => {
    e.preventDefault();
    if (dragIndex !== null && dragIndex !== idx) {
      moveQueueItem(dragIndex, idx);
    }
    resetDragState();
  };

  // Pointer / Touch Drag-and-Drop (iPhone, iPad, Car screens & Desktop grip)
  const findTargetIndexAtY = (clientY: number): number | null => {
    for (let i = 0; i < queue.length; i++) {
      const el = itemRefs.current[i];
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (clientY >= rect.top && clientY <= rect.bottom) {
        return i;
      }
    }
    if (queue.length > 0) {
      const firstRect = itemRefs.current[0]?.getBoundingClientRect();
      if (firstRect && clientY < firstRect.top) return 0;
      const lastRect = itemRefs.current[queue.length - 1]?.getBoundingClientRect();
      if (lastRect && clientY > lastRect.bottom) return queue.length - 1;
    }
    return null;
  };

  const handleGripPointerDown = (e: React.PointerEvent<HTMLButtonElement>, idx: number) => {
    // Let HTML5 drag handle desktop mouse if desired, or handle all pointer types uniformly
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    touchDragFromRef.current = idx;
    touchDragOverRef.current = idx;
    setDragIndex(idx);
    setDragOverIndex(idx);
    setIsTouchDragging(true);
  };

  const handleGripPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (touchDragFromRef.current === null) return;
    e.stopPropagation();
    const target = findTargetIndexAtY(e.clientY);
    if (target !== null && target !== touchDragOverRef.current) {
      touchDragOverRef.current = target;
      setDragOverIndex(target);
    }
  };

  const handleGripPointerEnd = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (touchDragFromRef.current === null) return;
    e.stopPropagation();
    const from = touchDragFromRef.current;
    const to = touchDragOverRef.current;
    if (to !== null && from !== to) {
      moveQueueItem(from, to);
    }
    resetDragState();
  };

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

        <div
          className="sheet-body"
          style={isTouchDragging ? { overflowY: 'hidden', touchAction: 'none' } : undefined}
        >
          <div className="section-label-row" style={{ alignItems: 'flex-start' }}>
            <div>
              <div style={{ fontSize: 12, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase' }}>
                DANH SÁCH CHỜ PHÁT
              </div>
              <div style={{ fontSize: 11.5, color: 'rgba(255, 255, 255, 0.55)', marginTop: 2, fontWeight: 400 }}>
                {isRadioMode
                  ? 'Tự động chọn theo vibe bài đang nghe'
                  : 'Tự động nối bài cùng vibe khi hết danh sách'}
              </div>
            </div>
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
              {queue.map((track, idx) => {
                const isDragging = dragIndex === idx;
                const isDropBefore =
                  dragIndex !== null && dragOverIndex === idx && dragIndex > idx;
                const isDropAfter =
                  dragIndex !== null && dragOverIndex === idx && dragIndex < idx;

                return (
                  <div
                    key={track.uid ?? `${track.videoID}-${idx}`}
                    ref={(el) => {
                      itemRefs.current[idx] = el;
                    }}
                    className={`queue-drag-item ${isDragging ? 'is-dragging' : ''} ${
                      isDropBefore ? 'is-drop-before' : ''
                    } ${isDropAfter ? 'is-drop-after' : ''}`}
                    draggable
                    onDragStart={(e) => handleDragStart(e, idx)}
                    onDragOver={(e) => handleDragOver(e, idx)}
                    onDrop={(e) => handleDrop(e, idx)}
                    onDragEnd={resetDragState}
                  >
                    <button
                      type="button"
                      className="queue-grip-handle"
                      aria-label="Kéo để sắp xếp thứ tự"
                      onClick={(e) => e.stopPropagation()}
                      onPointerDown={(e) => handleGripPointerDown(e, idx)}
                      onPointerMove={handleGripPointerMove}
                      onPointerUp={handleGripPointerEnd}
                      onPointerCancel={handleGripPointerEnd}
                    >
                      <GripVertical size={18} />
                    </button>

                    <div className="queue-drag-row-wrap">
                      <TrackRow
                        track={track}
                        isCurrentTrack={idx === currentIndex}
                        isPlaying={isPlaying}
                        onSelect={() => selectTrackAt(idx)}
                        trailing={
                          <div className="queue-item-actions" onClick={(e) => e.stopPropagation()}>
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
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
