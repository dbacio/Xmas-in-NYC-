/* Service worker: offline support for the Xmas in NYC itinerary.
 *  - App shell (page, manifest, icons): precached; network-first for the page
 *    so edits deploy immediately, falling back to the cached copy offline.
 *  - Leaflet from unpkg/jsdelivr: cache-first (versioned URLs never change).
 *  - Map tiles: stale-while-revalidate, capped so the cache can't grow forever.
 * Bump VERSION to force clients to drop old caches.
 */
var VERSION = "v1";
var SHELL_CACHE = "xmas-nyc-shell-" + VERSION;
var LIB_CACHE = "xmas-nyc-lib-" + VERSION;
var TILE_CACHE = "xmas-nyc-tiles-" + VERSION;
var MAX_TILES = 600;

var SHELL_ASSETS = [
  "./",
  "./index.html",
  "./pwa.js",
  "./manifest.webmanifest",
  "./icons/icon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon.png"
];

var LIB_ASSETS = [
  "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css",
  "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"
];

var LIB_HOSTS = ["unpkg.com", "cdn.jsdelivr.net"];
var TILE_HOSTS = ["tile.openstreetmap.org", "server.arcgisonline.com", "tile.openstreetmap.fr"];

function hostMatches(host, list) {
  return list.some(function (h) { return host === h || host.endsWith("." + h); });
}

self.addEventListener("install", function (event) {
  event.waitUntil(
    Promise.all([
      caches.open(SHELL_CACHE).then(function (c) { return c.addAll(SHELL_ASSETS); }),
      // Library precache is best-effort: a CDN hiccup must not block install.
      caches.open(LIB_CACHE).then(function (c) {
        return Promise.all(LIB_ASSETS.map(function (url) {
          return fetch(url, { mode: "no-cors" })
            .then(function (res) { return c.put(url, res); })
            .catch(function () {});
        }));
      })
    ]).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (event) {
  var keep = [SHELL_CACHE, LIB_CACHE, TILE_CACHE];
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) {
        if (k.indexOf("xmas-nyc-") === 0 && keep.indexOf(k) === -1) return caches.delete(k);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

function trimCache(name, max) {
  return caches.open(name).then(function (cache) {
    return cache.keys().then(function (keys) {
      if (keys.length <= max) return;
      return Promise.all(keys.slice(0, keys.length - max).map(function (k) { return cache.delete(k); }));
    });
  });
}

function networkFirst(request, cacheName, fallbackUrl) {
  return fetch(request).then(function (res) {
    if (res && res.ok) {
      var copy = res.clone();
      caches.open(cacheName).then(function (c) { c.put(request, copy); });
    }
    return res;
  }).catch(function () {
    return caches.match(request, { ignoreSearch: true }).then(function (hit) {
      return hit || (fallbackUrl ? caches.match(fallbackUrl) : undefined) || Response.error();
    });
  });
}

function cacheFirst(request, cacheName) {
  return caches.match(request).then(function (hit) {
    if (hit) return hit;
    return fetch(request).then(function (res) {
      if (res && (res.ok || res.type === "opaque")) {
        var copy = res.clone();
        caches.open(cacheName).then(function (c) { c.put(request, copy); });
      }
      return res;
    });
  });
}

function staleWhileRevalidate(request, cacheName, max) {
  return caches.open(cacheName).then(function (cache) {
    return cache.match(request).then(function (hit) {
      var network = fetch(request).then(function (res) {
        if (res && (res.ok || res.type === "opaque")) {
          cache.put(request, res.clone()).then(function () { trimCache(cacheName, max); });
        }
        return res;
      }).catch(function () { return hit || Response.error(); });
      return hit || network;
    });
  });
}

self.addEventListener("fetch", function (event) {
  var req = event.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);

  if (req.mode === "navigate") {
    event.respondWith(networkFirst(req, SHELL_CACHE, "./index.html"));
    return;
  }
  if (url.origin === self.location.origin) {
    event.respondWith(networkFirst(req, SHELL_CACHE));
    return;
  }
  if (hostMatches(url.hostname, LIB_HOSTS)) {
    event.respondWith(cacheFirst(req, LIB_CACHE));
    return;
  }
  if (hostMatches(url.hostname, TILE_HOSTS)) {
    event.respondWith(staleWhileRevalidate(req, TILE_CACHE, MAX_TILES));
  }
});
