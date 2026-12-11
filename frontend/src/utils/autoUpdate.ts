import { APP_VERSION } from '../version';

const RELOAD_GUARD_TS_KEY = 'binmusic_auto_reload_ts';
const RELOAD_GUARD_VER_KEY = 'binmusic_auto_reload_ver';
const RELOAD_COOLDOWN_MS = 5 * 60 * 1000; // Never auto-reload more than once per 5 min for same version

let _isReloading = false;

export function isNewerVersion(remote: string, current: string): boolean {
  const parse = (raw: string) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:\+(\d{8}-\d{9}))?$/.exec(raw.trim());
    return match ? { parts: match.slice(1, 4).map(Number), build: match[4] || '' } : null;
  };
  const next = parse(remote);
  const installed = parse(current);
  if (!next || !installed) return false;
  const difference = next.parts.findIndex((value, index) => value !== installed.parts[index]);
  return difference === -1 ? next.build > installed.build : next.parts[difference] > installed.parts[difference];
}

export async function fetchPublishedVersion(): Promise<string | null> {
  const timestamp = Date.now();
  const responses = await Promise.allSettled(['/version.json', '/api/version'].map(async (path) => {
    const response = await fetch(`${path}?t=${timestamp}`, { cache: 'no-store' });
    if (!response.ok) return null;
    const data = await response.json() as { version?: string };
    return typeof data.version === 'string' ? data.version.trim() : null;
  }));
  for (const response of responses) {
    if (response.status === 'fulfilled' && response.value) return response.value;
  }
  return null;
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
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.allSettled(keys.map((key) => caches.delete(key)));
    }
  } catch {
    // Some browser modes disable CacheStorage.
  }

  try {
    if ('serviceWorker' in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations();
      await Promise.allSettled(registrations.map(async (registration) => {
        await registration.update();
        const worker = registration.installing ?? registration.waiting;
        if (!worker || worker.state === 'activated' || worker.state === 'redundant') return;
        await new Promise<void>((resolve) => {
          const finish = () => {
            window.clearTimeout(timeout);
            worker.removeEventListener('statechange', onStateChange);
            resolve();
          };
          const onStateChange = () => {
            if (worker.state === 'activated' || worker.state === 'redundant') finish();
          };
          const timeout = window.setTimeout(finish, 3000);
          worker.addEventListener('statechange', onStateChange);
          onStateChange();
        });
      }));
    }
  } catch {
    // Reload the page even if a service worker is unavailable.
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
      const version = await fetchPublishedVersion();
      if (version && isNewerVersion(version, APP_VERSION)) await triggerUpdateFlow(version);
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
