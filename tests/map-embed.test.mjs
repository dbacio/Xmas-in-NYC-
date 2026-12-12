import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const HTML = fs.readFileSync(path.resolve(process.cwd(), "index.html"), "utf8");
const SCRIPT = [...HTML.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].at(-1)[1];

function bootApp({ provideLeaflet = true, onHeadAppend = null, protocol = "https:", items = null, legacyStore = null, geolocation = null, permissionState = null } = {}) {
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
        tileLayers: [], removedLayers: [], markers: [], polylines: [], circles: [], fitBoundsCalls: [],
        zoom: 13, center: { lat: 40.7195, lng: -73.9939 }, flying: false, flyCancelled: false, removed: false,
        on() { return m; },
        once(ev, fn) { onces.set(ev, [...(onces.get(ev) || []), fn]); return m; },
        off(ev, fn) { onces.set(ev, (onces.get(ev) || []).filter((f) => f !== fn)); return m; },
        getZoom: () => m.zoom,
        getCenter: () => m.center,
        setView() { return m; },
        fitBounds(pts) { m.fitBoundsCalls.push(pts); return m; },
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
        setPopupContent(html) { mk.popupHtml = html; return mk; },
        setLatLng(next) { mk.latLng = { lat: next[0], lng: next[1] }; return mk; },
        bindTooltip() { return mk; },
        on() { return mk; },
        getLatLng: () => mk.latLng,
        openPopup() { if (mapRef?.flying) mapRef.flyCancelled = true; mk.popupOpenCount++; return mk; },
        addTo(m) { mapRef = m; m.markers.push(mk); return mk; }
      };
      return mk;
    },
    circle(ll, options) {
      const c = { latLng: ll, options, setLatLng(next) { c.latLng = next; return c; }, setRadius(r) { c.options.radius = r; return c; }, addTo(m) { m.circles.push(c); return c; } };
      return c;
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

  const nav = {};
  if (geolocation) nav.geolocation = geolocation;
  if (permissionState) nav.permissions = { query: () => Promise.resolve({ state: permissionState }) };
  const store = new Map(items ? [["cult_leaders_nyc_2026_v8", JSON.stringify(items)]] : []);
  if (legacyStore) {
    for (const [k, v] of Object.entries(legacyStore)) {
      store.set(k, typeof v === "string" ? v : JSON.stringify(v));
    }
  }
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
    navigator: nav, console,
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
  assert.equal(app.maps[1].markers.length, 26);
  assert.equal(app.maps[1].polylines.length, 5);

  app.click("open-sandbox");
  app.click("toggle-sandbox-map");
  const sbxMap = app.maps[2];
  assert.equal(sbxMap.markers.length, 10);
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

test("Maps show live current location (no cold prompt), accuracy ring, watchPosition updates, and sane fitBounds", async () => {
  let geoCalls = 0;
  let watchCb = null;
  const app = bootApp({
    permissionState: "prompt",
    geolocation: {
      getCurrentPosition(ok) { geoCalls++; ok({ coords: { latitude: 40.728, longitude: -73.991, accuracy: 25 } }); },
      watchPosition(ok) { watchCb = ok; return 1; }
    }
  });
  app.click("switch-tab", { "data-tab": "daymap" });
  await Promise.resolve();
  assert.equal(geoCalls, 0, "must not cold-prompt when permission is prompt");

  // Clicking My Location locates user, renders GPS dot + accuracy ring, and flies to user
  app.click("locate-me", { "data-target": "day" });
  const m = app.maps[0];
  const gps = m.markers.find((mk) => mk.options.icon.html.includes("leaflet-pin-gps"));
  assert.ok(gps, "Day Map should render current location GPS marker");
  assert.equal(m.circles.length, 1);
  assert.equal(m.flying, true);

  // Live watchPosition updates marker in place without recreating map
  watchCb({ coords: { latitude: 40.731, longitude: -73.989, accuracy: 18 } });
  assert.equal(app.maps.length, 1);
  assert.deepEqual(gps.getLatLng(), { lat: 40.731, lng: -73.989 });

  // Distant non-NYC coords don't distort NYC fitBounds
  watchCb({ coords: { latitude: 37.7749, longitude: -122.4194, accuracy: 20 } });
  app.click("fit-live-map", { "data-target": "day" });
  assert.equal(m.fitBoundsCalls.at(-1).some(([lat]) => Math.abs(lat - 37.7749) < 0.01), false);
});

test("Google Maps links use clean venue/address queries, exact coordinates for vague/ordinal stops, and valid multi-stop routes", () => {
  const app = bootApp();
  // Ordinal street intersection ("42nd St & 6th Ave") falls back to exact coordinates
  assert.match(app.byId.get("view-schedule").innerHTML, /query=40\.753600%2C-73\.983200/);

  app.click("switch-tab", { "data-tab": "daymap" });
  const m = app.maps[0];

  // Home Base strips "★ Home Base:" noise
  assert.match(m.markers[0].popupHtml, /query=Moxy%20NYC%20Lower%20East%20Side%2C%20145%20Bowery/);
  assert.doesNotMatch(m.markers[0].popupHtml, /Home%20Base/);
  // Street-addressed stop strips "(Cabinet)" parenthetical
  const miracle = m.markers.find((mk) => mk.popupHtml.includes("Miracle on 9th Street"));
  assert.match(miracle.popupHtml, /query=Miracle%20on%209th%20Street%2C%20649%20E%209th%20St%2C%20New%20York%2C%20NY%2010009/);
  // Stop without a street number ("Fifth Ave & W 49th St") uses exact coordinates instead of broken search text
  const windows = m.markers.find((mk) => mk.popupHtml.includes("Fifth Avenue windows"));
  assert.match(windows.popupHtml, /query=40\.758500%2C-73\.978600/);
  // Street-addressed stop searches by venue + address
  const indienne = m.markers.find((mk) => mk.popupHtml.includes("Indienne"));
  assert.match(indienne.popupHtml, /query=Indienne%2C%20515%20W%2038th%20St%2C%20New%20York%2C%20NY%2010018/);
  // Multi-stop Day Map route encodes waypoints with %7C and uses walking mode (not broken transit+waypoints)
  const dayHtml = app.byId.get("view-daymap").innerHTML;
  assert.match(dayHtml, /google\.com\/maps\/dir\/\?api=1&amp;origin=.*&amp;waypoints=.*%7C.*&amp;travelmode=walking/);

  // User-added stop without street number searches by venue + neighborhood instead of coarse inferred coords
  const customApp = bootApp({
    items: [{ id: "custom-1", day: "12/11/2026", time: "3:00 PM", mins: 900, confirmed: true, category: "Drinks", title: "Dead Rabbit", address: "FiDi", lat: 40.7064, lng: -74.0065, coordsInferred: true, votes: 1, comments: [] }]
  });
  customApp.click("switch-tab", { "data-tab": "daymap" });
  assert.match(customApp.maps[0].markers[1].popupHtml, /query=Dead%20Rabbit%2C%20FiDi/);
});

test("Baseline reflects Indienne 9:00 PM, unconfirmed Love Thy Neighbor, NR ramen/cocktails, La Dong Sat lunch, and v7/v6->v8 migration", () => {
  const app = bootApp();
  const sched = app.byId.get("view-schedule").innerHTML;
  const cards = sched.split("</article>");

  // Summary counts reflect 12 Confirmed • 13 Flex and 9 Sandbox Ideas
  assert.equal(app.byId.get("stat-schedule-summary").textContent, "12 Confirmed • 13 Flex");
  assert.equal(app.byId.get("stat-sandbox-summary").textContent, "9 Ideas");

  // Indienne updated to 9:00 PM (not 9:30 PM)
  const indienneCard = cards.find((c) => c.includes('<h3 class="stop-title">Indienne</h3>')) || "";
  assert.match(indienneCard, /9:00 PM/);
  assert.doesNotMatch(indienneCard, /9:30/);

  // NR is Japanese ramen & craft cocktails, not French
  const nrCard = cards.find((c) => c.includes('<h3 class="stop-title">NR</h3>')) || "";
  assert.match(nrCard, /Japanese ramen/i);
  assert.doesNotMatch(nrCard, /French/i);

  // La Dong replaces Flexible Brooklyn lunch on Saturday 12/12 at 11 E 17th St
  app.click("select-day", { "data-day": "12/12/2026" });
  const satHtml = app.byId.get("view-schedule").innerHTML;
  assert.match(satHtml, /La Dong/);
  assert.doesNotMatch(satHtml, /Flexible Brooklyn lunch/);
  assert.match(satHtml, /11 E 17th St, New York, NY 10003/);
  assert.match(satHtml, /query=La%20Dong%2C%2011%20E%2017th%20St%2C%20New%20York%2C%20NY%2010003/);
  assert.ok(satHtml.indexOf("La Dong") < satHtml.indexOf("Brooklyn Heights historic stroll"));

  // Love Thy Neighbor is unconfirmed, without contradictory "Booked" note, and filtered out under Confirmed Only
  const ltnCard = cards.find((c) => c.includes('<h3 class="stop-title">Love Thy Neighbor</h3>')) || "";
  assert.doesNotMatch(ltnCard, /Reservation:\s*Booked/i);
  assert.match(satHtml, /Love Thy Neighbor/);
  app.click("set-status-filter", { "data-status": "CONFIRMED" });
  assert.doesNotMatch(app.byId.get("view-schedule").innerHTML, /Love Thy Neighbor/);

  // Migration from v7 preserves votes/comments/custom stops, overrides stale v7 status/time with v8,
  // moves commented dropped stops to Sandbox, and drops uncommented removed stops
  const migratedV7 = bootApp({
    legacyStore: {
      cult_leaders_nyc_2026_v7: [
        { id: "fri-5", time: "9:30 PM", mins: 1290, votes: 9, comments: [] },
        { id: "sat-3", confirmed: true, votes: 5, comments: [] },
        { id: "sat-4", votes: 11, comments: [{ author: "Sam", text: "get yuzu ramen" }] },
        { id: "sat-lunch", day: "12/12/2026", title: "Flexible Brooklyn lunch", votes: 2, comments: [{ author: "Sam", text: "backup idea" }] },
        { id: "dropped-no-comment", day: "12/12/2026", title: "Old Placeholder", votes: 1, comments: [] },
        { id: "custom-99", day: "12/12/2026", time: "2:00 PM", mins: 840, confirmed: false, category: "Drinks", title: "Attaboy", address: "134 Eldridge St", lat: 40.7188, lng: -73.9913, votes: 3, comments: [] }
      ],
      cult_leaders_nyc_2026_v6: [
        { id: "sat-4", votes: 99, comments: [{ author: "Old", text: "from v6" }] }
      ]
    }
  });
  const migCards = migratedV7.byId.get("view-schedule").innerHTML.split("</article>");
  const migIndienne = migCards.find((c) => c.includes('<h3 class="stop-title">Indienne</h3>')) || "";
  assert.match(migIndienne, /9:00 PM/, "v8 baseline time must override legacy v7 time");
  const migNr = migCards.find((c) => c.includes('<h3 class="stop-title">NR</h3>')) || "";
  assert.match(migNr, /<span>11<\/span>/, "v7 votes must take precedence over v6");
  assert.match(migNr, /<span>\(1\)<\/span>/, "v7 comment count must migrate onto NR");
  assert.match(migratedV7.byId.get("view-schedule").innerHTML, /Attaboy/);
  assert.match(migratedV7.byId.get("view-schedule").innerHTML, /La Dong/);
  // Verify commented dropped sat-lunch moved to Sandbox (and uncommented dropped stop did not)
  assert.equal(migratedV7.byId.get("sandbox-count-chip").textContent, "10");
  migratedV7.click("open-sandbox");
  const sbxHtml = migratedV7.byId.get("modal-root").innerHTML;
  assert.match(sbxHtml, /Flexible Brooklyn lunch/);
  assert.doesNotMatch(sbxHtml, /Old Placeholder/);

  // Fallback from corrupted v7 to valid v6 preserves v6 comments/votes/custom stops
  const migratedV6Fallback = bootApp({
    legacyStore: {
      cult_leaders_nyc_2026_v7: "{corrupted-json",
      cult_leaders_nyc_2026_v6: [
        { id: "sat-4", votes: 14, comments: [{ author: "Alex", text: "v6 note" }] },
        { id: "custom-v6", day: "12/12/2026", time: "3:00 PM", mins: 900, confirmed: false, category: "Drinks", title: "Death & Co", address: "433 E 6th St", lat: 40.7259, lng: -73.9846, votes: 4, comments: [] }
      ]
    }
  });
  const v6Sched = migratedV6Fallback.byId.get("view-schedule").innerHTML;
  const v6Nr = v6Sched.split("</article>").find((c) => c.includes('<h3 class="stop-title">NR</h3>')) || "";
  assert.match(v6Nr, /<span>14<\/span>/);
  assert.match(v6Nr, /<span>\(1\)<\/span>/);
  assert.match(v6Sched, /Death &amp; Co/);

  // Reset modal reflects actual baseline sandbox count dynamically (9, not hardcoded 10)
  app.click("open-reset-modal");
  assert.match(app.byId.get("modal-root").innerHTML, /all 9 Idea Sandbox items/);
});
