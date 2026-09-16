const CACHE_NAME = 'yt-downloader-shell-v1';
// sw.js 기준 상대 경로. GitHub Pages 프로젝트 사이트(하위 경로)에서도 동작하도록 절대 경로를 쓰지 않는다.
const SHELL_FILES = ['./', './style.css', './script.js', './manifest.json'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_FILES))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
    )
  );
  self.clients.claim();
});

// 앱 셸(정적 파일)만 캐시한다. 다운로드 요청은 POST라 여기서 자동으로 걸러진다.
self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  event.respondWith(
    caches.match(request).then((cached) => cached || fetch(request))
  );
});
