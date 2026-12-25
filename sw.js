/**
 * レッスン・再訪問記録アプリ（Lesson・return visit-app） Service Worker
 * - アプリ本体：ネット優先（更新がすぐ反映）、圏外ならキャッシュで起動
 * - CDN（アイコン・フォント・地図ライブラリ）：キャッシュ優先
 * - 地図タイル：見た範囲をキャッシュ（上限あり）
 * - 住所検索などのAPI：キャッシュしない
 * アプリを更新したら APP_VERSION を変えてください。
 */
const APP_VERSION = '2026-12-26-v10';
const APP_CACHE = `revisit-app-${APP_VERSION}`;
const CDN_CACHE = 'revisit-cdn-v1';
const TILE_CACHE = 'revisit-tiles-v1';
const MAX_TILES = 600;
const NETWORK_TIMEOUT_MS = 4000;

const APP_SHELL = [
    './',
    './index.html',
    './app.css',
    './app.js',
    './manifest.webmanifest',
    './icon-192.png',
    './icon-512.png',
    './apple-touch-icon.png'
];

const CDN_HOSTS = ['cdnjs.cloudflare.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];
const TILE_HOST = 'cyberjapandata.gsi.go.jp';

self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(APP_CACHE)
            // ブラウザの一時保存を通さず、必ずサーバーから最新を取得
            .then(cache => cache.addAll(APP_SHELL.map(url => new Request(url, { cache: 'reload' }))))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', event => {
    event.waitUntil(
        caches.keys()
            .then(keys => Promise.all(
                keys.filter(k => k.startsWith('revisit-app-') && k !== APP_CACHE).map(k => caches.delete(k))
            ))
            .then(() => self.clients.claim())
    );
});

function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout')), ms);
        promise.then(
            value => { clearTimeout(timer); resolve(value); },
            err => { clearTimeout(timer); reject(err); }
        );
    });
}

// ネット優先（電波が弱いときは一定時間でキャッシュに切り替え）
async function networkFirst(request) {
    const cache = await caches.open(APP_CACHE);
    // no-cache：毎回サーバーに更新の有無を確認（更新がなければ通信はごくわずか）
    const network = fetch(new Request(request, { cache: 'no-cache' })).then(response => {
        if (response.ok) cache.put(request, response.clone());
        return response;
    });
    try {
        return await withTimeout(network, NETWORK_TIMEOUT_MS);
    } catch (e) {
        const cached = await cache.match(request, { ignoreSearch: true })
            || (request.mode === 'navigate' ? await cache.match('./index.html') : null);
        if (cached) return cached;
        return network; // キャッシュも無ければネットの結果を待つ
    }
}

async function cacheFirst(request, cacheName, maxEntries) {
    const cache = await caches.open(cacheName);
    const cached = await cache.match(request);
    if (cached) return cached;
    const response = await fetch(request);
    if (response.ok || response.type === 'opaque') {
        await cache.put(request, response.clone());
        if (maxEntries) trimCache(cache, maxEntries);
    }
    return response;
}

async function trimCache(cache, maxEntries) {
    const keys = await cache.keys();
    const excess = keys.length - maxEntries;
    for (let i = 0; i < excess; i++) await cache.delete(keys[i]);
}

self.addEventListener('fetch', event => {
    const request = event.request;
    if (request.method !== 'GET') return;
    const url = new URL(request.url);

    if (url.origin === self.location.origin) {
        event.respondWith(networkFirst(request));
        return;
    }
    if (CDN_HOSTS.includes(url.hostname)) {
        event.respondWith(cacheFirst(request, CDN_CACHE));
        return;
    }
    if (url.hostname === TILE_HOST && url.pathname.startsWith('/xyz/')) {
        event.respondWith(cacheFirst(request, TILE_CACHE, MAX_TILES));
    }
    // それ以外（住所検索・建物検索などのAPI）はそのままネットへ
});
