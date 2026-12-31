const CACHE_NAME = "sterzing-wetter-v3";
const PRECACHE_URLS = [
  "./",
  "./index.html",
  "./app.js",
  "./manifest.webmanifest",
  "./icon.svg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS))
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
  const req = event.request;
  if (req.method !== "GET") {
    return;
  }

  const reqUrl = new URL(req.url);
  if (reqUrl.origin !== self.location.origin) {
    return;
  }

  // Network-first mit Cache-Fallback (z. B. am Berg mit schwachem Mobilfunknetz).
  event.respondWith(
    fetch(req)
      .then((networkResponse) => {
        if (networkResponse && networkResponse.ok) {
          const clone = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(req, clone).catch(() => {});
          });
        }
        return networkResponse;
      })
      .catch(async () => {
        const cached = await caches.match(req, { ignoreSearch: true });
        if (cached) {
          const headers = new Headers(cached.headers);
          headers.set("X-From-SW-Cache", "1");
          return new Response(cached.body, {
            status: cached.status,
            statusText: cached.statusText,
            headers
          });
        }
        if (req.mode === "navigate") {
          const fallbackIndex = await caches.match("./index.html");
          if (fallbackIndex) {
            return fallbackIndex;
          }
        }
        return new Response("Offline – keine zwischengespeicherten Daten verfügbar.", {
          status: 503,
          headers: { "Content-Type": "text/plain; charset=utf-8" }
        });
      })
  );
});
