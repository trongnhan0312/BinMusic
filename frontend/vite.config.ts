import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

const baseVersion = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../version.json'), 'utf8')).version as string;

export default defineConfig(({ command }) => {
  const builtAt = new Date().toISOString();
  const buildId = String(Date.parse(builtAt));
  const stamp = builtAt.replace(/[-:.]/g, '').replace('T', '-').replace('Z', '');
  const version = command === 'build' ? `${baseVersion}+${stamp}` : baseVersion;
  const versionFile = JSON.stringify({ version, built_at: builtAt, buildId }, null, 2) + '\n';
  const versionPlugin: Plugin = {
    name: 'binmusic-version-json',
    apply: 'build',
    writeBundle(options) {
      const output = options.dir || path.resolve(__dirname, 'dist');
      fs.writeFileSync(path.join(output, 'version.json'), versionFile);
      const lifecycleWorker = fs.readFileSync(path.resolve(__dirname, 'public/sw.js'), 'utf8');
      fs.writeFileSync(path.join(output, 'sw.js'), lifecycleWorker.replace('__BINMUSIC_BUILD__', version));
      const published = path.resolve(__dirname, 'public/version.json');
      const temporary = `${published}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, versionFile);
      fs.renameSync(temporary, published);
    },
  };

  return {
    define: {
      'import.meta.env.VITE_APP_VERSION': JSON.stringify(version),
    },
    plugins: [
      react({ babel: { plugins: [['babel-plugin-react-compiler', { target: '19' }]] } }),
      versionPlugin,
      VitePWA({
        registerType: 'autoUpdate',
        filename: 'binmusic-sw.js',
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
          theme_color: '#070B09',
          background_color: '#070B09',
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
          cacheId: `binmusic-v${version}`,
          importScripts: ['/sw.js'],
          skipWaiting: true,
          clientsClaim: true,
          cleanupOutdatedCaches: true,
          // Only precache content-hashed /assets/* files & icons (never index.html or version.json)
          globPatterns: ['assets/**/*.{js,css}', 'icons/**/*.png'],
          globIgnores: ['**/djAnalysis.worker-*.js'],
          navigateFallback: null,
          runtimeCaching: [
            {
              urlPattern: ({ sameOrigin, url }) => sameOrigin &&
                (url.pathname === '/version.json' || url.pathname.startsWith('/api/')),
              handler: 'NetworkOnly',
            },
            {
              urlPattern: ({ request }) => request.mode === 'navigate',
              handler: 'NetworkFirst',
              options: {
                cacheName: `binmusic-v${version}-pages`,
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
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(id)) return 'react-core';
          },
        },
      },
    },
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
  };
});
