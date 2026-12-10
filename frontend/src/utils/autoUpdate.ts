import { APP_VERSION } from '../version';

const CURRENT_APP_VERSION =
  APP_VERSION || (typeof __APP_VERSION__ !== 'undefined' ? String(__APP_VERSION__) : '1.0.0');

const RELOAD_GUARD_TS_KEY = 'binmusic_auto_reload_ts';
const RELOAD_GUARD_VER_KEY = 'binmusic_auto_reload_ver';
const RELOAD_COOLDOWN_MS = 5 * 60 * 1000; // Never auto-reload more than once per 5 min for same version

let _isReloading = false;

export function isNewerVersion(remote: string, current: string): boolean {
  const r = remote.trim().split('.').map((n) => parseInt(n, 10));
  const c = current.trim().split('.').map((n) => parseInt(n, 10));
  if (r.length !== 3 || c.length !== 3 || r.some(Number.isNaN) || c.some(Number.isNaN)) {
    return false;
  }
  for (let i = 0; i < 3; i++) {
    if (r[i] > c[i]) return true;
    if (r[i] < c[i]) return false;
  }
  return false;
}

function canAutoReloadForVersion(targetVersion: string): boolean {
  try {
    const now = Date.now();
    const lastTs = Number(sessionStorage.getItem(RELOAD_GUARD_TS_KEY) || '0');
    const lastVer = sessionStorage.getItem(RELOAD_GUARD_VER_KEY) || '';
    // Hard anti-loop guard: never reload twice within 20s, or twice for the same targetVersion within 5m
    if (lastTs > 0 && now - lastTs < 20_000) return false;
    if (targetVersion && lastVer === targetVersion && now - lastTs < RELOAD_COOLDOWN_MS) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function markAutoReloaded(targetVersion: string): void {
  try {
    sessionStorage.setItem(RELOAD_GUARD_TS_KEY, String(Date.now()));
    if (targetVersion) {
      sessionStorage.setItem(RELOAD_GUARD_VER_KEY, targetVersion);
    }
  } catch {
    // ignore storage errors
  }
}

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

export async function applyAppUpdateNow(targetVersion = ''): Promise<void> {
  if (_isReloading) return;
  _isReloading = true;
  markAutoReloaded(targetVersion);
  await clearAllBrowserCachesAndUpdateSW();
  window.location.reload();
}

export interface AutoUpdateWatcherOptions {
  isPlaying: () => boolean;
  onUpdateAvailable: () => void;
}

/**
 * Proactively checks `/api/version` & `/version.json` on app open, foreground resume,
 * and every 60 seconds with a strict sessionStorage reload-loop breaker so iOS PWAs
 * never get stuck reloading on the splash screen.
 */
export function startAutoUpdateWatcher(options: AutoUpdateWatcherOptions): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }

  let checking = false;
  let updateDetected = false;

  const triggerUpdateFlow = async (targetVersion: string) => {
    if (updateDetected) return;
    if (!canAutoReloadForVersion(targetVersion)) {
      // Already attempted reload for this version recently -> never loop; just show manual update button if needed
      return;
    }
    updateDetected = true;
    await clearAllBrowserCachesAndUpdateSW();
    if (!options.isPlaying()) {
      await applyAppUpdateNow(targetVersion);
    } else {
      options.onUpdateAvailable();
    }
  };

  const checkRemoteVersion = async () => {
    if (checking || _isReloading || updateDetected) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    checking = true;
    try {
      // 1. Check backend /api/version
      try {
        const apiResp = await fetch(`/api/version?t=${Date.now()}`, {
          cache: 'no-store',
          headers: { 'Cache-Control': 'no-cache, no-store', Pragma: 'no-cache' },
        });
        if (apiResp.ok) {
          const apiData = (await apiResp.json()) as { version?: string };
          const serverVer = typeof apiData?.version === 'string' ? apiData.version.trim() : '';
          if (serverVer && isNewerVersion(serverVer, CURRENT_APP_VERSION)) {
            await triggerUpdateFlow(serverVer);
            return;
          }
        }
      } catch {
        // ignore transient /api/version errors
      }

      // 2. Fallback to static /version.json (only trigger when semantic version is strictly newer)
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
      const data = (await resp.json()) as { version?: string };
      const remoteVer = typeof data?.version === 'string' ? data.version.trim() : '';
      if (remoteVer && isNewerVersion(remoteVer, CURRENT_APP_VERSION)) {
        await triggerUpdateFlow(remoteVer);
      }
    } catch {
      // ignore offline/network errors
    } finally {
      checking = false;
    }
  };

  const handleVisibility = () => {
    if (document.visibilityState === 'visible') {
      void checkRemoteVersion();
    }
  };

  const handlePageShow = () => {
    void checkRemoteVersion();
  };

  // Delay initial version check by 4s so splash screen finishes cleanly before any update check
  const initTimerId = window.setTimeout(() => {
    void checkRemoteVersion();
  }, 4000);
  const timerId = window.setInterval(() => {
    void checkRemoteVersion();
  }, 60 * 1000);
  document.addEventListener('visibilitychange', handleVisibility);
  window.addEventListener('pageshow', handlePageShow);

  return () => {
    window.clearTimeout(initTimerId);
    window.clearInterval(timerId);
    document.removeEventListener('visibilitychange', handleVisibility);
    window.removeEventListener('pageshow', handlePageShow);
  };
}
