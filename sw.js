const CACHE_NAME = 'daily-checklist-v4-3';
const ASSETS = [
  './',
  './index.html',
  './manifest.json'
];

// Install - cache assets
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS))
  );
  self.skipWaiting();
});

// Activate - clean old caches
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

// Fetch - 앱 파일은 캐시 즉시 응답 + 뒤에서 최신본 갱신 (stale-while-revalidate)
//   → 앱 켤 때 네트워크를 기다리지 않음. 새 버전은 다음 실행 때 반영
self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // Apps Script API 호출은 캐시하지 않음
  if (url.hostname.includes('script.google.com') || url.hostname.includes('googleapis.com') ||
      url.hostname.includes('googleusercontent.com')) {
    return; // 브라우저 기본 처리
  }
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;

  event.respondWith(
    caches.open(CACHE_NAME).then((cache) =>
      cache.match(req, { ignoreSearch: true }).then((cached) => {
        const network = fetch(req)
          .then((response) => {
            if (response.ok) cache.put(req, response.clone());
            return response;
          })
          .catch(() => cached);
        if (cached) {
          event.waitUntil(network);  // 백그라운드 갱신
          return cached;
        }
        return network;
      })
    )
  );
});
