# Google Sheets Two-Way Sync (Apps Script)

[index.html](../index.html) reads live from the public Google Sheet automatically on load (read-only). Deploying [`Code.gs`](./Code.gs) as a Google Apps Script Web App enables **full two-way sync** (adding/editing/deleting stops, confirming/shifting days, promoting sandbox ideas, voting, and commenting all write back to `Sheet1`).

## Deploy Steps (~2 minutes)

1. Open the spreadsheet: <https://docs.google.com/spreadsheets/d/1sOnUpZS-7kTl2zvnJsPg_8d_YBOepV7eh5LXjh3L0B8/edit?gid=0#gid=0>
2. Go to **Extensions → Apps Script**.
3. Replace the default contents of `Code.gs` with [`apps-script/Code.gs`](./Code.gs) and save (`Cmd+S` / `Ctrl+S`).
4. Click **Deploy → New deployment**.
5. Click the gear icon next to *Select type* and choose **Web app**.
   - **Description:** `NYC Trip 2-Way Sync`
   - **Execute as:** `Me`
   - **Who has access:** `Anyone`
6. Click **Deploy** and authorize once (**Advanced → Go to project → Allow**).
7. Copy the Web App URL (`https://script.google.com/macros/s/.../exec`).
8. Either:
   - Paste it into the **☁️ Sheet Sync** button in the app header (and click **Share Link** to share the pre-connected URL with friends), **or**
   - Hardcode it in `APPS_SCRIPT_URL` near the top of `<script>` in `index.html` and commit so every visitor gets two-way sync automatically.

## How It Preserves Your Sheet

- Columns **A–K** (`Activity` through `Scheduling constraints`) keep their exact structure and formatting.
- On the first write (or if you run `setupSyncColumns()` manually), 5 lightweight metadata columns (`App ID`, `Votes`, `Comments`, `Transit`, `Coords`) are appended to the right of your existing headers (columns **L–P**).
- Trailing blank rows containing `FALSE` checkboxes are ignored on reads, and newly added stops insert immediately below the last active row rather than at row 1001.
- Concurrent edits use `LockService.getScriptLock()` so simultaneous votes/comments/edits never clobber each other.

## Optional Write Passcode

If you want to restrict writes with a shared passcode, open **Project Settings → Script Properties** in Apps Script and add `SYNC_KEY` with your passphrase. Enter the same key in the app's **☁️ Sheet Sync** modal.
