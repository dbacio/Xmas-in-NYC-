import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const HTML = fs.readFileSync(path.resolve(process.cwd(), "index.html"), "utf8");
const SCRIPT = [...HTML.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].at(-1)[1];

function bootApp({ provideLeaflet = true, onHeadAppend = null, protocol = "https:", items = null } = {}) {
  const byId = new Map();
  const clicks = [];
  const maps = [];
  const timers = [];

  const mkEl = (id, cls = []) => {
    let html = "";
    const set = new Set(cls);
    const el = {
      id,
      style: {},
      className: cls.join(" "),
      classList: { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c) },
      get innerHTML() { return html; },
      set innerHTML(v) {
        html = String(v);
        for (const k of ["day", "all", "sandbox"]) {
          const mid = `live-map-${k}`;
          if (html.includes(`id="${mid}"`)) byId.set(mid, byId.get(mid) || mkEl(mid));
          else if ((id === "view-daymap" && k === "day") || (id === "view-allmap" && k === "all") || (id === "modal-root" && k === "sandbox")) byId.delete(mid);
        }
      },
      appendChild() {}, removeChild() {}, addEventListener() {}, querySelectorAll: () => [], getAttribute: () => null
    };
    if (id) byId.set(id, el);
    return el;
  };

  for (const id of [
    "toast-wrap", "sandbox-count-chip", "stat-schedule-summary", "stat-sandbox-summary",
    "user-name-label", "day-filter-bar", "tab-schedule", "tab-daymap", "tab-allmap", "tab-table",
    "view-schedule", "view-daymap", "view-allmap", "view-table",
    "filter-status-all", "filter-status-confirmed", "snow-status-label", "snow-canvas"
  ]) mkEl(id, id.startsWith("view-") && id !== "view-schedule" ? ["hidden"] : []);
  mkEl("modal-root", ["modal-backdrop", "hidden"]);

  const mockL = {
    map() {
      const onces = new Map();
      const m = {
        tileLayers: [], removedLayers: [], markers: [], polylines: [],
        zoom: 13, center: { lat: 40.7195, lng: -73.9939 }, flying: false, flyCancelled: false, removed: false,
        on() { return m; },
        once(ev, fn) { onces.set(ev, [...(onces.get(ev) || []), fn]); return m; },
        off(ev, fn) { onces.set(ev, (onces.get(ev) || []).filter((f) => f !== fn)); return m; },
        getZoom: () => m.zoom,
        getCenter: () => m.center,
        setView() { return m; },
        fitBounds() { return m; },
        flyTo(ll, z) { m.flying = true; m.target = { ll, z }; return m; },
        finishFlyTo() {
          m.flying = false;
          if (m.target) { m.center = m.target.ll; m.zoom = m.target.z; }
          const fns = onces.get("moveend") || [];
          onces.set("moveend", []);
          fns.forEach((fn) => fn());
        },
        removeLayer(l) { m.removedLayers.push(l); return m; },
        invalidateSize() { return m; },
        remove() { m.removed = true; }
      };
      maps.push(m);
      return m;
    },
    tileLayer(url, options) {
      const h = new Map();
      const l = {
        url, options,
        on(ev, fn) { h.set(ev, [...(h.get(ev) || []), fn]); return l; },
        emit(ev) { (h.get(ev) || []).forEach((fn) => fn()); },
        addTo(m) { m.tileLayers.push(l); return l; }
      };
      return l;
    },
    divIcon: (o) => o,
    marker(ll, options) {
      let mapRef = null;
      const mk = {
        latLng: { lat: ll[0], lng: ll[1] }, options, popupHtml: "", popupOpenCount: 0,
        bindPopup(html) { mk.popupHtml = html; return mk; },
        bindTooltip() { return mk; },
        on() { return mk; },
        getLatLng: () => mk.latLng,
        openPopup() { if (mapRef?.flying) mapRef.flyCancelled = true; mk.popupOpenCount++; return mk; },
        addTo(m) { mapRef = m; m.markers.push(mk); return mk; }
      };
      return mk;
    },
    polyline(latlngs, options) {
      return { latlngs, options, addTo(m) { m.polylines.push(this); return this; } };
    }
  };

  const win = { innerWidth: 1200, innerHeight: 800, location: { protocol, href: "" }, addEventListener() {} };
  if (provideLeaflet) win.L = mockL;

  const head = {
    appendChild(node) {
      node.parentNode = head;
      if (onHeadAppend) onHeadAppend(node, win, mockL);
      else if (node.tagName === "LINK" && node.onload) node.onload();
      return node;
    },
    removeChild(node) { node.parentNode = null; }
  };

  const store = new Map(items ? [["cult_leaders_nyc_2026_v6", JSON.stringify(items)]] : []);
  vm.runInContext(SCRIPT, vm.createContext({
    window: win,
    document: {
      head, body: mkEl("body"),
      getElementById: (id) => byId.get(id) || null,
      querySelectorAll: () => [],
      createElement: (tag) => ({ tagName: tag.toUpperCase(), style: {}, setAttribute() {}, select() {} }),
      addEventListener: (t, fn) => { if (t === "click") clicks.push(fn); }
    },
    localStorage: { getItem: (k) => store.get(k) || null, setItem: (k, v) => store.set(k, String(v)) },
    navigator: {}, console,
    setTimeout(fn) { const t = { fn, cleared: false }; timers.push(t); return timers.length; },
    clearTimeout(id) { if (timers[id - 1]) timers[id - 1].cleared = true; },
    requestAnimationFrame: (fn) => fn(),
    encodeURIComponent, isFinite, Math, Date, Array, Object, String, Number, JSON, RegExp, parseInt, parseFloat
  }));

  return {
    maps, byId,
    click(action, attrs = {}) {
      const target = { getAttribute: (n) => (n === "data-action" ? action : attrs[n] ?? null), closest: (s) => (s === "[data-action]" ? target : null) };
      clicks.forEach((fn) => fn({ target, preventDefault() {}, stopPropagation() {} }));
    },
    flushTimers() { for (const t of [...timers]) if (!t.cleared) { t.cleared = true; t.fn(); } }
  };
}

test("index.html uses no paid map APIs, blocking CDN links, or stylized SVG map", () => {
  assert.doesNotThrow(() => new vm.Script(SCRIPT));
  for (const forbidden of [/maps\.googleapis\.com/i, /api\.mapbox\.com/i, /basemaps\.cartocdn\.com/i, /openstreetmap\.org\/export\/embed\.html/i, /Stylized NYC Map/i, /buildVectorMapSvg/]) {
    assert.doesNotMatch(HTML, forbidden);
  }
  assert.doesNotMatch(HTML.match(/<head>([\s\S]*?)<\/head>/i)[1], /<link[^>]+leaflet\.css/i);
  assert.match(HTML, /isolation:\s*isolate/);
  assert.match(HTML, /\.map-viewport\s*\{[^}]*flex-shrink:\s*0/);
});

test("Day Map, All Map, and Sandbox Map mount keyless Leaflet maps and clean up on transition", () => {
  const app = bootApp();
  app.click("switch-tab", { "data-tab": "daymap" });
  const dayMap = app.maps[0];
  assert.match(dayMap.tileLayers[0].url, /tile\.openstreetmap\.org/);
  assert.equal(dayMap.markers.length, 6);
  assert.equal(dayMap.polylines.length, 1);

  app.click("switch-tab", { "data-tab": "allmap" });
  assert.equal(dayMap.removed, true);
  assert.equal(app.maps[1].markers.length, 19);
  assert.equal(app.maps[1].polylines.length, 5);

  app.click("open-sandbox");
  app.click("toggle-sandbox-map");
  const sbxMap = app.maps[2];
  assert.equal(sbxMap.markers.length, 11);
  app.click("close-modal");
  assert.equal(sbxMap.removed, true);
});

test("Tile failover handles OSM -> Esri -> OSM FR -> offline retry, and file:// prefers Esri first", () => {
  const app = bootApp();
  app.click("switch-tab", { "data-tab": "daymap" });
  const m = app.maps[0];
  for (let i = 0; i < 3; i++) m.tileLayers[0].emit("tileerror");
  assert.match(m.tileLayers[1].url, /arcgisonline\.com/);
  assert.ok(m.removedLayers.includes(m.tileLayers[0]));
  for (let i = 0; i < 3; i++) m.tileLayers[1].emit("tileerror");
  assert.match(m.tileLayers[2].url, /tile\.openstreetmap\.fr\/osmfr/);
  for (let i = 0; i < 3; i++) m.tileLayers[2].emit("tileerror");
  assert.equal(m.removed, true);
  assert.match(app.byId.get("view-daymap").innerHTML, /Street Map Unavailable Offline/);

  const localApp = bootApp({ protocol: "file:" });
  localApp.click("switch-tab", { "data-tab": "daymap" });
  assert.match(localApp.maps[0].tileLayers[0].url, /arcgisonline\.com/);
});

test("Offline CDN failure recovers on Retry Live Map (both CSS and JS)", () => {
  let online = false;
  let cssLoads = 0;
  const app = bootApp({
    provideLeaflet: false,
    onHeadAppend(node, win, mockL) {
      if (node.tagName === "LINK") { cssLoads++; online ? node.onload() : node.onerror(); }
      else if (node.tagName === "SCRIPT") { if (online) { win.L = mockL; node.onload(); } else node.onerror(); }
    }
  });
  app.click("switch-tab", { "data-tab": "daymap" });
  assert.equal(app.maps.length, 0);
  assert.match(app.byId.get("view-daymap").innerHTML, /Street Map Unavailable Offline/);

  const before = cssLoads;
  online = true;
  app.click("retry-live-map", { "data-target": "day" });
  assert.ok(cssLoads > before);
  assert.equal(app.maps.length, 1);
});

test("Sidebar flyTo waits for moveend before openPopup and popup HTML escapes XSS", () => {
  const app = bootApp({
    items: [{ id: "x1", day: "12/11/2026", time: "5:00 PM", mins: 1020, confirmed: true, category: "Dining", title: "<img src=x onerror=alert(1)>", address: "123 St", lat: 40.74, lng: -73.99, votes: 1, comments: [] }]
  });
  app.click("switch-tab", { "data-tab": "daymap" });
  const m = app.maps[0];
  const pin = m.markers[1];
  assert.doesNotMatch(pin.popupHtml, /<img\s/i);
  assert.match(pin.popupHtml, /&lt;img src=x onerror=alert\(1\)&gt;/);

  app.click("select-pin", { "data-pin": "x1" });
  assert.equal(pin.popupOpenCount, 0);
  assert.equal(m.flyCancelled, false);
  m.finishFlyTo();
  assert.equal(pin.popupOpenCount, 1);
  assert.equal(m.flyCancelled, false);
});
