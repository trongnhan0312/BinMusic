import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

const APP_BUILD_ID = Date.now().toString();

function resolveAutoVersion(): string {
  const candidates = [
    path.resolve(__dirname, '..', 'version.json'),
    path.resolve(__dirname, 'public', 'version.json'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        const parsed = JSON.parse(fs.readFileSync(candidate, 'utf-8')) as { version?: string };
        if (parsed?.version && /^\d+\.\d+\.\d+$/.test(parsed.version.trim())) {
          return parsed.version.trim();
        }
      }
    } catch {
      // try next candidate
    }
  }
  try {
    const versionTsPath = path.resolve(__dirname, 'src', 'version.ts');
    if (fs.existsSync(versionTsPath)) {
      const m = fs.readFileSync(versionTsPath, 'utf-8').match(/APP_VERSION\s*=\s*["'](\d+\.\d+\.\d+)["']/);
      if (m?.[1]) return m[1];
    }
  } catch {
    // ignore
  }
  return '1.0.0';
}

const APP_VERSION = resolveAutoVersion();

function versionJsonPlugin(buildId: string, version: string): Plugin {
  return {
    name: 'binmusic-version-json',
    writeBundle(options) {
      const outDir = options.dir || path.resolve(__dirname, 'dist');
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(
        path.join(outDir, 'version.json'),
        JSON.stringify({ buildId, version }, null, 2),
        'utf-8'
      );
    },
  };
}

export default defineConfig({
  define: {
    __APP_BUILD_ID__: JSON.stringify(APP_BUILD_ID),
    __APP_VERSION__: JSON.stringify(APP_VERSION),
  },
  plugins: [
    react(),
    versionJsonPlugin(APP_BUILD_ID, APP_VERSION),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: [
        'apple-touch-icon.png',
        'apple-touch-icon-precomposed.png',
        'favicon.png',
        'icons/icon-192.png',
        'icons/icon-512.png',
      ],
      manifest: {
        name: 'BinMusic',
        short_name: 'BinMusic',
        description: 'Nghe nhạc YouTube không quảng cáo, phát nền & hỗ trợ CarPlay Now Playing.',
        theme_color: '#0A0B0C',
        background_color: '#0A0B0C',
        display: 'standalone',
        orientation: 'portrait',
        start_url: '/',
        scope: '/',
        icons: [
          {
            src: '/icons/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
            purpose: 'any',
          },
          {
            src: '/icons/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any',
          },
        ],
      },
      workbox: {
        cacheId: `binmusic-v${APP_VERSION}`,
        skipWaiting: true,
        clientsClaim: true,
        cleanupOutdatedCaches: true,
        // Only precache content-hashed /assets/* files & icons (never index.html or version.json)
        globPatterns: ['assets/**/*.{js,css}', 'icons/**/*.png'],
        navigateFallback: null,
        runtimeCaching: [
          {
            urlPattern: /\/(version\.json|api\/version)$/i,
            handler: 'NetworkOnly',
          },
          {
            urlPattern: ({ request }) => request.mode === 'navigate',
            handler: 'NetworkFirst',
            options: {
              cacheName: `binmusic-v${APP_VERSION}-pages`,
              networkTimeoutSeconds: 4,
              expiration: {
                maxEntries: 10,
                maxAgeSeconds: 60 * 60 * 24,
              },
            },
          },
          {
            urlPattern: /\/(manifest\.webmanifest|manifest\.json)$/i,
            handler: 'NetworkFirst',
            options: {
              cacheName: 'manifest-cache',
              networkTimeoutSeconds: 3,
              expiration: {
                maxEntries: 4,
                maxAgeSeconds: 60 * 60 * 24,
              },
            },
          },
          {
            urlPattern: /^\/ads\/.*\.mp3$/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'ads-audio-cache',
              expiration: {
                maxEntries: 10,
                maxAgeSeconds: 60 * 60 * 24 * 30,
              },
            },
          },
          {
            urlPattern: /^\/api\/.*/i,
            handler: 'NetworkOnly',
          },
          {
            urlPattern: /^https:\/\/i\.ytimg\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'yt-thumbnails',
              expiration: {
                maxEntries: 120,
                maxAgeSeconds: 60 * 60 * 24 * 7,
              },
            },
          },
        ],
      },
    }),
  ],
  server: {
    host: true,
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true,
      },
    },
  },
});
