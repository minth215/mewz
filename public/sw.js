const CACHE_NAME = 'muse-v17';
// sw.js 기준 상대 경로. GitHub Pages 프로젝트 사이트(하위 경로)에서도 동작하도록 절대 경로를 쓰지 않는다.
const SHELL_FILES = [
  './',
  './index.html',
  './piano.css',
  './piano.js',
  './metronome.js',
  './score.js',
  './recorder.js',
  './vendor/abcjs-basic-min.js',
  './manifest.json',
  './fonts/paperlogy.css',
  './fonts/Paperlogy-4Regular.woff2',
  './fonts/Paperlogy-6SemiBold.woff2',
  './fonts/Paperlogy-7Bold.woff2',
  './icons/muse-icon-4a.svg',
  './icons/muse-icon-4a-180.png',
  './icons/muse-icon-4a-192.png',
  './icons/muse-icon-4a-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_FILES)));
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

// 네트워크 우선: 새로 배포한 버전이 바로 반영되고, 오프라인일 때만 캐시를 쓴다.
// GitHub Pages는 파일을 10분간 HTTP 캐시하므로 cache: 'no-cache'로 매번 서버에 확인한다.
self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;

  event.respondWith(
    fetch(request.url, { cache: 'no-cache', credentials: 'same-origin' })
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(() => caches.match(request).then((cached) => cached || caches.match('./')))
  );
});
