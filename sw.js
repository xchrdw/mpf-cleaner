const CACHE_NAME = 'mpf-cleaner-v2';
const ASSETS = [
    './',
    './index.html',
    './app.js',
    './jpeg-mpf.js',
    './styles.css',
    './manifest.json',
    './icon.svg',
    './icon-192.png',
    './icon-512.png',
    './icon-maskable-512.png',
];

self.addEventListener('install', event => {
    event.waitUntil(
        caches
            .open(CACHE_NAME)
            .then(cache => cache.addAll(ASSETS))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', event => {
    event.waitUntil(
        caches
            .keys()
            .then(keys =>
                Promise.all(
                    keys.map(key => {
                        if (key !== CACHE_NAME) {
                            return caches.delete(key);
                        }
                        return undefined;
                    })
                )
            )
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', event => {
    const { request } = event;
    if (request.method !== 'GET') {
        return;
    }

    const requestUrl = new URL(request.url);
    if (requestUrl.origin !== self.location.origin) {
        return;
    }

    event.respondWith(
        caches.match(request).then(cachedResponse => {
            const networkPromise = fetch(request).then(async networkResponse => {
                if (networkResponse && networkResponse.ok && networkResponse.type === 'basic') {
                    try {
                        const cache = await caches.open(CACHE_NAME);
                        await cache.put(request, networkResponse.clone());
                    } catch {
                        // Ignore cache storage errors
                    }
                }
                return networkResponse;
            });

            if (cachedResponse) {
                event.waitUntil(networkPromise.catch(() => {}));
                return cachedResponse;
            }

            return networkPromise.catch(async () => {
                if (request.mode === 'navigate') {
                    const fallback = await caches.match('./index.html');
                    if (fallback) return fallback;
                }
                return Response.error();
            });
        })
    );
});
