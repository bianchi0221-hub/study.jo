/* korea-flight-map 초경량 Service Worker (PWA 설치 요건용) — v3.3.1(kfm-pwa-v12).
 * 원칙: network-first. 앱 셸과 정적 로컬 파일만 캐시하고,
 * 외부 요청(Esri / Cesium CDN·ion / VWorld / Nominatim 등)과 쿼리스트링(?ion=, ?key= ...)은
 * 절대 가로채거나 캐시하지 않는다.
 * v3.3: 🚁 아파치 모듈(apache.js) + assets/apache.glb를 설치 시 프리캐시에 추가.
 * v3.3.1: 아파치 3인칭 체이스 카메라·상단/하단 HUD 겹침 수정 배포 — 캐시 갱신. */
var CACHE = 'kfm-pwa-v12';
var PRECACHE = ['./', './index.html', './apache.js', './assets/apache.glb', './manifest.webmanifest'];

self.addEventListener('install', function (event) {
  self.skipWaiting();
  try {
    if (event && event.waitUntil) {
      event.waitUntil(caches.open(CACHE).then(function (c) { return c.addAll(PRECACHE); }).catch(function () {}));
    }
  } catch (e) {}
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); })
      );
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;

  var url;
  try { url = new URL(req.url); } catch (err) { return; }

  // 1) 외부(다른 출처) 요청: Esri, Cesium CDN/ion, VWorld, Nominatim 등 — 손대지 않음
  if (url.origin !== self.location.origin) return;
  // 2) 쿼리스트링이 붙은 요청(?ion=..., ?key=...) — 캐시 금지, 통과
  if (url.search) return;

  // 3) 이 앱의 범위(.../korea-flight-map/) 안에서 허용된 경로만 처리
  var scopePath = new URL('./', self.location.href).pathname;
  if (url.pathname.indexOf(scopePath) !== 0) return;
  var rel = url.pathname.slice(scopePath.length);
  var isShell = (rel === '' || rel === 'index.html');
  var allowed = isShell || rel === 'apache.js' || rel === 'manifest.webmanifest' ||
                rel.indexOf('icons/') === 0 || rel.indexOf('assets/') === 0;
  if (!allowed) return;

  // network-first: 항상 최신을 먼저 받고, 성공하면 복사본만 남긴다
  event.respondWith(
    fetch(req).then(function (res) {
      if (res && res.ok && res.type === 'basic') {
        var copy = res.clone();
        caches.open(CACHE).then(function (c) {
          c.put(req, copy).catch(function () {});
        }).catch(function () {});
      }
      return res;
    }).catch(function () {
      // 오프라인일 때만 캐시 폴백
      return caches.match(req).then(function (hit) {
        if (hit) return hit;
        if (isShell) {
          return caches.match('./').then(function (shell) {
            return shell || caches.match('./index.html');
          }).then(function (r) { return r || Response.error(); });
        }
        return Response.error();
      });
    })
  );
});
