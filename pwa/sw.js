const CACHE_NAME = 'intra-pwa-2.9.4-1';

const PRECACHE_URLS = [
  './',
  './index.html',
  './manifest.webmanifest?v=2.9.4',
  './css/app.css?v=2.9.4',
  './js/constants.js',
  './js/icons.js',
  './js/formatters.js',
  './js/ocrParsers.js',
  './js/storage.js',
  './js/telemetry.js',
  './js/geo.js',
  './js/api.js',
  './js/cameraAndScan.js',
  './js/app.js?v=2.9.4-1',
  './icons/apple-touch-icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/logo-mark.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

async function networkFirstWithTimeout(req, timeoutMs = 4000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(req, { cache: 'no-cache', signal: controller.signal });
    clearTimeout(timer);
    if (resp && resp.ok && resp.type === 'basic') {
      const clone = resp.clone();
      caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
    }
    return resp;
  } catch {
    clearTimeout(timer);
    const cached = await caches.match(req, { ignoreSearch: true });
    if (cached) return cached;
    if (req.mode === 'navigate') {
      return (await caches.match('./index.html', { ignoreSearch: true })) || Response.error();
    }
    return Response.error();
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);

  // Never cache live API, geocoders, or external CDNs
  if (
    url.hostname.includes('lantaservice.com') ||
    url.hostname.includes('openstreetmap.org') ||
    url.hostname.includes('komoot.io') ||
    url.hostname.includes('overpass-api.de') ||
    url.hostname.includes('mail.ru')
  ) {
    return;
  }

  if (url.origin !== self.location.origin) {
    return;
  }

  const isAppShellCode = req.mode === 'navigate' ||
    url.pathname.endsWith('/') ||
    /\.(html|css|js|mjs|webmanifest)$/i.test(url.pathname);

  if (isAppShellCode) {
    event.respondWith(networkFirstWithTimeout(req, 4000));
    return;
  }

  // Static image icons use cache-first with background refresh
  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((cached) => {
      const networkPromise = fetch(req, { cache: 'no-cache' })
        .then((resp) => {
          if (resp && resp.ok && resp.type === 'basic') {
            const clone = resp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
          }
          return resp;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(networkPromise);
        return cached;
      }
      return networkPromise.then((resp) => resp || caches.match('./index.html', { ignoreSearch: true }));
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification?.close();
  const taskId = Number(event.notification?.data?.taskId || 0);
  const targetUrl = taskId > 0 ? `./?openTask=${encodeURIComponent(String(taskId))}` : './';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          client.focus();
          if (taskId > 0) {
            client.postMessage({ type: 'OPEN_TASK', taskId });
          }
          return;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
