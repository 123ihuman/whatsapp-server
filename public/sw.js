const CACHE_NAME = 'whatsapp-clone-v1';
const urlsToCache = [
    '/',
    '/index.html'
];

// Install event: Download and cache the app shell
self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then(cache => {
                console.log('Opened cache');
                return cache.addAll(urlsToCache);
            })
    );
});

// Fetch event: Intercept network requests and serve from cache if offline
self.addEventListener('fetch', event => {
    event.respondWith(
        caches.match(event.request)
            .then(response => {
                // Return cached version if found, otherwise fetch from network
                if (response) {
                    return response;
                }
                return fetch(event.request);
            })
        );
});