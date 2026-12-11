/**
 * Cult Leaders Takeover NYC — Two-Way Google Sheets Sync (Apps Script Web App)
 *
 * Spreadsheet: https://docs.google.com/spreadsheets/d/1sOnUpZS-7kTl2zvnJsPg_8d_YBOepV7eh5LXjh3L0B8/edit
 *
 * Setup (2 minutes):
 * 1. Open your Google Sheet -> Extensions -> Apps Script.
 * 2. Replace Code.gs with this entire file and Save (Cmd/Ctrl+S).
 * 3. Click Deploy -> New deployment -> Select type: Web app.
 *    - Description: NYC Trip 2-Way Sync
 *    - Execute as: Me
 *    - Who has access: Anyone
 * 4. Click Deploy, authorize once (Advanced -> Go to project -> Allow),
 *    and copy the Web App URL (https://script.google.com/macros/s/.../exec).
 * 5. Paste that URL into the app's "Sheet Sync" modal (or APPS_SCRIPT_URL in index.html).
 *
 * Optional write protection:
 *   In Apps Script -> Project Settings -> Script Properties, add a property named
 *   SYNC_KEY with any secret passphrase. Leave unset for zero-config group access.
 */

var SPREADSHEET_ID = "1sOnUpZS-7kTl2zvnJsPg_8d_YBOepV7eh5LXjh3L0B8";
var SHEET_NAME = "Sheet1";
var DEFAULT_YEAR = 2026;
var SYNC_COLUMNS = ["App ID", "Votes", "Comments", "Transit", "Coords"];

/**
 * Optional helper you can run once from the Apps Script editor to create the
 * right-hand sync columns (App ID, Votes, Comments, Transit, Coords) up front.
 * Writes also create these automatically if missing.
 */
function setupSyncColumns() {
  var sheet = getTargetSheet_();
  ensureSyncColumns_(sheet);
}

function doGet(e) {
  try {
    var params = (e && e.parameter) ? e.parameter : {};
    if (!isAuthorized_(params.key)) {
      return jsonResponse_({ ok: false, error: "Unauthorized: invalid sync key" });
    }
    var sheet = getTargetSheet_();
    var items = readAllItems_(sheet);
    return jsonResponse_({
      ok: true,
      sheetName: sheet.getName(),
      updatedAt: new Date().toISOString(),
      items: items
    });
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    var raw = (e && e.postData && e.postData.contents) ? e.postData.contents : "{}";
    var payload = JSON.parse(raw);
    if (!payload || typeof payload !== "object") {
      return jsonResponse_({ ok: false, error: "Invalid JSON payload" });
    }
    if (!isAuthorized_(payload.key)) {
      return jsonResponse_({ ok: false, error: "Unauthorized: invalid sync key" });
    }

    var action = String(payload.action || "sync").toLowerCase();
    var sheet = getTargetSheet_();

    if (action === "ping" || action === "sync") {
      return jsonResponse_({
        ok: true,
        sheetName: sheet.getName(),
        updatedAt: new Date().toISOString(),
        items: readAllItems_(sheet)
      });
    }

    lock.waitLock(15000);
    locked = true;

    var colMap = ensureSyncColumns_(sheet);

    if (action === "upsert") {
      var item = payload.item || {};
      var savedId = upsertItem_(sheet, colMap, item, payload.prevTitle || "");
      SpreadsheetApp.flush();
      return jsonResponse_({
        ok: true,
        id: savedId,
        sheetName: sheet.getName(),
        updatedAt: new Date().toISOString(),
        items: readAllItems_(sheet)
      });
    }

    if (action === "delete") {
      var deleted = deleteItem_(sheet, colMap, payload.id, payload.rowNumber, payload.prevTitle || "");
      SpreadsheetApp.flush();
      return jsonResponse_({
        ok: true,
        deleted: deleted,
        sheetName: sheet.getName(),
        updatedAt: new Date().toISOString(),
        items: readAllItems_(sheet)
      });
    }

    if (action === "vote") {
      var delta = Number(payload.delta);
      if (!isFinite(delta) || (delta !== 1 && delta !== -1)) {
        return jsonResponse_({ ok: false, error: "Vote delta must be 1 or -1" });
      }
      var newVotes = applyVote_(sheet, colMap, payload.id, payload.rowNumber, payload.prevTitle || "", delta);
      SpreadsheetApp.flush();
      return jsonResponse_({
        ok: true,
        id: payload.id,
        votes: newVotes,
        sheetName: sheet.getName(),
        updatedAt: new Date().toISOString(),
        items: readAllItems_(sheet)
      });
    }

    if (action === "comment") {
      var author = String(payload.author || "Holiday Elf").trim().slice(0, 40);
      var text = String(payload.text || "").trim().slice(0, 500);
      if (!text) {
        return jsonResponse_({ ok: false, error: "Comment text is required" });
      }
      var comments = appendComment_(sheet, colMap, payload.id, payload.rowNumber, payload.prevTitle || "", author, text);
      SpreadsheetApp.flush();
      return jsonResponse_({
        ok: true,
        id: payload.id,
        comments: comments,
        sheetName: sheet.getName(),
        updatedAt: new Date().toISOString(),
        items: readAllItems_(sheet)
      });
    }

    return jsonResponse_({ ok: false, error: "Unknown action: " + action });
  } catch (err) {
    return jsonResponse_({ ok: false, error: String(err && err.message ? err.message : err) });
  } finally {
    if (locked) {
      try { lock.releaseLock(); } catch (ignore) {}
    }
  }
}

/* =========================================================================
   INTERNAL SHEET HELPERS
   ========================================================================= */

function getTargetSheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet() || SpreadsheetApp.openById(SPREADSHEET_ID);
  if (!ss) throw new Error("Could not open spreadsheet " + SPREADSHEET_ID);
  var sheet = ss.getSheetByName(SHEET_NAME);
  return sheet || ss.getSheets()[0];
}

function isAuthorized_(providedKey) {
  try {
    var expected = PropertiesService.getScriptProperties().getProperty("SYNC_KEY");
    if (!expected) return true;
    return String(providedKey || "") === String(expected);
  } catch (err) {
    return true;
  }
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getColumnMap_(sheet) {
  var lastCol = Math.max(sheet.getLastColumn(), 1);
  var headerRow = sheet.getRange(1, 1, 1, lastCol).getDisplayValues()[0];
  var map = {};
  var lastNonEmptyCol = 0;
  for (var i = 0; i < headerRow.length; i++) {
    var raw = String(headerRow[i] || "").trim();
    if (raw) {
      lastNonEmptyCol = i + 1;
      map[raw.toLowerCase()] = i + 1;
    }
  }
  return {
    activity: map["activity"] || 1,
    category: map["category"] || 2,
    confirmed: map["confirmed?"] || map["confirmed"] || 3,
    scheduledDay: map["scheduled day"] || map["day"] || map["date"] || 4,
    timeSlot: map["time slot"] || 5,
    confirmedTime: map["confirmed time"] || map["time"] || 6,
    blockDuration: map["block duration"] || 7,
    address: map["neighborhood / area"] || map["address"] || 8,
    reservationStatus: map["reservation status"] || 9,
    notes: map["activity notes"] || map["notes"] || 10,
    constraints: map["scheduling constraints"] || 11,
    appId: map["app id"] || 0,
    votes: map["votes"] || 0,
    comments: map["comments"] || 0,
    transit: map["transit"] || 0,
    coords: map["coords"] || 0,
    lastHeaderCol: Math.max(lastNonEmptyCol, 11)
  };
}

function ensureSyncColumns_(sheet) {
  var colMap = getColumnMap_(sheet);
  var nextCol = colMap.lastHeaderCol + 1;
  var needed = [
    { key: "appId", label: "App ID" },
    { key: "votes", label: "Votes" },
    { key: "comments", label: "Comments" },
    { key: "transit", label: "Transit" },
    { key: "coords", label: "Coords" }
  ];

  for (var i = 0; i < needed.length; i++) {
    if (!colMap[needed[i].key]) {
      if (nextCol > sheet.getMaxColumns()) {
        sheet.insertColumnAfter(sheet.getMaxColumns());
      }
      sheet.getRange(1, nextCol).setValue(needed[i].label);
      colMap[needed[i].key] = nextCol;
      colMap.lastHeaderCol = nextCol;
      nextCol += 1;
    }
  }
  return colMap;
}

function slugify_(text) {
  var s = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return s || "item";
}

function normalizeDay_(raw) {
  var s = String(raw || "").trim();
  if (!s || /^sandbox$/i.test(s) || /^\(unscheduled\)$/i.test(s)) {
    return "SANDBOX";
  }
  var m = s.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/);
  if (m) {
    var mm = parseInt(m[1], 10);
    var dd = parseInt(m[2], 10);
    var yy = m[3] ? parseInt(m[3], 10) : DEFAULT_YEAR;
    if (yy < 100) yy = 2000 + yy;
    return mm + "/" + dd + "/" + yy;
  }
  return s;
}

function formatClockTime_(raw) {
  var s = String(raw || "").trim();
  if (!s) return "";
  // Convert 24-hour clock strings like "21:30" or "9:00" when no AM/PM is present
  var m24 = s.match(/^(\d{1,2}):(\d{2})$/);
  if (m24) {
    var h = parseInt(m24[1], 10);
    var min = m24[2];
    if (h >= 0 && h <= 23) {
      var suffix = h >= 12 ? "PM" : "AM";
      var h12 = h % 12;
      if (h12 === 0) h12 = 12;
      return h12 + ":" + min + " " + suffix;
    }
  }
  return s;
}

function isClockTimeString_(str) {
  var s = String(str || "").trim();
  return /^\d{1,2}(:\d{2})?\s*(am|pm)$/i.test(s) || /^\d{1,2}:\d{2}$/.test(s);
}

function parseCoordsString_(raw) {
  var s = String(raw || "").trim();
  if (!s) return null;
  var m = s.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if (!m) return null;
  var lat = parseFloat(m[1]);
  var lng = parseFloat(m[2]);
  if (!isFinite(lat) || !isFinite(lng)) return null;
  return { lat: lat, lng: lng };
}

function parseCommentsJson_(raw) {
  var s = String(raw || "").trim();
  if (!s) return [];
  try {
    var parsed = JSON.parse(s);
    if (!Array.isArray(parsed)) return [];
    var out = [];
    for (var i = 0; i < parsed.length; i++) {
      var c = parsed[i];
      if (c && typeof c.text === "string" && c.text.trim()) {
        out.push({
          author: String(c.author || "Holiday Elf"),
          text: String(c.text),
          at: c.at ? String(c.at) : ""
        });
      }
    }
    return out;
  } catch (err) {
    return [];
  }
}

function safeCellText_(val) {
  var s = String(val === null || val === undefined ? "" : val);
  if (/^\s*[=+\-@]/.test(s)) {
    return "'" + s;
  }
  return s;
}

function mapAppCategoryToSheet_(appCat, existingSheetCat) {
  var normExisting = mapSheetCategoryToApp_(existingSheetCat || "");
  if (existingSheetCat && normExisting === appCat) {
    return existingSheetCat;
  }
  var map = {
    "Dining": "Dinner",
    "Drinks": "Cocktails",
    "Activity": "Sightseeing",
    "Shopping": "Shopping",
    "Show": "Entertainment",
    "Nightlife": "Entertainment",
    "Hotel": "Travel/logistics"
  };
  return map[appCat] || appCat || "Sightseeing";
}

function mapSheetCategoryToApp_(sheetCat, title) {
  var c = String(sheetCat || "").trim().toLowerCase();
  var t = String(title || "").toLowerCase();
  if (c === "dining" || c === "breakfast" || c === "lunch" || c === "dinner" || c.indexOf("food") !== -1) return "Dining";
  if (c === "drinks" || c === "cocktails" || c === "bar") return "Drinks";
  if (c === "shopping") return "Shopping";
  if (c === "hotel" || c.indexOf("travel") !== -1 || c.indexOf("logistics") !== -1) return "Hotel";
  if (c === "show") return "Show";
  if (c === "nightlife") return "Nightlife";
  if (c === "entertainment") {
    if (t.indexOf("comedy") !== -1 || t.indexOf("club") !== -1 || t.indexOf("late") !== -1) return "Nightlife";
    if (t.indexOf("rink") !== -1 || t.indexOf("skating") !== -1) return "Activity";
    return "Show";
  }
  return "Activity";
}

function readAllItems_(sheet) {
  var lastRow = sheet.getLastRow();
  var lastCol = Math.max(sheet.getLastColumn(), 1);
  if (lastRow < 2) return [];

  var colMap = getColumnMap_(sheet);
  var range = sheet.getRange(2, 1, lastRow - 1, lastCol);
  var displayRows = range.getDisplayValues();
  var rawRows = range.getValues();

  var usedIds = {};
  var items = [];

  for (var i = 0; i < displayRows.length; i++) {
    var dRow = displayRows[i];
    var rRow = rawRows[i];
    var title = String(dRow[colMap.activity - 1] || "").trim();
    if (!title) continue;

    var rowNumber = i + 2;
    var explicitId = colMap.appId ? String(dRow[colMap.appId - 1] || "").trim() : "";
    var id = explicitId;
    if (!id) {
      var baseId = "sheet-" + slugify_(title);
      id = baseId;
      var suffix = 2;
      while (usedIds[id]) {
        id = baseId + "-" + suffix;
        suffix += 1;
      }
    }
    usedIds[id] = true;

    var sheetCategory = String(dRow[colMap.category - 1] || "").trim();
    var rawConf = rRow[colMap.confirmed - 1];
    var dispConf = String(dRow[colMap.confirmed - 1] || "").trim().toUpperCase();
    var day = normalizeDay_(dRow[colMap.scheduledDay - 1]);
    var confirmed = (rawConf === true || dispConf === "TRUE") && day !== "SANDBOX";

    var timeSlot = String(dRow[colMap.timeSlot - 1] || "").trim();
    var confirmedTime = formatClockTime_(dRow[colMap.confirmedTime - 1]);
    var displayTime = confirmedTime || timeSlot || (day === "SANDBOX" ? "Idea" : "Flex");

    var votesRaw = colMap.votes ? parseInt(dRow[colMap.votes - 1], 10) : 0;
    var votes = isFinite(votesRaw) && votesRaw >= 0 ? votesRaw : 0;
    var comments = colMap.comments ? parseCommentsJson_(dRow[colMap.comments - 1]) : [];
    var transit = colMap.transit ? String(dRow[colMap.transit - 1] || "").trim() : "";
    var coords = colMap.coords ? parseCoordsString_(dRow[colMap.coords - 1]) : null;

    items.push({
      id: id,
      rowNumber: rowNumber,
      day: day,
      time: displayTime,
      timeSlot: timeSlot,
      confirmedTime: confirmedTime,
      confirmed: confirmed,
      category: mapSheetCategoryToApp_(sheetCategory, title),
      sheetCategory: sheetCategory,
      title: title,
      blockDuration: String(dRow[colMap.blockDuration - 1] || "").trim(),
      address: String(dRow[colMap.address - 1] || "").trim(),
      reservationStatus: String(dRow[colMap.reservationStatus - 1] || "").trim(),
      notes: String(dRow[colMap.notes - 1] || "").trim(),
      constraints: String(dRow[colMap.constraints - 1] || "").trim(),
      transit: transit,
      votes: votes,
      comments: comments,
      lat: coords ? coords.lat : null,
      lng: coords ? coords.lng : null
    });
  }

  return items;
}

function findItemRow_(sheet, colMap, id, rowNumber, prevTitle) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return -1;

  var lastCol = Math.max(sheet.getLastColumn(), colMap.lastHeaderCol);
  var displayRows = sheet.getRange(2, 1, lastRow - 1, lastCol).getDisplayValues();

  // 1. Exact App ID match
  if (id && colMap.appId) {
    for (var i = 0; i < displayRows.length; i++) {
      var cellId = String(displayRows[i][colMap.appId - 1] || "").trim();
      if (cellId && cellId === id) {
        return i + 2;
      }
    }
  }

  // 2. Fallback: rowNumber + matching Activity title on a row without an App ID yet
  var targetRowNum = parseInt(rowNumber, 10);
  if (isFinite(targetRowNum) && targetRowNum >= 2 && targetRowNum <= lastRow) {
    var rowArr = displayRows[targetRowNum - 2];
    var existingId = colMap.appId ? String(rowArr[colMap.appId - 1] || "").trim() : "";
    var rowTitle = String(rowArr[colMap.activity - 1] || "").trim();
    if (!existingId && rowTitle && (!prevTitle || rowTitle === String(prevTitle).trim())) {
      return targetRowNum;
    }
  }

  // 3. Fallback: deterministic slug match for rows without an App ID yet
  if (id) {
    var usedIds = {};
    for (var j = 0; j < displayRows.length; j++) {
      var t = String(displayRows[j][colMap.activity - 1] || "").trim();
      if (!t) continue;
      var exId = colMap.appId ? String(displayRows[j][colMap.appId - 1] || "").trim() : "";
      if (exId) {
        usedIds[exId] = true;
        continue;
      }
      var base = "sheet-" + slugify_(t);
      var candidate = base;
      var k = 2;
      while (usedIds[candidate]) {
        candidate = base + "-" + k;
        k += 1;
      }
      usedIds[candidate] = true;
      if (candidate === id) {
        return j + 2;
      }
    }
  }

  return -1;
}

function findNextInsertRow_(sheet, colMap) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return 2;
  var activities = sheet.getRange(2, colMap.activity, lastRow - 1, 1).getDisplayValues();
  var lastNonEmpty = 1;
  for (var i = 0; i < activities.length; i++) {
    if (String(activities[i][0] || "").trim()) {
      lastNonEmpty = i + 2;
    }
  }
  var nextRow = lastNonEmpty + 1;
  if (nextRow > sheet.getMaxRows()) {
    sheet.insertRowAfter(sheet.getMaxRows());
  }
  return nextRow;
}

function inferTimeSlot_(timeStr) {
  var s = String(timeStr || "").toLowerCase();
  if (!s || s === "idea") return "";
  if (s.indexOf("late") !== -1) return "Late Night";
  if (s.indexOf("morning") !== -1 || s.indexOf("brunch") !== -1 || s.indexOf("lunch") !== -1) return "Brunch/Lunch";
  if (s.indexOf("afternoon") !== -1) return "Afternoon";
  if (s.indexOf("evening") !== -1) return "Evening";
  if (s.indexOf("night") !== -1) return "Night";
  var m = s.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/);
  if (!m) return "";
  var h = parseInt(m[1], 10);
  var ap = m[3];
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  if (h < 13) return "Brunch/Lunch";
  if (h < 17) return "Afternoon";
  if (h < 20) return "Evening";
  if (h < 23) return "Night";
  return "Late Night";
}

function upsertItem_(sheet, colMap, item, prevTitle) {
  var title = String(item.title || "").trim().slice(0, 200);
  if (!title) throw new Error("Activity title is required");

  var id = String(item.id || "").trim() || ("custom-" + new Date().getTime());
  var rowIndex = findItemRow_(sheet, colMap, id, item.rowNumber, prevTitle);
  var isNew = rowIndex === -1;
  if (isNew) {
    rowIndex = findNextInsertRow_(sheet, colMap);
  }

  var existingSheetCat = isNew ? "" : String(sheet.getRange(rowIndex, colMap.category).getDisplayValue() || "").trim();
  var existingTimeSlot = isNew ? "" : String(sheet.getRange(rowIndex, colMap.timeSlot).getDisplayValue() || "").trim();
  var day = normalizeDay_(item.day);
  var confirmed = Boolean(item.confirmed) && day !== "SANDBOX";
  var timeStr = String(item.time || "").trim();

  var confirmedTimeToWrite = "";
  var timeSlotToWrite = existingTimeSlot;
  if (day === "SANDBOX" && (!timeStr || /^idea$/i.test(timeStr))) {
    confirmedTimeToWrite = "";
  } else if (isClockTimeString_(timeStr)) {
    confirmedTimeToWrite = formatClockTime_(timeStr);
    if (!timeSlotToWrite) {
      timeSlotToWrite = inferTimeSlot_(confirmedTimeToWrite);
    }
  } else if (timeStr) {
    confirmedTimeToWrite = "";
    timeSlotToWrite = timeStr;
  }

  sheet.getRange(rowIndex, colMap.activity).setValue(safeCellText_(title));
  sheet.getRange(rowIndex, colMap.category).setValue(safeCellText_(mapAppCategoryToSheet_(String(item.category || "Activity"), existingSheetCat)));
  sheet.getRange(rowIndex, colMap.confirmed).setValue(confirmed);
  sheet.getRange(rowIndex, colMap.scheduledDay).setValue(day === "SANDBOX" ? "" : day);
  sheet.getRange(rowIndex, colMap.timeSlot).setValue(safeCellText_(timeSlotToWrite));
  sheet.getRange(rowIndex, colMap.confirmedTime).setValue(safeCellText_(confirmedTimeToWrite));
  sheet.getRange(rowIndex, colMap.address).setValue(safeCellText_(String(item.address || "").trim().slice(0, 240)));
  sheet.getRange(rowIndex, colMap.notes).setValue(safeCellText_(String(item.notes || "").trim().slice(0, 2000)));
  sheet.getRange(rowIndex, colMap.appId).setValue(id);

  if (typeof item.transit === "string") {
    sheet.getRange(rowIndex, colMap.transit).setValue(safeCellText_(item.transit.trim().slice(0, 300)));
  }
  if (isNew) {
    var initVotes = parseInt(item.votes, 10);
    sheet.getRange(rowIndex, colMap.votes).setValue(isFinite(initVotes) && initVotes >= 0 ? initVotes : 0);
    if (Array.isArray(item.comments) && item.comments.length > 0) {
      sheet.getRange(rowIndex, colMap.comments).setValue(JSON.stringify(item.comments));
    }
  }
  if (typeof item.lat === "number" && isFinite(item.lat) && typeof item.lng === "number" && isFinite(item.lng) && !item.coordsInferred) {
    sheet.getRange(rowIndex, colMap.coords).setValue(item.lat.toFixed(6) + "," + item.lng.toFixed(6));
  } else if (item.coordsInferred) {
    sheet.getRange(rowIndex, colMap.coords).setValue("");
  }

  return id;
}

function deleteItem_(sheet, colMap, id, rowNumber, prevTitle) {
  var rowIndex = findItemRow_(sheet, colMap, id, rowNumber, prevTitle);
  if (rowIndex < 2) return false;
  sheet.deleteRow(rowIndex);
  return true;
}

function applyVote_(sheet, colMap, id, rowNumber, prevTitle, delta) {
  var rowIndex = findItemRow_(sheet, colMap, id, rowNumber, prevTitle);
  if (rowIndex < 2) throw new Error("Item not found in sheet");
  var current = parseInt(sheet.getRange(rowIndex, colMap.votes).getDisplayValue(), 10);
  if (!isFinite(current) || current < 0) current = 0;
  var next = Math.max(0, current + delta);
  if (id) {
    var existingId = String(sheet.getRange(rowIndex, colMap.appId).getDisplayValue() || "").trim();
    if (!existingId) sheet.getRange(rowIndex, colMap.appId).setValue(id);
  }
  sheet.getRange(rowIndex, colMap.votes).setValue(next);
  return next;
}

function appendComment_(sheet, colMap, id, rowNumber, prevTitle, author, text) {
  var rowIndex = findItemRow_(sheet, colMap, id, rowNumber, prevTitle);
  if (rowIndex < 2) throw new Error("Item not found in sheet");
  var comments = parseCommentsJson_(sheet.getRange(rowIndex, colMap.comments).getDisplayValue());
  comments.push({
    author: author,
    text: text,
    at: new Date().toISOString()
  });
  if (id) {
    var existingId = String(sheet.getRange(rowIndex, colMap.appId).getDisplayValue() || "").trim();
    if (!existingId) sheet.getRange(rowIndex, colMap.appId).setValue(id);
  }
  sheet.getRange(rowIndex, colMap.comments).setValue(JSON.stringify(comments));
  return comments;
}
