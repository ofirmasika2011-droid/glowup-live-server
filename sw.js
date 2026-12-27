// GlowUp Live app: always loads the newest version from the server; the last copy is kept only for when there's no internet.
const CACHE = 'glowup-v1';
self.addEventListener('install', e => { self.skipWaiting(); e.waitUntil(caches.open(CACHE).then(c => c.add('/')).catch(() => {})); });
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  if (e.request.mode !== 'navigate') return; // everything else goes straight to the network
  e.respondWith(fetch(e.request).then(r => { if (r.ok && new URL(e.request.url).pathname === '/') { const c = r.clone(); caches.open(CACHE).then(k => k.put('/', c)); } return r; })
    .catch(() => caches.match('/').then(r => r || Response.error())));
});
