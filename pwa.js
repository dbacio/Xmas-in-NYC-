/* PWA bootstrap: service worker registration, persistent storage, offline badge. */
(function () {
  "use strict";
  var isHttp = /^https?:$/.test(location.protocol);

  // Offline cache for the page, Leaflet and viewed map tiles.
  if (isHttp && "serviceWorker" in navigator) {
    window.addEventListener("load", function () {
      navigator.serviceWorker.register("sw.js").catch(function () {});
    });
  }

  // Ask the browser not to evict our saved itinerary (localStorage + caches) under storage pressure.
  if (navigator.storage && navigator.storage.persist) {
    navigator.storage.persisted().then(function (already) {
      if (!already) return navigator.storage.persist();
    }).catch(function () {});
  }

  // Reflect connectivity in the header badge.
  function updateBadge() {
    var badge = document.getElementById("sync-badge");
    if (!badge) return;
    badge.textContent = navigator.onLine
      ? "✨ Ready & Saved Locally"
      : "📴 Offline — changes saved on this device";
  }
  window.addEventListener("online", updateBadge);
  window.addEventListener("offline", updateBadge);
  document.addEventListener("DOMContentLoaded", updateBadge);
})();
