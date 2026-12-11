import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const INDEX_PATH = path.resolve(process.cwd(), "index.html");
const HTML = fs.readFileSync(INDEX_PATH, "utf8");

function extractInlineScript(html) {
  const matches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(matches.length >= 1, "index.html must contain an inline <script>");
  return matches[matches.length - 1][1];
}

/**
 * DOM + Leaflet test harness that executes the real index.html script and
 * simulates Leaflet's flyTo/moveend/autoPan lifecycle, dual-CDN async CSS/JS
 * loading, tile events, timers, popups, and DOM state transitions.
 */
function createAppHarness({
  provideLeaflet = true,
  autoLoadCss = true,
  onAppendHeadNode = null,
  initialItems = null,
  protocol = "https:",
  geolocation = null
} = {}) {
  const scriptSrc = extractInlineScript(HTML);

  const elementsById = new Map();
  const docListeners = new Map();
  const headChildren = [];
  const timers = [];
  let nextTimerId = 1;

  function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
      add(c) { set.add(c); },
      remove(c) { set.delete(c); },
      contains(c) { return set.has(c); },
      toString() { return [...set].join(" "); }
    };
  }

  function makeEl(id, initialClasses = []) {
    let html = "";
    const attrs = new Map();
    let sidebarRows = [];
    const el = {
      id,
      style: {},
      className: initialClasses.join(" "),
      classList: makeClassList(initialClasses),
      textContent: "",
      children: [],
      get innerHTML() { return html; },
      set innerHTML(val) {
        html = String(val);
        // Track persistent sidebar row objects per render so .active toggles are observable
        const pins = [...html.matchAll(/class="sidebar-row[^"]*"[^>]*data-pin="([^"]+)"/g)].map((m) => m[1]);
        sidebarRows = pins.map((pin) => {
          const isActive = new RegExp(`class="sidebar-row[^"]*\\bactive\\b[^"]*"[^>]*data-pin="${pin}"`).test(html);
          const row = makeEl("", isActive ? ["sidebar-row", "active"] : ["sidebar-row"]);
          row.setAttribute("data-pin", pin);
          return row;
        });

        // Register/unregister live-map-* containers found in rendered HTML
        for (const key of ["day", "all", "sandbox"]) {
          const mapId = `live-map-${key}`;
          if (html.includes(`id="${mapId}"`)) {
            if (!elementsById.has(mapId)) {
              elementsById.set(mapId, makeEl(mapId));
            }
          } else if (
            (id === "view-daymap" && key === "day") ||
            (id === "view-allmap" && key === "all") ||
            (id === "modal-root" && key === "sandbox")
          ) {
            elementsById.delete(mapId);
          }
        }
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      appendChild(child) { this.children.push(child); return child; },
      removeChild(child) {
        const i = this.children.indexOf(child);
        if (i !== -1) this.children.splice(i, 1);
      },
      addEventListener() {},
      querySelectorAll(selector) {
        if (selector === ".sidebar-row[data-pin]") return sidebarRows;
        return [];
      },
      closest() { return null; }
    };
    if (id) elementsById.set(id, el);
    return el;
  }

  for (const id of [
    "toast-wrap", "sandbox-count-chip", "stat-schedule-summary",
    "stat-sandbox-summary", "user-name-label", "day-filter-bar",
    "tab-schedule", "tab-daymap", "tab-allmap", "tab-table",
    "view-schedule", "view-daymap", "view-allmap", "view-table",
    "filter-status-all", "filter-status-confirmed", "snow-status-label"
  ]) {
    makeEl(id, id.startsWith("view-") && id !== "view-schedule" ? ["hidden"] : []);
  }
  makeEl("modal-root", ["modal-backdrop", "hidden"]);
  makeEl("snow-canvas");

  const createdMaps = [];

  function createMockLeaflet() {
    return {
      map(container, opts) {
        const listeners = new Map();
        const onceListeners = new Map();
        const mapObj = {
          container,
          opts,
          layers: [],
          removedLayers: [],
          markers: [],
          polylines: [],
          tileLayers: [],
          zoom: opts?.zoom ?? 13,
          center: { lat: opts?.center?.[0] ?? 40.7195, lng: opts?.center?.[1] ?? -73.9939 },
          flying: false,
          flyCancelledByAutoPan: false,
          removed: false,
          invalidateCount: 0,
          fitBoundsCalls: [],
          flyToCalls: [],
          setViewCalls: [],
          on(ev, fn) {
            if (!listeners.has(ev)) listeners.set(ev, []);
            listeners.get(ev).push(fn);
            return mapObj;
          },
          once(ev, fn) {
            if (!onceListeners.has(ev)) onceListeners.set(ev, []);
            onceListeners.get(ev).push(fn);
            return mapObj;
          },
          off(ev, fn) {
            if (listeners.has(ev)) {
              listeners.set(ev, listeners.get(ev).filter((f) => f !== fn));
            }
            if (onceListeners.has(ev)) {
              onceListeners.set(ev, onceListeners.get(ev).filter((f) => f !== fn));
            }
            return mapObj;
          },
          emit(ev, payload) {
            for (const fn of [...(listeners.get(ev) || [])]) fn(payload);
            const onces = onceListeners.get(ev) || [];
            onceListeners.set(ev, []);
            for (const fn of onces) fn(payload);
          },
          getZoom() { return mapObj.zoom; },
          getCenter() { return { lat: mapObj.center.lat, lng: mapObj.center.lng }; },
          setView(latLng, z) {
            const lat = Array.isArray(latLng) ? latLng[0] : latLng.lat;
            const lng = Array.isArray(latLng) ? latLng[1] : latLng.lng;
            mapObj.center = { lat, lng };
            mapObj.zoom = z;
            mapObj.setViewCalls.push({ latLng: [lat, lng], zoom: z });
            return mapObj;
          },
          flyTo(latLng, z, flyOpts) {
            const lat = Array.isArray(latLng) ? latLng[0] : latLng.lat;
            const lng = Array.isArray(latLng) ? latLng[1] : latLng.lng;
            mapObj.flying = true;
            mapObj.pendingFlyTarget = { lat, lng, zoom: z };
            mapObj.flyToCalls.push({ latLng: [lat, lng], zoom: z, opts: flyOpts });
            return mapObj;
          },
          finishFlyTo() {
            if (!mapObj.flying) return;
            mapObj.flying = false;
            if (mapObj.pendingFlyTarget) {
              mapObj.center = { lat: mapObj.pendingFlyTarget.lat, lng: mapObj.pendingFlyTarget.lng };
              mapObj.zoom = mapObj.pendingFlyTarget.zoom;
              mapObj.pendingFlyTarget = null;
            }
            mapObj.emit("moveend");
          },
          fitBounds(bounds, fitOpts) {
            mapObj.fitBoundsCalls.push({ bounds, opts: fitOpts });
            return mapObj;
          },
          removeLayer(layer) {
            mapObj.removedLayers.push(layer);
            const i = mapObj.layers.indexOf(layer);
            if (i !== -1) mapObj.layers.splice(i, 1);
            return mapObj;
          },
          invalidateSize() {
            mapObj.invalidateCount += 1;
            return mapObj;
          },
          remove() {
            mapObj.removed = true;
          }
        };
        createdMaps.push(mapObj);
        return mapObj;
      },
      tileLayer(url, options) {
        const handlers = new Map();
        const layer = {
          kind: "tileLayer",
          url,
          options,
          on(ev, fn) {
            if (!handlers.has(ev)) handlers.set(ev, []);
            handlers.get(ev).push(fn);
            return layer;
          },
          emit(ev, payload) {
            for (const fn of handlers.get(ev) || []) fn(payload);
          },
          addTo(map) {
            map.layers.push(layer);
            map.tileLayers.push(layer);
            return layer;
          }
        };
        return layer;
      },
      divIcon(opts) {
        return { kind: "divIcon", ...opts };
      },
      marker(latLng, options) {
        const handlers = new Map();
        let boundMap = null;
        const m = {
          kind: "marker",
          latLng: { lat: latLng[0], lng: latLng[1] },
          options,
          popupHtml: null,
          popupOpts: null,
          tooltipText: null,
          popupOpenCount: 0,
          bindPopup(html, popOpts) { m.popupHtml = html; m.popupOpts = popOpts; return m; },
          bindTooltip(txt) { m.tooltipText = txt; return m; },
          openPopup() {
            // Simulate Leaflet's real autoPan aborting an in-progress flyTo animation
            if (boundMap && boundMap.flying && (!m.popupOpts || m.popupOpts.autoPan !== false)) {
              boundMap.flying = false;
              boundMap.flyCancelledByAutoPan = true;
            }
            m.popupOpenCount += 1;
            if (boundMap) {
              const editMatch = (m.popupHtml || "").match(/data-popup-edit="([^"]+)"/);
              const editBtn = editMatch
                ? {
                    onclick: null,
                    getAttribute(attr) { return attr === "data-popup-edit" ? editMatch[1] : null; }
                  }
                : null;
              m.lastPopupEditBtn = editBtn;
              boundMap.emit("popupopen", {
                popup: {
                  getElement() {
                    return {
                      querySelector(sel) { return sel === "[data-popup-edit]" ? editBtn : null; }
                    };
                  }
                }
              });
            }
            return m;
          },
          getLatLng() { return m.latLng; },
          on(ev, fn) {
            if (!handlers.has(ev)) handlers.set(ev, []);
            handlers.get(ev).push(fn);
            return m;
          },
          emit(ev, payload) {
            for (const fn of handlers.get(ev) || []) fn(payload);
          },
          addTo(map) {
            boundMap = map;
            map.layers.push(m);
            map.markers.push(m);
            return m;
          }
        };
        return m;
      },
      polyline(latlngs, options) {
        const p = {
          kind: "polyline",
          latlngs,
          options,
          addTo(map) {
            map.layers.push(p);
            map.polylines.push(p);
            return p;
          }
        };
        return p;
      }
    };
  }

  const storage = new Map();
  if (initialItems) {
    storage.set("cult_leaders_nyc_2026_v6", JSON.stringify(initialItems));
  }
  const mockL = createMockLeaflet();

  const windowObj = {
    innerWidth: 1200,
    innerHeight: 800,
    location: {
      protocol,
      href: protocol === "file:"
        ? "file:///Users/test/Xmas-in-NYC-/index.html"
        : "https://dbacio.github.io/Xmas-in-NYC-/"
    },
    addEventListener() {}
  };
  if (provideLeaflet) {
    windowObj.L = mockL;
  }

  const headObj = {
    appendChild(node) {
      node.parentNode = headObj;
      headChildren.push(node);
      if (typeof onAppendHeadNode === "function") {
        onAppendHeadNode(node, windowObj, mockL);
      } else if (autoLoadCss && node.tagName === "LINK" && typeof node.onload === "function") {
        node.onload();
      }
      return node;
    },
    removeChild(node) {
      const idx = headChildren.indexOf(node);
      if (idx !== -1) headChildren.splice(idx, 1);
      node.parentNode = null;
    }
  };

  const documentObj = {
    head: headObj,
    body: makeEl("body"),
    getElementById(id) { return elementsById.get(id) || null; },
    querySelectorAll() { return []; },
    createElement(tag) {
      return {
        tagName: tag.toUpperCase(),
        style: {},
        parentNode: null,
        setAttribute() {},
        select() {},
        onload: null,
        onerror: null,
        src: "",
        href: "",
        rel: "",
        async: false
      };
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    execCommand() {}
  };

  const ctx = vm.createContext({
    window: windowObj,
    document: documentObj,
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v))
    },
    navigator: geolocation ? { geolocation } : {},
    console,
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    requestAnimationFrame(fn) {
      if (typeof fn === "function") fn();
    },
    ResizeObserver: class {
      constructor(cb) { this.cb = cb; this.disconnected = false; }
      observe() {}
      disconnect() { this.disconnected = true; }
    },
    encodeURIComponent,
    isFinite,
    Math,
    Date,
    Array,
    Object,
    String,
    Number,
    JSON,
    RegExp,
    parseInt,
    parseFloat
  });

  vm.runInContext(scriptSrc, ctx, { filename: "index.html" });

  function clickAction(action, dataAttrs = {}) {
    const target = {
      getAttribute(name) {
        if (name === "data-action") return action;
        return dataAttrs[name] ?? null;
      },
      closest(sel) {
        return sel === "[data-action]" ? target : null;
      }
    };
    const ev = { target, preventDefault() {}, stopPropagation() {} };
    for (const fn of docListeners.get("click") || []) {
      fn(ev);
    }
  }

  function flushTimers() {
    for (const t of [...timers]) {
      if (!t.cleared) {
        t.cleared = true;
        t.fn();
      }
    }
  }

  function flushNextTimer() {
    const next = timers.find((t) => !t.cleared);
    if (next) {
      next.cleared = true;
      next.fn();
    }
    return Boolean(next);
  }

  return {
    windowObj,
    documentObj,
    elementsById,
    headChildren,
    createdMaps,
    mockL,
    clickAction,
    flushTimers,
    flushNextTimer,
    storage
  };
}

test("index.html has valid JS syntax, no paid API keys, no blocking CDN <link>, and no stylized SVG map", () => {
  const scriptSrc = extractInlineScript(HTML);
  assert.doesNotThrow(() => new vm.Script(scriptSrc, { filename: "index.html" }));

  // Must NOT use paid/key-gated map embeds (Google Maps, Mapbox, CARTO), legacy OSM iframe, or removed Stylized SVG map
  assert.doesNotMatch(HTML, /maps\.googleapis\.com/i);
  assert.doesNotMatch(HTML, /google\.com\/maps\/embed\/v1/i);
  assert.doesNotMatch(HTML, /api\.mapbox\.com/i);
  assert.doesNotMatch(HTML, /basemaps\.cartocdn\.com/i);
  assert.doesNotMatch(HTML, /openstreetmap\.org\/export\/embed\.html/i);
  assert.doesNotMatch(HTML, /Stylized NYC Map/i);
  assert.doesNotMatch(HTML, /buildVectorMapSvg/);

  // Must NOT place a render-blocking <link rel="stylesheet"> to external CDN in <head>
  const headMatch = HTML.match(/<head>([\s\S]*?)<\/head>/i);
  assert.ok(headMatch);
  assert.doesNotMatch(headMatch[1], /<link[^>]+leaflet\.css/i);

  // Must include dual-CDN URLs for both Leaflet CSS and JS
  assert.match(HTML, /unpkg\.com\/leaflet@1\.9\.4\/dist\/leaflet\.css/);
  assert.match(HTML, /cdn\.jsdelivr\.net\/npm\/leaflet@1\.9\.4\/dist\/leaflet\.css/);
  assert.match(HTML, /unpkg\.com\/leaflet@1\.9\.4\/dist\/leaflet\.js/);
  assert.match(HTML, /cdn\.jsdelivr\.net\/npm\/leaflet@1\.9\.4\/dist\/leaflet\.js/);

  // Must isolate Leaflet z-index stacking context and prevent flex-shrink collapse in modals
  assert.match(HTML, /isolation:\s*isolate/);
  assert.match(HTML, /\.map-viewport\s*\{[^}]*flex-shrink:\s*0/);
});

test("Day Map mounts Home Base + numbered stops + route + fitBounds with free OSM tiles", () => {
  const h = createAppHarness();
  h.clickAction("switch-tab", { "data-tab": "daymap" });

  assert.equal(h.createdMaps.length, 1, "should mount one Leaflet map for Day Map");
  const map = h.createdMaps[0];
  assert.equal(map.removed, false);

  // Primary tile provider over HTTPS/HTTP must be free, keyless OpenStreetMap Standard
  assert.equal(map.tileLayers.length, 1);
  assert.match(map.tileLayers[0].url, /tile\.openstreetmap\.org/);
  assert.equal(map.tileLayers[0].options.referrerPolicy, "strict-origin-when-cross-origin");

  // Friday 12/11 has 5 baseline stops + 1 Home Base star marker = 6 markers
  assert.equal(map.markers.length, 6);
  assert.match(map.markers[0].options.icon.html, /★/);
  assert.match(map.markers[1].options.icon.html, />1</);
  assert.match(map.markers[5].options.icon.html, />5</);

  // Route polyline connects Home Base + 5 stops = 6 vertices
  assert.equal(map.polylines.length, 1);
  assert.equal(map.polylines[0].latlngs.length, 6);

  // Auto-fits bounds and calls invalidateSize
  assert.equal(map.fitBoundsCalls.length, 1);
  assert.ok(map.invalidateCount >= 1);

  // Popups include Google Maps deep link; Home Base omits Edit, stops include Edit
  assert.doesNotMatch(map.markers[0].popupHtml, /data-popup-edit=/);
  assert.match(map.markers[1].popupHtml, /google\.com\/maps\/search/);
  assert.match(map.markers[1].popupHtml, /data-popup-edit="fri-1"/);
});

test("Tile failover ignores transient errors, fails over OSM -> Esri -> OSM FR -> Offline Retry, and ignores stale events", () => {
  const h = createAppHarness();
  h.clickAction("switch-tab", { "data-tab": "daymap" });

  const map = h.createdMaps[0];
  const osmLayer = map.tileLayers[0];
  assert.match(osmLayer.url, /tile\.openstreetmap\.org/);

  // 2 errors should NOT immediately switch providers
  osmLayer.emit("tileerror");
  osmLayer.emit("tileerror");
  assert.equal(map.tileLayers.length, 1);

  // 3rd error triggers failover to Esri AND removes OSM first
  osmLayer.emit("tileerror");
  assert.equal(map.tileLayers.length, 2);
  assert.ok(map.removedLayers.includes(osmLayer));
  const esriLayer = map.tileLayers[1];
  assert.match(esriLayer.url, /arcgisonline\.com/);

  // Stale tileerror/tileload on removed OSM layer must be ignored
  osmLayer.emit("tileerror");
  osmLayer.emit("tileerror");
  osmLayer.emit("tileerror");
  osmLayer.emit("tileload");
  assert.equal(map.tileLayers.length, 2);

  // 3 errors on Esri triggers failover to OpenStreetMap France
  esriLayer.emit("tileerror");
  esriLayer.emit("tileerror");
  esriLayer.emit("tileerror");
  assert.equal(map.tileLayers.length, 3);
  assert.ok(map.removedLayers.includes(esriLayer));
  const osmFrLayer = map.tileLayers[2];
  assert.match(osmFrLayer.url, /tile\.openstreetmap\.fr\/osmfr/);

  // 3 errors on OSM FR (all providers failed) cleanly destroys map and shows offline retry state
  osmFrLayer.emit("tileerror");
  osmFrLayer.emit("tileerror");
  osmFrLayer.emit("tileerror");
  assert.equal(map.removed, true);
  const dayHtml = h.elementsById.get("view-daymap").innerHTML;
  assert.match(dayHtml, /Street Map Unavailable Offline/);
  assert.match(dayHtml, /data-action="retry-live-map"[^>]*data-target="day"/);

  // Retrying after tile exhaustion (window.L already loaded) remounts a fresh live map!
  h.clickAction("retry-live-map", { "data-target": "day" });
  assert.equal(h.createdMaps.length, 2);
  assert.equal(h.createdMaps[1].removed, false);
});

test("Local file:// protocol fails over Esri -> OSM FR -> OSM -> Offline Retry", () => {
  const h = createAppHarness({ protocol: "file:" });
  h.clickAction("switch-tab", { "data-tab": "daymap" });

  const map = h.createdMaps[0];
  assert.match(map.tileLayers[0].url, /arcgisonline\.com/);
  for (let i = 0; i < 3; i++) map.tileLayers[0].emit("tileerror");
  assert.match(map.tileLayers[1].url, /tile\.openstreetmap\.fr\/osmfr/);
  for (let i = 0; i < 3; i++) map.tileLayers[1].emit("tileerror");
  assert.match(map.tileLayers[2].url, /tile\.openstreetmap\.org/);
  for (let i = 0; i < 3; i++) map.tileLayers[2].emit("tileerror");
  assert.equal(map.removed, true);
  assert.match(h.elementsById.get("view-daymap").innerHTML, /Street Map Unavailable Offline/);
});

test("Successful tileload locks in active provider so later errors or timers do not fail over", () => {
  const h = createAppHarness();
  h.clickAction("switch-tab", { "data-tab": "daymap" });

  const map = h.createdMaps[0];
  const primaryLayer = map.tileLayers[0];

  primaryLayer.emit("tileload");
  primaryLayer.emit("tileerror");
  primaryLayer.emit("tileerror");
  primaryLayer.emit("tileerror");
  h.flushTimers();

  assert.equal(map.tileLayers.length, 1, "should stay on active provider once tiles load");
  assert.equal(map.removed, false);
});

test("Sidebar pin click waits for flyTo moveend before openPopup so autoPan never cancels flight, and popup Edit opens modal", () => {
  const h = createAppHarness();
  h.clickAction("switch-tab", { "data-tab": "daymap" });

  const map = h.createdMaps[0];
  const fri3Marker = map.markers.find((m) => m.popupHtml.includes("Miracle on 9th Street"));
  const fri5Marker = map.markers.find((m) => m.popupHtml.includes("Indienne NYC"));
  assert.ok(fri3Marker && fri5Marker);

  // Click fri-3 -> starts flyTo; popup must NOT open prematurely during flight
  h.clickAction("select-pin", { "data-pin": "fri-3" });
  assert.equal(h.createdMaps.length, 1, "must NOT recreate Leaflet map on sidebar click");
  assert.equal(map.flyToCalls.length, 1);
  assert.deepEqual(map.flyToCalls[0].latLng, [40.7263, -73.9792]);
  assert.equal(map.flyCancelledByAutoPan, false, "autoPan must never cancel flyTo");
  assert.equal(fri3Marker.popupOpenCount, 0, "popup waits for moveend");

  // Rapidly click fri-5 before fri-3's flight finishes -> fri-3's handler is removed
  h.clickAction("select-pin", { "data-pin": "fri-5" });
  assert.equal(map.flyToCalls.length, 2);
  map.finishFlyTo();
  assert.equal(fri3Marker.popupOpenCount, 0, "stale fri-3 popup must NOT open");
  assert.equal(fri5Marker.popupOpenCount, 1, "latest fri-5 popup opens on moveend");
  assert.equal(map.flyCancelledByAutoPan, false);

  // Sidebar row for fri-5 should be highlighted active
  const rows = h.elementsById.get("view-daymap").querySelectorAll(".sidebar-row[data-pin]");
  const fri5Row = rows.find((r) => r.getAttribute("data-pin") === "fri-5");
  assert.ok(fri5Row.classList.contains("active"));

  // Re-clicking already-centered fri-5 opens popup immediately
  h.clickAction("select-pin", { "data-pin": "fri-5" });
  assert.equal(fri5Marker.popupOpenCount, 2);

  // Clicking the Edit button inside the Leaflet popup opens the Edit Stop modal for fri-5
  assert.ok(fri5Marker.lastPopupEditBtn && typeof fri5Marker.lastPopupEditBtn.onclick === "function");
  fri5Marker.lastPopupEditBtn.onclick({ preventDefault() {}, stopPropagation() {} });
  const modalRoot = h.elementsById.get("modal-root");
  assert.equal(modalRoot.classList.contains("hidden"), false);
  assert.match(modalRoot.innerHTML, /id="edit-stop-form" data-id="fri-5"/);

  // Fit All re-runs fitBounds
  h.clickAction("fit-live-map", { "data-target": "day" });
  assert.equal(map.fitBoundsCalls.length, 2);
});

test("All Map renders multi-day routes, respects filters, destroys hidden maps, and ignores post-destroy events", () => {
  const h = createAppHarness();
  h.clickAction("open-day-map", { "data-day": "12/12/2026" });
  assert.equal(h.createdMaps.length, 1);
  const satMap = h.createdMaps[0];
  // Saturday has 5 stops + 1 Home Base = 6 markers
  assert.equal(satMap.markers.length, 6);

  // Switch to All Map -> Day Map must be cleanly removed
  h.clickAction("switch-tab", { "data-tab": "allmap" });
  assert.equal(satMap.removed, true, "hidden Day Map must be destroyed");
  assert.equal(h.createdMaps.length, 2);

  // Late tileerror/timer on destroyed satMap must not corrupt UI
  satMap.tileLayers[0].emit("tileerror");
  satMap.tileLayers[0].emit("tileerror");
  satMap.tileLayers[0].emit("tileerror");
  assert.equal(h.createdMaps[1].removed, false);

  const allMap = h.createdMaps[1];
  // 18 scheduled baseline items + 1 Home Base = 19 markers, 5 day routes
  assert.equal(allMap.markers.length, 19);
  assert.equal(allMap.polylines.length, 5);

  // Confirmed Only filter re-mounts All Map with only confirmed stops (13 confirmed + 1 Home Base = 14)
  h.clickAction("set-status-filter", { "data-status": "CONFIRMED" });
  assert.equal(allMap.removed, true);
  assert.equal(h.createdMaps[2].markers.length, 14);

  // Switch back to Schedule -> All Map must be cleanly removed
  h.clickAction("switch-tab", { "data-tab": "schedule" });
  assert.equal(h.createdMaps[2].removed, true, "hidden All Map must be destroyed");
});

test("Sandbox Modal opens Live Street Map cleanly, resets stale pin selection, renders GPS dot, and cleans up on close", () => {
  let gpsSuccess = null;
  const h = createAppHarness({
    geolocation: {
      getCurrentPosition(ok) { gpsSuccess = ok; }
    }
  });

  // Select HOME_BASE on Day Map first, then open Sandbox Map -> should NOT hijack Sandbox Map zoom
  h.clickAction("switch-tab", { "data-tab": "daymap" });
  h.clickAction("select-pin", { "data-pin": "HOME_BASE" });

  h.clickAction("open-sandbox");
  assert.equal(h.createdMaps.length, 1, "sandbox map starts collapsed");

  h.clickAction("toggle-sandbox-map");
  assert.equal(h.createdMaps.length, 2);
  const sbxMap = h.createdMaps[1];
  // 10 sandbox ideas + 1 Home Base = 11 markers, no stale flyTo to HOME_BASE
  assert.equal(sbxMap.markers.length, 11);
  assert.equal(sbxMap.flyToCalls.length, 0);

  // Trigger GPS location -> adds blue GPS dot marker (12 markers total)
  h.clickAction("sandbox-gps");
  assert.ok(typeof gpsSuccess === "function");
  gpsSuccess({ coords: { latitude: 40.7305, longitude: -73.992 } });
  assert.equal(sbxMap.removed, true);
  assert.equal(h.createdMaps.length, 3);
  const sbxGpsMap = h.createdMaps[2];
  assert.equal(sbxGpsMap.markers.length, 12);
  assert.ok(sbxGpsMap.markers.some((m) => m.options.icon.html.includes("leaflet-pin-gps")));

  // Close modal -> cleans up Sandbox Map AND pending GPS callback must not reopen closed modal
  h.clickAction("close-modal");
  assert.equal(sbxGpsMap.removed, true);
  gpsSuccess({ coords: { latitude: 40.731, longitude: -73.991 } });
  assert.equal(h.elementsById.get("modal-root").classList.contains("hidden"), true);
});

test("Dual-CDN fallback handles both CSS and JS failures, stall timeouts, and recovery on Retry Live Map", () => {
  // Case 1: unpkg stalls on JS and fails on CSS -> jsDelivr succeeds for both!
  const appendedUrls = [];
  const h1 = createAppHarness({
    provideLeaflet: false,
    onAppendHeadNode(node, win, mockL) {
      const url = node.tagName === "LINK" ? node.href : node.src;
      appendedUrls.push(`${node.tagName}:${url}`);
      if (node.tagName === "LINK") {
        if (url.includes("unpkg.com")) node.onerror();
        else node.onload();
      } else if (node.tagName === "SCRIPT") {
        if (url.includes("cdn.jsdelivr.net")) {
          win.L = mockL;
          node.onload();
        }
        // Leave unpkg script hanging to test CDN stall watchdog!
      }
    }
  });
  assert.ok(appendedUrls.includes("LINK:https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"));
  assert.ok(appendedUrls.includes("LINK:https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css"));
  assert.ok(appendedUrls.includes("SCRIPT:https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"));

  // Flush unpkg JS stall timer -> advances to jsDelivr and loads Leaflet!
  h1.flushNextTimer();
  assert.ok(appendedUrls.includes("SCRIPT:https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js"));
  h1.clickAction("switch-tab", { "data-tab": "daymap" });
  assert.equal(h1.createdMaps.length, 1, "map mounts after jsDelivr JS+CSS fallback");

  // Case 2: completely offline -> both CSS & JS fail -> Retry reloads BOTH CSS and JS when back online
  let online = false;
  const retryCssUrls = [];
  const h2 = createAppHarness({
    provideLeaflet: false,
    onAppendHeadNode(node, win, mockL) {
      if (node.tagName === "LINK") {
        retryCssUrls.push(node.href);
        if (!online) node.onerror();
        else node.onload();
      } else if (node.tagName === "SCRIPT") {
        if (!online) node.onerror();
        else {
          win.L = mockL;
          node.onload();
        }
      }
    }
  });

  h2.clickAction("switch-tab", { "data-tab": "allmap" });
  assert.equal(h2.createdMaps.length, 0);
  assert.match(h2.elementsById.get("view-allmap").innerHTML, /Street Map Unavailable Offline/);

  // Come back online and click Retry on All Map -> reloads CSS + JS and mounts live map!
  const cssAttemptsBeforeRetry = retryCssUrls.length;
  online = true;
  h2.clickAction("retry-live-map", { "data-target": "all" });
  assert.ok(retryCssUrls.length > cssAttemptsBeforeRetry, "CSS must be retried when recovering from offline");
  assert.equal(h2.createdMaps.length, 1);
  assert.equal(h2.createdMaps[0].removed, false);
});

test("Stall watchdog advances tile providers when a tile server hangs silently (including on Sandbox Map)", () => {
  const h = createAppHarness();
  h.clickAction("open-sandbox");
  h.clickAction("toggle-sandbox-map");
  const map = h.createdMaps[0];
  assert.equal(map.tileLayers.length, 1);
  assert.match(map.tileLayers[0].url, /tile\.openstreetmap\.org/);

  // Simulate silent timeout on OSM -> advances to Esri -> OSM FR -> Offline Retry
  h.flushTimers();
  assert.match(map.tileLayers[1].url, /arcgisonline\.com/);
  h.flushTimers();
  assert.match(map.tileLayers[2].url, /tile\.openstreetmap\.fr\/osmfr/);
  h.flushTimers();
  assert.equal(map.removed, true);
  assert.match(h.elementsById.get("modal-root").innerHTML, /Street Map Unavailable Offline/);
  assert.match(h.elementsById.get("modal-root").innerHTML, /data-target="sandbox"/);

  // Retry inside Sandbox Modal remounts live map cleanly
  h.clickAction("retry-live-map", { "data-target": "sandbox" });
  assert.equal(h.createdMaps.length, 2);
  assert.equal(h.createdMaps[1].removed, false);
});

test("Popup HTML escapes XSS payloads and getSafeCoords handles 0 vs NaN/undefined", () => {
  const customItems = [
    {
      id: "xss-1",
      day: "12/11/2026",
      time: "1:00 PM",
      mins: 780,
      confirmed: true,
      category: "Dining",
      title: '<img src=x onerror=alert(1)>',
      address: '123 Main "St" <script>evil()</script>',
      lat: 40.72,
      lng: -73.99,
      transit: "",
      notes: "",
      votes: 1,
      comments: []
    },
    {
      id: "coord-nan",
      day: "12/11/2026",
      time: "2:00 PM",
      mins: 840,
      confirmed: true,
      category: "Activity",
      title: "Bad Coords Stop",
      address: "NYC",
      lat: Number.NaN,
      lng: undefined,
      transit: "",
      notes: "",
      votes: 1,
      comments: []
    },
    {
      id: "coord-zero",
      day: "12/11/2026",
      time: "3:00 PM",
      mins: 900,
      confirmed: true,
      category: "Activity",
      title: "Zero Coords Stop",
      address: "Null Island",
      lat: 0,
      lng: 0,
      transit: "",
      notes: "",
      votes: 1,
      comments: []
    }
  ];

  const h = createAppHarness({ initialItems: customItems });
  h.clickAction("switch-tab", { "data-tab": "daymap" });

  const map = h.createdMaps[0];
  const stopMarker = map.markers.find((m) => m.popupHtml.includes("123 Main"));
  assert.ok(stopMarker, "XSS stop marker should be created");
  assert.doesNotMatch(stopMarker.popupHtml, /<img\s/i);
  assert.doesNotMatch(stopMarker.popupHtml, /<script>/i);
  assert.match(stopMarker.popupHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(stopMarker.popupHtml, /&lt;script&gt;evil\(\)&lt;\/script&gt;/);

  const nanMarker = map.markers.find((m) => m.popupHtml.includes("Bad Coords Stop"));
  assert.deepEqual(nanMarker.getLatLng(), { lat: 40.7195, lng: -73.9939 });

  const zeroMarker = map.markers.find((m) => m.popupHtml.includes("Zero Coords Stop"));
  assert.deepEqual(zeroMarker.getLatLng(), { lat: 0, lng: 0 });
});
