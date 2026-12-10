export interface ArtworkColorPalette {
  primary: [number, number, number];
  secondary: [number, number, number];
  primaryRgb: string;
  secondaryRgb: string;
}

const FALLBACK_PALETTES: Array<[[number, number, number], [number, number, number]]> = [
  [[0, 214, 158], [28, 138, 224]],    // Emerald & Ocean
  [[244, 114, 182], [139, 92, 246]],  // Rose & Violet
  [[251, 146, 60], [239, 68, 68]],    // Sunset Orange & Crimson
  [[56, 189, 248], [99, 102, 241]],   // Sky Cyan & Indigo
  [[168, 85, 247], [236, 72, 153]],   // Royal Purple & Magenta
  [[250, 204, 21], [249, 115, 22]],   // Warm Gold & Amber
  [[45, 212, 191], [59, 130, 246]],   // Teal & Electric Blue
  [[248, 113, 113], [217, 70, 239]],  // Coral & Fuchsia
];

const _colorCache = new Map<string, ArtworkColorPalette>();
const COLOR_STORAGE_KEY = 'binmusic_artwork_colors_v1';
const COLOR_STORAGE_MAX = 200;
let _storageLoaded = false;

function loadColorCacheFromStorage(): void {
  if (_storageLoaded || typeof localStorage === 'undefined') return;
  _storageLoaded = true;
  try {
    const raw = localStorage.getItem(COLOR_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<
      string,
      [[number, number, number], [number, number, number]]
    >;
    if (!parsed || typeof parsed !== 'object') return;
    for (const [vid, pair] of Object.entries(parsed)) {
      if (
        Array.isArray(pair) &&
        pair.length === 2 &&
        Array.isArray(pair[0]) &&
        pair[0].length === 3 &&
        Array.isArray(pair[1]) &&
        pair[1].length === 3
      ) {
        _colorCache.set(vid, toPalette(pair[0], pair[1]));
      }
    }
  } catch {
    // ignore storage read errors
  }
}

function persistColorToStorage(videoID: string, palette: ArtworkColorPalette): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const entries = Array.from(_colorCache.entries());
    const trimmed =
      entries.length > COLOR_STORAGE_MAX
        ? entries.slice(entries.length - COLOR_STORAGE_MAX)
        : entries;
    if (entries.length > COLOR_STORAGE_MAX) {
      _colorCache.clear();
      for (const [k, v] of trimmed) _colorCache.set(k, v);
    }
    const serialized: Record<string, [[number, number, number], [number, number, number]]> = {};
    for (const [k, v] of trimmed) {
      serialized[k] = [v.primary, v.secondary];
    }
    serialized[videoID] = [palette.primary, palette.secondary];
    localStorage.setItem(COLOR_STORAGE_KEY, JSON.stringify(serialized));
  } catch {
    // ignore storage quota errors
  }
}

export function getCachedArtworkPalette(videoID: string): ArtworkColorPalette | null {
  loadColorCacheFromStorage();
  return _colorCache.get(videoID) ?? null;
}

function toPalette(
  primary: [number, number, number],
  secondary: [number, number, number]
): ArtworkColorPalette {
  return {
    primary,
    secondary,
    primaryRgb: `rgb(${primary[0]}, ${primary[1]}, ${primary[2]})`,
    secondaryRgb: `rgb(${secondary[0]}, ${secondary[1]}, ${secondary[2]})`,
  };
}

export function getFallbackArtworkPalette(videoID: string): ArtworkColorPalette {
  let hash = 0;
  for (let i = 0; i < videoID.length; i++) {
    hash = (hash * 31 + videoID.charCodeAt(i)) | 0;
  }
  const idx = Math.abs(hash) % FALLBACK_PALETTES.length;
  const [p, s] = FALLBACK_PALETTES[idx];
  return toPalette(p, s);
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h / 6, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [
    Math.round(hue2rgb(p, q, h + 1 / 3) * 255),
    Math.round(hue2rgb(p, q, h) * 255),
    Math.round(hue2rgb(p, q, h - 1 / 3) * 255),
  ];
}

function enhanceForAmbient(rgb: [number, number, number], lighten = false): [number, number, number] {
  const [h, s, l] = rgbToHsl(rgb[0], rgb[1], rgb[2]);
  const boostedS = Math.min(0.92, Math.max(0.55, s * 1.18));
  const targetL = lighten
    ? Math.min(0.72, Math.max(0.54, l + 0.14))
    : Math.min(0.62, Math.max(0.42, l));
  return hslToRgb(h, boostedS, targetL);
}

/**
 * Extracts vibrant primary & secondary colors from an artwork URL using a tiny 16x16 canvas (<5ms).
 * Automatically falls back to a deterministic vivid palette if CORS blocks pixel reads.
 */
export async function extractArtworkColors(
  imageUrl: string,
  videoID: string
): Promise<ArtworkColorPalette> {
  loadColorCacheFromStorage();
  const cached = _colorCache.get(videoID);
  if (cached) return cached;

  const fallback = getFallbackArtworkPalette(videoID);
  if (typeof document === 'undefined' || !imageUrl) {
    return fallback;
  }

  return new Promise<ArtworkColorPalette>((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';

    const finish = (palette: ArtworkColorPalette) => {
      _colorCache.set(videoID, palette);
      persistColorToStorage(videoID, palette);
      resolve(palette);
    };

    img.onload = () => {
      try {
        const size = 16;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          finish(fallback);
          return;
        }
        ctx.drawImage(img, 0, 0, size, size);
        const { data } = ctx.getImageData(0, 0, size, size);

        const buckets = new Map<
          string,
          { r: number; g: number; b: number; count: number; scoreSum: number }
        >();

        for (let i = 0; i < data.length; i += 4) {
          const a = data[i + 3];
          if (a < 180) continue;
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];

          const [, s, l] = rgbToHsl(r, g, b);
          // Skip near-black, washed-out white, and dull gray pixels
          if (l < 0.14 || l > 0.88 || s < 0.18) continue;

          const weight = s * 1.6 + (1 - Math.abs(l - 0.5)) * 0.9;
          const key = `${r >> 5}_${g >> 5}_${b >> 5}`;
          const prev = buckets.get(key);
          if (prev) {
            prev.r += r;
            prev.g += g;
            prev.b += b;
            prev.count += 1;
            prev.scoreSum += weight;
          } else {
            buckets.set(key, { r, g, b, count: 1, scoreSum: weight });
          }
        }

        if (buckets.size === 0) {
          finish(fallback);
          return;
        }

        const ranked = Array.from(buckets.values()).sort((a, b) => b.scoreSum - a.scoreSum);
        const top = ranked[0];
        const rawPrimary: [number, number, number] = [
          Math.round(top.r / top.count),
          Math.round(top.g / top.count),
          Math.round(top.b / top.count),
        ];

        // Pick a second distinct vibrant bucket if available; otherwise derive a lighter companion tone
        let rawSecondary: [number, number, number] | null = null;
        for (let i = 1; i < ranked.length; i++) {
          const cand = ranked[i];
          const cr = Math.round(cand.r / cand.count);
          const cg = Math.round(cand.g / cand.count);
          const cb = Math.round(cand.b / cand.count);
          const dist =
            Math.abs(cr - rawPrimary[0]) +
            Math.abs(cg - rawPrimary[1]) +
            Math.abs(cb - rawPrimary[2]);
          if (dist >= 95) {
            rawSecondary = [cr, cg, cb];
            break;
          }
        }

        const primary = enhanceForAmbient(rawPrimary, false);
        const secondary = rawSecondary
          ? enhanceForAmbient(rawSecondary, true)
          : enhanceForAmbient(rawPrimary, true);

        finish(toPalette(primary, secondary));
      } catch {
        // SecurityError when image host does not send CORS headers
        finish(fallback);
      }
    };

    img.onerror = () => finish(fallback);
    img.src = imageUrl;
  });
}
