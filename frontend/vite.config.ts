import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

const APP_BUILD_ID = Date.now().toString();

const VERSION_BASE_COMMIT = 63; // Commit baseline before switching to 1..10 patch rollover
const VERSION_BASE_MAJOR = 2;
const VERSION_BASE_MINOR = 4;
const VERSION_MAX_PATCH = 10;
const VERSION_MAX_MINOR = 10;

function resolveAutoVersion(): string {
  try {
    const raw = execSync('git rev-list --count HEAD', {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
    if (/^\d+$/.test(raw)) {
      const commitCount = Number(raw);
      const step = Math.max(1, commitCount - VERSION_BASE_COMMIT);
      const idx = step - 1;
      const patch = (idx % VERSION_MAX_PATCH) + 1; // 1..10
      const totalMinor = VERSION_BASE_MINOR + Math.floor(idx / VERSION_MAX_PATCH);
      const major = VERSION_BASE_MAJOR + Math.floor(totalMinor / (VERSION_MAX_MINOR + 1));
      const minor = totalMinor % (VERSION_MAX_MINOR + 1);
      return `${major}.${minor}.${patch}`;
    }
  } catch {
    // fallback if git is unavailable
  }
  return `${VERSION_BASE_MAJOR}.${VERSION_BASE_MINOR}.1`;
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
        skipWaiting: true,
        clientsClaim: true,
        cleanupOutdatedCaches: true,
        // Only precache content-hashed /assets/* files & icons (never index.html or version.json)
        globPatterns: ['assets/**/*.{js,css}', 'icons/**/*.png'],
        navigateFallback: null,
        runtimeCaching: [
          {
            urlPattern: /\/version\.json$/i,
            handler: 'NetworkOnly',
          },
          {
            urlPattern: ({ request }) => request.mode === 'navigate',
            handler: 'NetworkFirst',
            options: {
              cacheName: 'pages-cache',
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
