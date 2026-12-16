/* Budget service worker: makes the app installable and opens the last version when offline.
   Network first, always: an online visit gets the latest deploy; the cache is only a fallback. */
const CACHE = "budget-v1"; /* no-cache: the browser asks the server every time, so a new version shows at once */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return; // banks, Supabase, fonts: untouched
  e.respondWith(
    fetch(req, { cache: "no-cache" }).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req).then((r) => r || caches.match("./")))
  );
});
