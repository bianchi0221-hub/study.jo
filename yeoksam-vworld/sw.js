/* yeoksam-vworld lightweight pass-through service worker.
 * Purpose: satisfy Chrome Android's installability requirement (a registered
 * SW with a fetch handler). Deliberately network-first with NO precache and
 * NO aggressive caching of app assets, so every reload gets the latest
 * index.html right away. Only the last successful navigation (the app shell)
 * is kept as an offline fallback. */
var SHELL_CACHE = 'vworld-shell-v1';

self.addEventListener('install', function () {
  self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    self.clients.claim().then(function () {
      return caches.keys().then(function (keys) {
        return Promise.all(
          keys
            .filter(function (k) { return k !== SHELL_CACHE; })
            .map(function (k) { return caches.delete(k); })
        );
      });
    })
  );
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;

  // Network-first pass-through: always try the live network first.
  event.respondWith(
    fetch(req)
      .then(function (res) {
        // Keep only a copy of the last navigation response as an offline fallback.
        if (req.mode === 'navigate' && res && res.ok) {
          var copy = res.clone();
          caches.open(SHELL_CACHE).then(function (c) {
            c.put(req, copy).catch(function () {});
          }).catch(function () {});
        }
        return res;
      })
      .catch(function () {
        // Offline: try the exact request, then the app shell.
        return caches.match(req).then(function (hit) {
          if (hit) return hit;
          return caches.match('./').then(function (shell) {
            return shell || Response.error();
          });
        });
      })
  );
});
