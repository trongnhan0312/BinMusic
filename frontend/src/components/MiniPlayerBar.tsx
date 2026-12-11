import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, Pause, Play, SkipForward, Trash2 } from 'lucide-react';
import { usePlayer, usePlayerProgress } from '../context/PlayerContext';
import { getThumbnailFallback } from '../utils/time';

interface MiniPlayerBarProps {
  onOpenFullPlayer: () => void;
}

const DISMISS_THRESHOLD_PX = -90;
const FAST_FLICK_VELOCITY = -0.55; // px/ms

const MiniProgressBar: React.FC<{ fallbackDuration: number }> = React.memo(({ fallbackDuration }) => {
  const { currentTime, duration } = usePlayerProgress();
  const effDuration = duration > 0 ? duration : fallbackDuration;
  const progressPct =
    effDuration > 0 ? Math.min(100, Math.max(0, (currentTime / effDuration) * 100)) : 0;

  return (
    <div className="mini-progress-track">
      <div className="mini-progress-fill" style={{ transform: `scaleX(${progressPct / 100})` }} />
    </div>
  );
});

function MiniTitle({ title }: { title: string }) {
  const viewportRef = useRef<HTMLSpanElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const [overflow, setOverflow] = useState(false);

  useEffect(() => {
    const viewport = viewportRef.current;
    const text = textRef.current;
    if (!viewport || !text) return;
    const measure = () => setOverflow(text.scrollWidth > viewport.clientWidth + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    observer.observe(text);
    return () => observer.disconnect();
  }, [title]);

  return (
    <span ref={viewportRef} className={`mini-player-title${overflow ? ' is-overflowing' : ''}`}>
      <span className="mini-title-belt">
        <span ref={textRef}>{title}</span>
        {overflow && <span aria-hidden="true">{title}</span>}
      </span>
    </span>
  );
}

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
    stopAndClear,
  } = usePlayer();

  const [dragX, setDragX] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [isDismissing, setIsDismissing] = useState(false);

  const gestureRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    axis: 'none' | 'x' | 'y';
    lastDx: number;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const dismissTimerRef = useRef<number | null>(null);

  useEffect(() => {
    // Reset visual state whenever a new track mounts
    setDragX(0);
    setIsDragging(false);
    setIsDismissing(false);
    return () => {
      if (dismissTimerRef.current !== null) {
        window.clearTimeout(dismissTimerRef.current);
        dismissTimerRef.current = null;
      }
    };
  }, [currentTrack?.videoID]);

  const finishDrag = useCallback(
    (finalDx: number, startTime: number) => {
      const elapsed = Math.max(1, performance.now() - startTime);
      const velocity = finalDx / elapsed; // negative when swiping left
      const shouldDismiss =
        finalDx < DISMISS_THRESHOLD_PX ||
        (finalDx < -45 && velocity < FAST_FLICK_VELOCITY);

      setIsDragging(false);
      if (shouldDismiss) {
        suppressClickRef.current = true;
        setIsDismissing(true);
        setDragX(-420);
        dismissTimerRef.current = window.setTimeout(() => {
          dismissTimerRef.current = null;
          stopAndClear();
          setDragX(0);
          setIsDismissing(false);
        }, 200);
      } else {
        setDragX(0);
        if (Math.abs(finalDx) > 8) {
          suppressClickRef.current = true;
          window.setTimeout(() => {
            suppressClickRef.current = false;
          }, 220);
        }
      }
    },
    [stopAndClear]
  );

  // Touch handlers (mobile iOS / Android)
  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    if (isDismissing) return;
    const t = e.touches[0];
    if (!t) return;
    gestureRef.current = {
      startX: t.clientX,
      startY: t.clientY,
      startTime: performance.now(),
      axis: 'none',
      lastDx: 0,
    };
    suppressClickRef.current = false;
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    const g = gestureRef.current;
    if (!g || isDismissing) return;
    const t = e.touches[0];
    if (!t) return;
    const dx = t.clientX - g.startX;
    const dy = t.clientY - g.startY;

    if (g.axis === 'none') {
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      if (Math.abs(dx) > Math.abs(dy) && dx < 0) {
        g.axis = 'x';
        setIsDragging(true);
      } else {
        g.axis = 'y';
        return;
      }
    }

    if (g.axis === 'x') {
      const clampedLeft = Math.min(0, dx);
      g.lastDx = clampedLeft;
      setDragX(clampedLeft);
    }
  };

  const handleTouchEnd = () => {
    const g = gestureRef.current;
    gestureRef.current = null;
    if (!g || g.axis !== 'x') return;
    finishDrag(g.lastDx, g.startTime);
  };

  // Mouse drag handlers (desktop convenience)
  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0 || isDismissing) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('.mini-ctrl-btn')) return;

    const startX = e.clientX;
    const startY = e.clientY;
    const startTime = performance.now();
    let axis: 'none' | 'x' | 'y' = 'none';
    let lastDx = 0;
    suppressClickRef.current = false;

    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (axis === 'none') {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        if (Math.abs(dx) > Math.abs(dy) && dx < 0) {
          axis = 'x';
          setIsDragging(true);
        } else {
          axis = 'y';
          return;
        }
      }
      if (axis === 'x') {
        lastDx = Math.min(0, dx);
        setDragX(lastDx);
      }
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (axis === 'x') {
        finishDrag(lastDx, startTime);
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  if (!currentTrack) return null;

  const displayCover =
    isPlayingAd && currentAd
      ? currentAd.cover
      : getThumbnailFallback(currentTrack.videoID, currentTrack.thumbnailURL, 'small');
  const displayTitle = isPlayingAd && currentAd ? currentAd.title : currentTrack.title;
  const displayArtist = isPlayingAd && currentAd ? currentAd.subtitle : currentTrack.channelName;

  const dragProgress = Math.min(1, Math.abs(Math.min(0, dragX)) / 120);
  const cardOpacity = isDismissing ? 0 : Math.max(0.25, 1 - dragProgress * 0.65);

  return (
    <div className="mini-player-swipe-wrap">
      {/* Coral-red dismiss cue revealed on the right as user swipes left */}
      {(isDragging || isDismissing || dragX < -4) && (
        <div
          className="mini-player-dismiss-cue"
          style={{ opacity: Math.min(1, dragProgress * 1.15) }}
          aria-hidden="true"
        >
          <Trash2 size={17} />
          <span>Tắt nhạc</span>
        </div>
      )}

      <div
        className={`mini-player lg-surface-floating ${isDragging ? 'is-dragging' : ''} ${isDismissing ? 'is-dismissing' : ''}`}
        style={{
          transform: isDismissing
            ? 'translate3d(-120%, 0, 0)'
            : dragX !== 0
              ? `translate3d(${dragX}px, 0, 0)`
              : undefined,
          opacity: cardOpacity,
        }}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
        onMouseDown={handleMouseDown}
      >
        <div className="mini-player-inner">
          <button
            type="button"
            className="mini-player-open"
            aria-label={`Mở trình phát: ${displayTitle}`}
            onClick={() => {
              if (!suppressClickRef.current && !isDragging && !isDismissing) onOpenFullPlayer();
            }}
          >
            <img src={displayCover} alt="" className="mini-player-thumb" decoding="async" />
            <span className="mini-player-info">
              <MiniTitle title={displayTitle} />
              <span className="mini-player-artist">{displayArtist}</span>
            </span>
          </button>

          <div className="mini-player-controls">
            <button
              type="button"
              className="mini-ctrl-btn lg-pill-active"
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
    </div>
  );
});
