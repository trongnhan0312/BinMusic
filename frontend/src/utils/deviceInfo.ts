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

const IPHONE_MODELS: Record<string, string> = {
  '440x956@3': 'iPhone 16 Pro Max',
  '402x874@3': 'iPhone 16 Pro',
  '430x932@3': 'iPhone 15 Pro Max',
  '393x852@3': 'iPhone 16',
  '390x844@3': 'iPhone 14',
  '375x812@3': 'iPhone 13 mini',
  '428x926@3': 'iPhone 14 Pro Max',
  '375x667@2': 'iPhone SE',
};

export function getDeviceHardware(): string {
  if (typeof window === 'undefined' || !/iPhone/i.test(navigator.userAgent)) return '';
  const { width, height } = window.screen;
  const dimensions = [Math.min(width, height), Math.max(width, height)].join('x');
  return `iphone:${dimensions}@${window.devicePixelRatio || 1}`;
}

function getBrowserName(ua: string): string {
  if (isStandalonePwa()) return 'PWA';
  if (/Edg(?:A|iOS)?\//i.test(ua)) return 'Edge';
  if (/(?:OPR|OPiOS)\//i.test(ua)) return 'Opera';
  if (/(?:Firefox|FxiOS)\//i.test(ua)) return 'Firefox';
  if (/SamsungBrowser\//i.test(ua)) return 'Samsung Internet';
  if (/(?:Chrome|Chromium|CriOS)\//i.test(ua)) return 'Chrome';
  if (/Safari\//i.test(ua)) return 'Safari';
  return 'Trình duyệt';
}

function getAppleChip(): string {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl');
    if (!gl) return '';
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const renderer = gl.getParameter(ext?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
    const chip = String(renderer).match(/\bApple M[1-4](?: Pro| Max| Ultra)?\b/i);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return chip?.[0] ?? '';
  } catch {
    return '';
  }
}

type DeviceHints = { model?: string; platform?: string; platformVersion?: string };

let macChip: string | undefined;

function detectDeviceName(hints: DeviceHints = {}): string {
  const ua = navigator.userAgent;
  const platform = hints.platform ?? navigator.platform;
  const browser = getBrowserName(ua);
  const hardware = getDeviceHardware();

  let model: string;
  if (hardware) {
    model = IPHONE_MODELS[hardware.slice('iphone:'.length)] ?? 'iPhone';
    const iosMajor = Number(ua.match(/(?:iPhone OS|CPU OS) (\d+)/i)?.[1] ?? 0);
    if (iosMajor >= 26 && model.startsWith('iPhone 16 Pro')) model = model.replace('16', '17');
  } else if (/iPad/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
    model = 'iPad';
  } else if (/Android/i.test(ua) || platform === 'Android') {
    const uaModel = ua.match(/Android[^;)]*;\s*([^;)]+?)(?:\s+Build\/[^;)]*)?[;)]/i)?.[1]?.trim();
    const raw = hints.model?.trim() || uaModel;
    model = raw && raw !== 'K' ? mapAndroidModel(raw) : 'Android';
  } else if (navigator.maxTouchPoints === 0 && (/^Mac/i.test(platform) || /Macintosh/i.test(ua))) {
    macChip ??= getAppleChip();
    model = macChip ? `Mac · macOS · ${macChip}` : 'Mac · macOS';
  } else if (/Win/i.test(platform) || /Windows/i.test(ua)) {
    model = 'Windows PC';
  } else if (/CrOS/i.test(ua) || platform === 'Chrome OS') {
    model = 'Chromebook';
  } else if (/Linux/i.test(platform) || /Linux/i.test(ua)) {
    model = 'Linux PC';
  } else {
    model = 'Thiết bị';
  }
  return `${model} (${browser})`;
}

export function getCachedDeviceModelSync(): string {
  if (!_cachedModel) {
    _cachedModel = detectDeviceName();
    void getDetailedDeviceName();
  }
  return _cachedModel;
}

export function getDetailedDeviceName(): Promise<string> {
  _resolvePromise ??= (async () => {
    const nav = navigator as Navigator & {
      userAgentData?: { getHighEntropyValues?: (keys: string[]) => Promise<DeviceHints> };
    };
    const hints = await nav.userAgentData?.getHighEntropyValues?.(['model', 'platform', 'platformVersion'])
      .catch(() => undefined);
    _cachedModel = detectDeviceName(hints);
    return _cachedModel;
  })();
  return _resolvePromise;
}
