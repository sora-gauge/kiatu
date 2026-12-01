// アプリの部品だけを手元に残す（気圧のデータは毎回取りに行く・失敗したらページが前のデータを出す）
const CACHE = 'kiatu-v15';
const FILES = ['./', 'index.html', 'style.css?v=15', 'app.js?v=15', 'manifest.json', 'icons/icon-192.png', 'icons/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;
  // 新しい版を先に取りに行き、つながらない時だけ手元の物
  e.respondWith(
    // cache:'no-cache'＝ブラウザが覚えている古い版を使わず、毎回新しいか聞きに行く
    fetch(e.request, { cache: 'no-cache' })
      .then((r) => { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); return r; })
      .catch(() => caches.match(e.request))
  );
});
