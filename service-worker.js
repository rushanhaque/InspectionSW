/* Service worker — offline app shell for the Quality Inspection app.
   Bump CACHE_VERSION whenever any cached file changes to force an update. */

const CACHE_VERSION = "qc-inspection-v6";

// Essential shell — install is all-or-nothing for these. If any fails to fetch
// (e.g. a transient 502 mid-deploy), the new SW is discarded and the previous
// good cache is kept, so users never end up with a broken half-cached app.
const ESSENTIAL = [
  "./",
  "./index.html",
  "./app.js",
  "./styles.css",
  "./manifest.webmanifest",
  "./vendor/jspdf.umd.min.js",
];

// Non-critical — best-effort; a missing icon must not fail the install.
const OPTIONAL = [
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon.png",
  "./icons/favicon-64.png",
];

// Files whose freshness matters: serve network-first so a deploy is picked up on
// the next load (with cache fallback when offline).
const NETWORK_FIRST = /\/(app\.js|styles\.css|index\.html)(\?.*)?$/;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then((cache) =>
        cache.addAll(ESSENTIAL).then(() =>
          Promise.all(OPTIONAL.map((url) =>
            cache.add(url).catch((e) => console.warn("SW: could not cache", url, e))
          ))
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// Network-first with a timeout + cache fallback. Treats HTTP errors and
// captive-portal redirects as failures so the cached shell wins.
function networkFirst(req, fallbackKey) {
  return (async () => {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 3500);
      let res;
      try {
        res = await fetch(req, { signal: ctrl.signal });
      } finally {
        clearTimeout(t);
      }
      if (!res || !res.ok || res.redirected) throw new Error("bad response");
      if (res.type === "basic") {
        const copy = res.clone();
        caches.open(CACHE_VERSION).then((c) => c.put(req, copy)).catch(() => {});
      }
      return res;
    } catch (e) {
      const cached = await caches.match(req);
      if (cached) return cached;
      if (fallbackKey) {
        return (await caches.match(fallbackKey)) || (await caches.match("./"));
      }
      throw e;
    }
  })();
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;

  // App-shell navigations → network-first, fall back to the cached shell.
  if (req.mode === "navigate") {
    event.respondWith(networkFirst(req, "./index.html"));
    return;
  }

  if (sameOrigin) {
    // Versioned code/markup → network-first so updates are picked up quickly.
    if (NETWORK_FIRST.test(url.pathname)) {
      event.respondWith(networkFirst(req, null));
      return;
    }
    // Other same-origin assets (icons, vendor jsPDF) → stale-while-revalidate.
    event.respondWith(
      caches.match(req).then((cached) => {
        const network = fetch(req).then((res) => {
          if (res && res.status === 200 && res.type === "basic") {
            const copy = res.clone();
            caches.open(CACHE_VERSION).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        }).catch(() => cached);
        return cached || network;
      })
    );
    return;
  }

  // Cross-origin (e.g. CDN jsPDF fallback): cache-first, then network.
  // Never cache opaque responses — their real status is unknowable, so a broken
  // 0-byte/error body could otherwise be served forever.
  event.respondWith(
    caches.match(req).then((cached) => cached || fetch(req).then((res) => {
      if (res && res.status === 200 && res.type !== "opaque") {
        const copy = res.clone();
        caches.open(CACHE_VERSION).then((c) => c.put(req, copy)).catch(() => {});
      }
      return res;
    }).catch(() => cached))
  );
});
