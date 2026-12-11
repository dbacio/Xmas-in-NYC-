import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const HTML = fs.readFileSync(path.resolve(process.cwd(), "index.html"), "utf8");
const SCRIPT = [...HTML.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].at(-1)[1];

function bootApp({ geolocation = null, permissionState = null, items = null } = {}) {
  const byId = new Map();
  const clicks = [];
  const mkEl = (id, cls = []) => {
    let html = "";
    const set = new Set(cls);
    const attrs = new Map();
    const el = {
      id, style: {}, className: cls.join(" "), renderCount: 0,
      classList: { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c) },
      get innerHTML() { return html; },
      set innerHTML(v) {
        html = String(v);
        el.renderCount++;
        if (html.includes('id="svg-user-location-pin"')) {
          byId.set("svg-user-location-pin", mkEl("svg-user-location-pin"));
        } else if (id === "view-daymap" || id === "view-allmap") {
          byId.delete("svg-user-location-pin");
        }
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      appendChild() {}, removeChild() {}, addEventListener() {}, querySelectorAll: () => [], closest: () => null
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

  const nav = {};
  if (geolocation) nav.geolocation = geolocation;
  if (permissionState) nav.permissions = { query: () => Promise.resolve({ state: permissionState }) };

  const store = new Map(items ? [["cult_leaders_nyc_2026_v6", JSON.stringify(items)]] : []);
  vm.runInContext(SCRIPT, vm.createContext({
    window: { innerWidth: 1200, innerHeight: 800, location: { href: "" }, addEventListener() {} },
    document: {
      body: mkEl("body"),
      getElementById: (id) => byId.get(id) || null,
      querySelectorAll: () => [],
      createElement: () => ({ style: {}, select() {} }),
      addEventListener: (t, fn) => { if (t === "click") clicks.push(fn); }
    },
    localStorage: { getItem: (k) => store.get(k) || null, setItem: (k, v) => store.set(k, String(v)) },
    navigator: nav, console, setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame() {},
    encodeURIComponent, isFinite, Math, Date, Array, Object, String, Number, JSON, RegExp, parseInt, parseFloat
  }));

  return {
    byId,
    click(action, attrs = {}) {
      const target = { getAttribute: (n) => (n === "data-action" ? action : attrs[n] ?? null), closest: (s) => (s === "[data-action]" ? target : null) };
      clicks.forEach((fn) => fn({ target, preventDefault() {}, stopPropagation() {} }));
    }
  };
}

test("Google Maps URLs clean queries, reject ordinal street false-positives, and deduplicate Home Base routes", () => {
  assert.doesNotThrow(() => new vm.Script(SCRIPT));
  const app = bootApp();

  const schedHtml = app.byId.get("view-schedule").innerHTML;
  assert.match(schedHtml, /query=Miracle%20on%209th%20Street%2C%20649%20E%209th%20St%2C%20New%20York%2C%20NY%2010009/);
  assert.match(schedHtml, /query=40\.742900%2C-73\.988500/);
  // Sat 12/12 "42nd St & 6th Ave" is an ordinal street, not a building number -> exact coords
  assert.match(schedHtml, /query=40\.753600%2C-73\.983200/);

  app.click("switch-tab", { "data-tab": "daymap" });
  app.click("select-pin", { "data-pin": "HOME_BASE" });
  const dayHtml = app.byId.get("view-daymap").innerHTML;
  assert.match(dayHtml, /query=Moxy%20NYC%20Lower%20East%20Side%2C%20145%20Bowery/);
  assert.doesNotMatch(dayHtml, /Home%20Base%3A/);
  assert.match(dayHtml, /google\.com\/maps\/dir\/\?api=1&amp;origin=.*&amp;waypoints=.*%7C.*&amp;travelmode=walking/);

  // Confirmed Only on Thu 12/10 only has Moxy check-in -> collapses to Home Base place URL (no 145 Bowery -> 145 Bowery)
  app.click("select-single-map-day", { "data-day": "12/10/2026" });
  app.click("set-status-filter", { "data-status": "CONFIRMED" });
  assert.match(app.byId.get("view-daymap").innerHTML, /maps\/search\/\?api=1&amp;query=Moxy%20NYC%20Lower%20East%20Side/);

  // User-added stop without street number searches venue + neighborhood rather than inferred LES coords
  const custom = bootApp({
    items: [{ id: "custom-1", day: "12/11/2026", time: "3:00 PM", mins: 900, confirmed: true, category: "Drinks", title: "Dead Rabbit", address: "FiDi", lat: 40.7064, lng: -74.0065, coordsInferred: true, votes: 1, comments: [] }]
  });
  assert.match(custom.byId.get("view-schedule").innerHTML, /query=Dead%20Rabbit%2C%20FiDi/);
});

test("Current location avoids cold prompt, updates SVG in-place without reloading OSM iframe, and flags out-of-bounds GPS", async () => {
  let geoCalls = 0;
  let watchCb = null;
  const app = bootApp({
    permissionState: "prompt",
    geolocation: {
      getCurrentPosition(ok) { geoCalls++; ok({ coords: { latitude: 40.7359, longitude: -73.9911, accuracy: 20 } }); },
      watchPosition(ok) { watchCb = ok; return 1; }
    }
  });

  // Switching to Day Map when permission is "prompt" must NOT cold-prompt
  app.click("switch-tab", { "data-tab": "daymap" });
  await Promise.resolve();
  assert.equal(geoCalls, 0);

  // Clicking My Location locates user, renders SVG pin, and shows info card
  app.click("locate-me");
  assert.equal(geoCalls, 1);
  assert.match(app.byId.get("view-daymap").innerHTML, /id="svg-user-location-pin"/);
  assert.match(app.byId.get("view-daymap").innerHTML, /Your Current Location/);

  // In OSM iframe mode, watchPosition ticks must NOT re-render/reload the iframe
  app.click("set-map-mode", { "data-target": "day", "data-mode": "osm" });
  const osmRenders = app.byId.get("view-daymap").renderCount;
  watchCb({ coords: { latitude: 40.738, longitude: -73.99, accuracy: 15 } });
  assert.equal(app.byId.get("view-daymap").renderCount, osmRenders);

  // Out-of-bounds GPS (San Francisco) shows distance hint instead of clamping a misleading pin onto NYC
  app.click("set-map-mode", { "data-target": "day", "data-mode": "vector" });
  app.click("select-pin", { "data-pin": "" });
  watchCb({ coords: { latitude: 37.7749, longitude: -122.4194, accuracy: 20 } });
  assert.doesNotMatch(app.byId.get("view-daymap").innerHTML, /id="svg-user-location-pin"/);
  assert.match(app.byId.get("view-daymap").innerHTML, /outside map view/);
});
