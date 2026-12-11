import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowDown, Loader2 } from 'lucide-react';

interface PullToRefreshProps {
  className?: string;
  disabled?: boolean;
  onRefresh: () => Promise<void> | void;
  children: React.ReactNode;
}

const PULL_THRESHOLD_PX = 65;
const MAX_PULL_PX = 90;
const RESISTANCE = 0.45;

function isTargetScrolledDown(target: EventTarget | null, root: HTMLElement | null): boolean {
  if (root && root.scrollTop > 0) return true;
  let el = target instanceof HTMLElement ? target : null;
  while (el && el !== root) {
    if (el.scrollTop > 0) return true;
    el = el.parentElement;
  }
  return false;
}

export const PullToRefresh: React.FC<PullToRefreshProps> = ({
  className = '',
  disabled = false,
  onRefresh,
  children,
}) => {
  const containerRef = useRef<HTMLElement | null>(null);
  const [pullDistance, setPullDistance] = useState(0);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const dragRef = useRef<{
    startX: number;
    startY: number;
    active: boolean;
    vibrated: boolean;
    lastPull: number;
  } | null>(null);

  const handleTouchStart = useCallback(
    (e: TouchEvent) => {
      dragRef.current = null;
      if (disabled || isRefreshing || e.touches.length !== 1) return;
      if (isTargetScrolledDown(e.target, containerRef.current)) return;
      const t = e.touches[0];
      if (!t) return;
      dragRef.current = {
        startX: t.clientX,
        startY: t.clientY,
        active: false,
        vibrated: false,
        lastPull: 0,
      };
    },
    [disabled, isRefreshing]
  );

  const handleTouchMove = useCallback(
    (e: TouchEvent) => {
      const state = dragRef.current;
      if (!state || disabled || isRefreshing) return;
      const t = e.touches[0];
      if (!t) return;

      const dx = t.clientX - state.startX;
      const dy = t.clientY - state.startY;

      if (!state.active) {
        if (Math.abs(dy) < 6 && Math.abs(dx) < 6) return;
        if (dy > 0 && Math.abs(dy) > Math.abs(dx) * 1.2 && !isTargetScrolledDown(e.target, containerRef.current)) {
          state.active = true;
        } else {
          dragRef.current = null;
          return;
        }
      }

      if (dy <= 0) {
        state.lastPull = 0;
        setPullDistance(0);
        return;
      }

      if (e.cancelable) e.preventDefault();
      const damped = Math.min(MAX_PULL_PX, dy * RESISTANCE);
      state.lastPull = damped;
      setPullDistance(damped);

      if (damped >= PULL_THRESHOLD_PX && !state.vibrated) {
        state.vibrated = true;
        try {
          navigator.vibrate?.(10);
        } catch {
          // ignore on unsupported browsers
        }
      } else if (damped < PULL_THRESHOLD_PX - 8 && state.vibrated) {
        state.vibrated = false;
      }
    },
    [disabled, isRefreshing]
  );

  const handleTouchEnd = useCallback(async () => {
    const state = dragRef.current;
    dragRef.current = null;
    if (!state || !state.active) return;

    if (state.lastPull >= PULL_THRESHOLD_PX && !isRefreshing) {
      setIsRefreshing(true);
      setPullDistance(54);
      try {
        await onRefresh();
      } finally {
        setIsRefreshing(false);
        setPullDistance(0);
      }
    } else {
      setPullDistance(0);
    }
  }, [isRefreshing, onRefresh]);

  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const end = () => void handleTouchEnd();
    const cancel = () => {
      dragRef.current = null;
      if (!isRefreshing) setPullDistance(0);
    };
    element.addEventListener('touchstart', handleTouchStart, { passive: true });
    // React's touchmove listener is passive on iOS, so intercept native overscroll here.
    element.addEventListener('touchmove', handleTouchMove, { passive: false });
    element.addEventListener('touchend', end);
    element.addEventListener('touchcancel', cancel);
    return () => {
      element.removeEventListener('touchstart', handleTouchStart);
      element.removeEventListener('touchmove', handleTouchMove);
      element.removeEventListener('touchend', end);
      element.removeEventListener('touchcancel', cancel);
    };
  }, [handleTouchStart, handleTouchMove, handleTouchEnd, isRefreshing]);

  const isReady = pullDistance >= PULL_THRESHOLD_PX;
  const visible = isRefreshing || pullDistance > 6;
  const progress = Math.min(1, pullDistance / PULL_THRESHOLD_PX);

  return (
    <main
      ref={containerRef}
      className={className}
      inert={disabled}
    >
      {/* Floating iOS Pull-to-Refresh Pill */}
      <div
        className={`global-ptr-wrap ${visible ? 'is-visible' : ''} ${isRefreshing ? 'is-refreshing' : ''}`}
        style={{
          height: isRefreshing ? 48 : pullDistance > 0 ? Math.round(pullDistance) : 0,
          opacity: isRefreshing ? 1 : Math.min(1, progress * 1.15),
        }}
        aria-live="polite"
      >
        <div className={`global-ptr-pill ${isReady ? 'is-ready' : ''}`}>
          {isRefreshing ? (
            <>
              <Loader2 size={14} className="spin accent-text" />
              <span>Đang làm mới...</span>
            </>
          ) : (
            <>
              <ArrowDown
                size={14}
                className="accent-text"
                style={{
                  transform: `rotate(${isReady ? 180 : Math.round(progress * 150)}deg)`,
                  transition: 'transform 160ms ease',
                }}
              />
              <span>{isReady ? 'Thả để làm mới' : 'Kéo để tải lại'}</span>
            </>
          )}
        </div>
      </div>

      {children}
    </main>
  );
};
