const CACHE_NAME = 'whatsapp-clone-v2';   // bumped = forces fresh download
const urlsToCache = ['/', '/index.html'];

self.addEventListener('install', e => {
    self.skipWaiting();
    e.waitUntil(caches.open(CACHE_NAME).then(c => c.addAll(urlsToCache).catch(() => {})));
});

self.addEventListener('activate', e => {
    e.waitUntil((async () => {
        const keys = await caches.keys();
        await Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)));
        await self.clients.claim();   // take over open tabs immediately
    })());
});

self.addEventListener('fetch', e => {
    const url = new URL(e.request.url);
    // API + socket: ALWAYS network, never cached (so deploys show instantly)
    if (url.pathname.startsWith('/api') || url.pathname.startsWith('/socket.io')) {
        e.respondWith(fetch(e.request)); return;
    }
    // HTML: network-first, cache fallback (new version appears on next open)
    if (e.request.mode === 'navigate') {
        e.respondWith((async () => {
            try {
                const net = await fetch(e.request);
                const c = await caches.open(CACHE_NAME);
                c.put('/index.html', net.clone());
                return net;
            } catch (err) {
                return (await caches.match('/index.html')) || (await caches.match('/'));
            }
        })());
        return;
    }
    // other static files: cache-first
    e.respondWith(caches.match(e.request).then(r => r || fetch(e.request).then(resp => {
        const copy = resp.clone(); caches.open(CACHE_NAME).then(c => c.put(e.request, copy)); return resp;
    }).catch(() => caches.match(e.request))));
});