const CACHE_NAME = "etf-dca-pwa-v12";

const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./manifest.json",
  "./assets/icon-192.svg",
  "./assets/icon-512.svg",
  "./assets/css/style.css",
  "./assets/js/firebase-config.js",
  "./assets/js/rebalancing.js",
  "./assets/js/charts.js",
  "./assets/js/glossary.js",
  "./assets/js/app.js"
];

const DATA_PATHS = [
  "data/core_market.json",
  "data/radar_signals.json",
  "data/longterm_ts.json",
  "data/market_news.json",
  "data/ai_allocation.json",
  "data/tax_rules.json"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // Never intercept Firebase, Google Auth, or external CDN requests
  if (url.origin !== self.location.origin) {
    return;
  }

  const isDataRequest = DATA_PATHS.some((p) => url.pathname.endsWith(p));

  if (isDataRequest) {
    // Network-first for market/tax JSON data with cache fallback
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => caches.match(request))
    );
    return;
  }

  // Stale-while-revalidate / cache-first for static app shell
  event.respondWith(
    caches.match(request).then((cached) => {
      const networkFetch = fetch(request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => cached);

      return cached || networkFetch;
    })
  );
});
