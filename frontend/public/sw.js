// Lifecycle shared by the generated Workbox worker and older PWA registrations.
self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const build = '__BINMUSIC_BUILD__';
    if (/^\d+\.\d+\.\d+\+/.test(build)) {
      const activePages = `binmusic-v${build}-pages`;
      const names = await caches.keys();
      await Promise.allSettled(names
        .filter((name) => name.startsWith('binmusic-v') && name.endsWith('-pages') && name !== activePages)
        .map((name) => caches.delete(name)));
    }
    await self.clients.claim();
  })());
});
