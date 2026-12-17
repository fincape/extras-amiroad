/* Service worker — guarda a shell para funcionar offline.
 * Estratégia network-first: com rede usa sempre a versão mais recente
 * (e atualiza a cache); sem rede responde da cache. */
var CACHE = 'ponto-e-extras-v13';
var ASSETS = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'js/core.js',
  'js/store.js',
  'js/app.js',
  'js/excel.js',
  'js/drive-config.js',
  'js/drive.js',
  'js/pwa-bridge.js',
  'privacy.html',
  'js/vendor/fflate.js',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png',
  'icons/favicon-32.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) { return cache.addAll(ASSETS); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k !== CACHE; })
        .map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') { return; }
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) { return; }
  event.respondWith(
    fetch(req, { cache: 'no-cache' }).then(function (resp) {
      if (resp && resp.ok) {
        var copy = resp.clone();
        caches.open(CACHE).then(function (cache) { cache.put(req, copy); });
      }
      return resp;
    }).catch(function () {
      return caches.match(req).then(function (hit) {
        if (hit) { return hit; }
        if (req.mode === 'navigate') { return caches.match('index.html'); }
        return new Response('Offline', { status: 503, statusText: 'Offline' });
      });
    })
  );
});
