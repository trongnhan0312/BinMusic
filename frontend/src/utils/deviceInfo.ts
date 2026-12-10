let _cachedModel: string | null = null;
let _resolvePromise: Promise<string> | null = null;

function isStandalonePwa(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = navigator as Navigator & { standalone?: boolean };
  return (
    Boolean(nav.standalone) ||
    Boolean(window.matchMedia?.('(display-mode: standalone)')?.matches)
  );
}

function mapAndroidModel(rawModel: string): string {
  const m = rawModel.trim();
  const up = m.toUpperCase();
  if (up.startsWith('SM-S928')) return 'Galaxy S24 Ultra';
  if (up.startsWith('SM-S926')) return 'Galaxy S24+';
  if (up.startsWith('SM-S921')) return 'Galaxy S24';
  if (up.startsWith('SM-S918')) return 'Galaxy S23 Ultra';
  if (up.startsWith('SM-S916')) return 'Galaxy S23+';
  if (up.startsWith('SM-S911')) return 'Galaxy S23';
  if (up.startsWith('SM-S908')) return 'Galaxy S22 Ultra';
  if (up.startsWith('SM-F956')) return 'Galaxy Z Fold6';
  if (up.startsWith('SM-F946')) return 'Galaxy Z Fold5';
  if (up.startsWith('SM-F741')) return 'Galaxy Z Flip6';
  if (up.startsWith('SM-F731')) return 'Galaxy Z Flip5';
  if (up.startsWith('SM-A556')) return 'Galaxy A55';
  if (up.startsWith('SM-A546')) return 'Galaxy A54';
  if (up.startsWith('PIXEL ')) return `Google ${m}`;
  if (up.startsWith('CPH')) return `OPPO ${m}`;
  if (up.startsWith('V2')) return `vivo ${m}`;
  return m;
}

function detectIosModelSync(): string | null {
  if (typeof navigator === 'undefined' || typeof window === 'undefined') return null;
  const ua = navigator.userAgent || '';
  const isIPhone = /iPhone/i.test(ua);
  const isIPad =
    /iPad/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (!isIPhone && !isIPad) return null;

  const suffix = isStandalonePwa() ? ' (PWA)' : ' (Safari)';
  if (isIPad) {
    return `iPad${suffix}`;
  }

  const w = Math.min(window.screen.width, window.screen.height);
  const h = Math.max(window.screen.width, window.screen.height);
  const dpr = Math.round(window.devicePixelRatio || 1);
  const key = `${w}x${h}@${dpr}x`;

  const IPHONE_MAP: Record<string, string> = {
    '402x874@3x': 'iPhone 16 Pro',
    '440x956@3x': 'iPhone 16 Pro Max',
    '393x852@3x': 'iPhone 14 Pro / 15 / 16',
    '430x932@3x': 'iPhone 14 Pro Max / 15 Pro Max / 16 Plus',
    '390x844@3x': 'iPhone 12 / 13 / 14',
    '428x926@3x': 'iPhone 12 / 13 / 14 Pro Max',
    '375x812@3x': 'iPhone X / XS / 11 Pro / 12-13 mini',
    '414x896@2x': 'iPhone XR / 11',
    '414x896@3x': 'iPhone XS Max / 11 Pro Max',
    '375x667@2x': 'iPhone SE / 8',
    '414x736@3x': 'iPhone 8 Plus',
  };

  const label = IPHONE_MAP[key] || 'iPhone';
  return `${label}${suffix}`;
}

function detectDesktopWebglModelSync(): string | null {
  if (typeof navigator === 'undefined') return null;
  const ua = navigator.userAgent || '';
  const isMac = /Macintosh|Mac OS X/i.test(ua) && navigator.maxTouchPoints <= 1;
  const isWin = /Windows/i.test(ua);

  let renderer = '';
  try {
    const canvas = document.createElement('canvas');
    const gl =
      (canvas.getContext('webgl') as WebGLRenderingContext | null) ||
      (canvas.getContext('experimental-webgl') as WebGLRenderingContext | null);
    if (gl) {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      if (ext) {
        renderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '');
      }
    }
  } catch {
    // ignore WebGL probe failure
  }

  if (isMac) {
    if (/Apple\s*M\d|Apple GPU/i.test(renderer)) {
      return 'Mac (Apple Silicon)';
    }
    if (/Intel/i.test(renderer)) {
      return 'Mac (Intel)';
    }
    return 'Mac';
  }
  if (isWin) {
    return 'Windows PC';
  }
  if (/Android/i.test(ua)) {
    return 'Android';
  }
  if (/Linux/i.test(ua)) {
    return 'Linux PC';
  }
  return 'Web';
}

export function getCachedDeviceModelSync(): string {
  if (_cachedModel) return _cachedModel;
  const quick = detectIosModelSync() || detectDesktopWebglModelSync() || 'Web';
  _cachedModel = quick;
  // Kick off high-entropy resolution in background for Chromium Android/Desktop
  void getDetailedDeviceName();
  return quick;
}

export async function getDetailedDeviceName(): Promise<string> {
  if (_resolvePromise) return _resolvePromise;

  _resolvePromise = (async () => {
    const iosName = detectIosModelSync();
    if (iosName) {
      _cachedModel = iosName;
      return iosName;
    }

    try {
      const nav = navigator as Navigator & {
        userAgentData?: {
          getHighEntropyValues?: (hints: string[]) => Promise<{
            model?: string;
            platform?: string;
            platformVersion?: string;
          }>;
        };
      };
      if (nav.userAgentData?.getHighEntropyValues) {
        const vals = await nav.userAgentData.getHighEntropyValues([
          'model',
          'platform',
          'platformVersion',
        ]);
        const rawModel = (vals?.model || '').trim();
        if (rawModel) {
          const mapped = mapAndroidModel(rawModel);
          const suffix = isStandalonePwa() ? ' (PWA)' : '';
          _cachedModel = `${mapped}${suffix}`;
          return _cachedModel;
        }
      }
    } catch {
      // ignore UA-CH errors
    }

    const fallback = detectDesktopWebglModelSync() || 'Web';
    _cachedModel = fallback;
    return fallback;
  })();

  return _resolvePromise;
}
