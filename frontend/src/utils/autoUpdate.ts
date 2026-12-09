const CURRENT_BUILD_ID =
  typeof __APP_BUILD_ID__ !== 'undefined' ? String(__APP_BUILD_ID__) : '';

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
      const data = (await resp.json()) as { buildId?: string };
      const remoteId = typeof data?.buildId === 'string' ? data.buildId.trim() : '';
      if (remoteId && remoteId !== CURRENT_BUILD_ID) {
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
