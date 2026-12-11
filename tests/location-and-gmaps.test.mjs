import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const HTML = fs.readFileSync(path.resolve(process.cwd(), "index.html"), "utf8");
const SCRIPT = [...HTML.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].at(-1)[1];

function bootApp({ geolocation = null, items = null } = {}) {
  const byId = new Map();
  const clicks = [];
  const mkEl = (id, cls = []) => {
    const set = new Set(cls);
    const el = {
      id, style: {}, innerHTML: "", className: cls.join(" "),
      classList: { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c) },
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
    navigator: geolocation ? { geolocation } : {},
    console, setTimeout: () => 1, clearTimeout() {}, requestAnimationFrame() {},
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

test("Google Maps URLs use clean queries, exact coords for vague stops, and valid multi-stop routes", () => {
  assert.doesNotThrow(() => new vm.Script(SCRIPT));
  const app = bootApp();

  // Schedule links strip "(Cabinet)" and use exact coords for neighborhood-only stops
  const schedHtml = app.byId.get("view-schedule").innerHTML;
  assert.match(schedHtml, /query=Miracle%20on%209th%20Street%2C%20649%20E%209th%20St%2C%20New%20York%2C%20NY%2010009/);
  assert.match(schedHtml, /query=40\.742900%2C-73\.988500/);

  // Day Map Home Base info card strips "★ Home Base:" and multi-stop route uses %7C + walking
  app.click("switch-tab", { "data-tab": "daymap" });
  app.click("select-pin", { "data-pin": "HOME_BASE" });
  const dayHtml = app.byId.get("view-daymap").innerHTML;
  assert.match(dayHtml, /query=Moxy%20NYC%20Lower%20East%20Side%2C%20145%20Bowery/);
  assert.doesNotMatch(dayHtml, /Home%20Base%3A/);
  assert.match(dayHtml, /google\.com\/maps\/dir\/\?api=1&amp;origin=.*&amp;waypoints=.*%7C.*&amp;travelmode=walking/);

  // User-added stop without street number searches venue + neighborhood rather than inferred LES coords
  const custom = bootApp({
    items: [{ id: "custom-1", day: "12/11/2026", time: "3:00 PM", mins: 900, confirmed: true, category: "Drinks", title: "Dead Rabbit", address: "FiDi", lat: 40.7064, lng: -74.0065, coordsInferred: true, votes: 1, comments: [] }]
  });
  assert.match(custom.byId.get("view-schedule").innerHTML, /query=Dead%20Rabbit%2C%20FiDi/);
});

test("Current location renders on Day Map and All Map and updates via My Location + watchPosition", () => {
  let watchCb = null;
  const app = bootApp({
    geolocation: {
      getCurrentPosition(ok) { ok({ coords: { latitude: 40.7359, longitude: -73.9911, accuracy: 20 } }); },
      watchPosition(ok) { watchCb = ok; return 1; }
    }
  });

  app.click("switch-tab", { "data-tab": "daymap" });
  assert.match(app.byId.get("view-daymap").innerHTML, /data-pin="USER_LOCATION"/);
  assert.match(app.byId.get("view-daymap").innerHTML, /data-action="locate-me"/);

  app.click("locate-me");
  assert.match(app.byId.get("view-daymap").innerHTML, /Your Current Location/);

  watchCb({ coords: { latitude: 40.741, longitude: -73.989, accuracy: 15 } });
  app.click("switch-tab", { "data-tab": "allmap" });
  assert.match(app.byId.get("view-allmap").innerHTML, /data-pin="USER_LOCATION"/);
});
