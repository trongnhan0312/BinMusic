import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

interface SplashScreenProps {
  ready: boolean;
}

const MIN_VISIBLE_MS = 3200;
const MAX_VISIBLE_MS = 4000;
const FADE_OUT_MS = 550;

export const SplashScreen: React.FC<SplashScreenProps> = ({ ready }) => {
  const [fadingOut, setFadingOut] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const mountedAtRef = useRef<number>(Date.now());
  const triggeredRef = useRef<boolean>(false);

  // Remove the pre-mount static splash from index.html as soon as React SplashScreen takes over
  useEffect(() => {
    const staticSplash = document.getElementById('initial-splash');
    if (staticSplash) {
      staticSplash.remove();
    }
  }, []);

  // Hard maximum cap (4000ms) so slow networks never stall launch
  useEffect(() => {
    const maxTimer = window.setTimeout(() => {
      if (!triggeredRef.current) {
        triggeredRef.current = true;
        setFadingOut(true);
      }
    }, MAX_VISIBLE_MS);
    return () => window.clearTimeout(maxTimer);
  }, []);

  // Dismiss cleanly once basic app readiness is reached (respecting 3.2s minimum for smooth load)
  useEffect(() => {
    if (!ready || triggeredRef.current) return;
    const elapsed = Date.now() - mountedAtRef.current;
    const remaining = Math.max(0, MIN_VISIBLE_MS - elapsed);
    const timer = window.setTimeout(() => {
      if (!triggeredRef.current) {
        triggeredRef.current = true;
        setFadingOut(true);
      }
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [ready]);

  useEffect(() => {
    if (!fadingOut) return;
    const unmountTimer = window.setTimeout(() => {
      setDismissed(true);
    }, FADE_OUT_MS);
    return () => window.clearTimeout(unmountTimer);
  }, [fadingOut]);

  if (dismissed || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className={`bin-splash-overlay ${fadingOut ? 'is-hiding' : ''}`}
      aria-hidden={fadingOut}
    >
      <div className="bin-splash-glow" aria-hidden="true" />
      <div className="bin-splash-glow-secondary" aria-hidden="true" />

      <div className="bin-splash-center">
        <div className="bin-splash-logo-stage">
          <span className="bin-splash-ripple r1" aria-hidden="true" />
          <span className="bin-splash-ripple r2" aria-hidden="true" />
          <div className="bin-splash-logo-ring" aria-hidden="true" />
          <img
            src="/icons/icon-192.png"
            alt="BinMusic"
            className="bin-splash-logo"
          />
        </div>

        <div className="bin-splash-wordmark">
          <div className="bin-splash-brand">BinMusic</div>
          <div className="bin-splash-tagline">Âm nhạc liền mạch</div>
        </div>

        <div className="bin-splash-loader" aria-label="Đang tải">
          <div className="bin-splash-eq">
            <span />
            <span />
            <span />
            <span />
            <span />
            <span />
            <span />
          </div>
          <div className="bin-splash-bar-track">
            <div className="bin-splash-bar-fill" />
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
};
