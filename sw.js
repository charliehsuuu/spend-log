// 離線快取：自己的檔案「先抓網路、失敗才用快取」（有新版會立刻更新）；
// 有版本號的 CDN 檔（Chart.js、Firebase SDK）「先用快取」。帳本資料不經過這裡。
const CACHE = 'spend-log-v23';
const SHELL = [
  './',
  './index.html',
  './budget.js',
  './meals.js',
  './confirm.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];
const CDN = [
  /^https:\/\/cdn\.jsdelivr\.net\/npm\/chart\.js@/,
  /^https:\/\/www\.gstatic\.com\/firebasejs\/\d/,
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  if (url.origin === self.location.origin) {
    e.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('./index.html')))
    );
    return;
  }

  if (CDN.some((re) => re.test(req.url))) {
    e.respondWith(
      caches.match(req).then((hit) => hit || fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      }))
    );
  }
  // 其他（Firebase 登入、資料庫）不攔截
});
