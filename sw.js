/* Офлайн-копия: сначала сеть, при её отсутствии или зависании — кэш. */
const CACHE = 'train12-v1';
const FILES = ['./', 'index.html', 'training-plan.html', 'nutrition-plan.html', 'sync.js'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const cached = await caches.match(req, { ignoreSearch: true });
    const fresh = fetch(req).then(r => {
      if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return r;
    });
    if (!cached) return fresh;
    fresh.catch(() => {});
    const slow = new Promise(resolve => setTimeout(resolve, 3500, cached));
    return Promise.race([fresh, slow]).catch(() => cached);
  })());
});
