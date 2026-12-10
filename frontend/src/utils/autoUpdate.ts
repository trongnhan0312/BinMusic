import { APP_VERSION } from '../version';

const CURRENT_BUILD_ID =
  typeof __APP_BUILD_ID__ !== 'undefined' ? String(__APP_BUILD_ID__) : '';
const CURRENT_APP_VERSION = APP_VERSION || (typeof __APP_VERSION__ !== 'undefined' ? String(__APP_VERSION__) : '1.0.0');

export function isNewerVersion(remote: string, current: string): boolean {
  const r = remote.trim().split('.').map((n) => parseInt(n, 10));
  const c = current.trim().split('.').map((n) => parseInt(n, 10));
  if (r.length !== 3 || c.length !== 3 || r.some(Number.isNaN) || c.some(Number.isNaN)) {
    return Boolean(remote && remote !== current);
  }
  for (let i = 0; i < 3; i++) {
    if (r[i] > c[i]) return true;
    if (r[i] < c[i]) return false;
  }
  return false;
}

let _isReloading = false;

export async function clearAllBrowserCachesAndUpdateSW(): Promise<void> {
  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.update().catch(() => {})));
    }
  } catch {
    // ignore SW update errors
  }

  try {
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key).catch(() => false)));
    }
  } catch {
    // ignore cache clear errors
  }
}

export async function applyAppUpdateNow(): Promise<void> {
  if (_isReloading) return;
  _isReloading = true;
  await clearAllBrowserCachesAndUpdateSW();
  window.location.reload();
}

export interface AutoUpdateWatcherOptions {
  isPlaying: () => boolean;
  onUpdateAvailable: () => void;
}

/**
 * Proactively checks `/version.json` on app open, foreground resume (`visibilitychange`/`pageshow`),
 * and every 60 seconds so iOS Home Screen PWAs always pick up new deployments automatically.
 */
export function startAutoUpdateWatcher(options: AutoUpdateWatcherOptions): () => void {
  if (typeof window === 'undefined' || !CURRENT_BUILD_ID) {
    return () => {};
  }

  let checking = false;
  let updateDetected = false;

  const triggerUpdateFlow = async () => {
    if (updateDetected) return;
    updateDetected = true;
    await clearAllBrowserCachesAndUpdateSW();
    if (!options.isPlaying()) {
      await applyAppUpdateNow();
    } else {
      options.onUpdateAvailable();
    }
  };

  const checkRemoteVersion = async () => {
    if (checking || _isReloading || updateDetected) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    checking = true;
    try {
      // 1. Check backend /api/version (bumped on every server boot)
      try {
        const apiResp = await fetch(`/api/version?t=${Date.now()}`, {
          cache: 'no-store',
          headers: { 'Cache-Control': 'no-cache, no-store', Pragma: 'no-cache' },
        });
        if (apiResp.ok) {
          const apiData = (await apiResp.json()) as { version?: string };
          const serverVer = typeof apiData?.version === 'string' ? apiData.version.trim() : '';
          if (serverVer && isNewerVersion(serverVer, CURRENT_APP_VERSION)) {
            await triggerUpdateFlow();
            return;
          }
        }
      } catch {
        // ignore transient /api/version errors and fall back to /version.json
      }

      // 2. Also check static /version.json
      const resp = await fetch(`/version.json?t=${Date.now()}`, {
        cache: 'no-store',
        headers: {
          'Cache-Control': 'no-cache, no-store',
          Pragma: 'no-cache',
        },
      });
      if (!resp.ok) return;
      const contentType = resp.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) return;
      const data = (await resp.json()) as { buildId?: string; version?: string };
      const remoteVer = typeof data?.version === 'string' ? data.version.trim() : '';
      const remoteId = typeof data?.buildId === 'string' ? data.buildId.trim() : '';
      if (
        (remoteVer && isNewerVersion(remoteVer, CURRENT_APP_VERSION)) ||
        (remoteId && remoteId !== CURRENT_BUILD_ID)
      ) {
        await triggerUpdateFlow();
      }
    } catch {
      // ignore offline/network errors
    } finally {
      checking = false;
    }
  };

  const handleVisibility = () => {
    if (document.visibilityState === 'visible') {
      checkRemoteVersion();
    }
  };

  const handlePageShow = () => {
    checkRemoteVersion();
  };

  const handleControllerChange = () => {
    triggerUpdateFlow();
  };

  // Run immediately on startup + every 60s + on iOS Home Screen wake
  checkRemoteVersion();
  const timerId = window.setInterval(checkRemoteVersion, 60 * 1000);
  document.addEventListener('visibilitychange', handleVisibility);
  window.addEventListener('pageshow', handlePageShow);
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('controllerchange', handleControllerChange);
  }

  return () => {
    window.clearInterval(timerId);
    document.removeEventListener('visibilitychange', handleVisibility);
    window.removeEventListener('pageshow', handlePageShow);
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.removeEventListener('controllerchange', handleControllerChange);
    }
  };
}
