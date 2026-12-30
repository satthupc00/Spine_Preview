// ---------------------------------------------------------------------------
// First start of Spine Preview Pro on a machine that already has the standard Spine Preview: copy
// its activation, admin login and UI settings, so nothing has to be entered again. Only copies —
// the standard app's own folder is never changed. Runs before `app` is ready, because Chromium
// reads "Local State" (which holds the safeStorage key admin.dat is encrypted with) right after.
// ---------------------------------------------------------------------------
const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const ITEMS = ['Local State', 'admin.dat', 'license.json', 'device.json', 'window-state.json', 'Local Storage'];

function copyFromStandard() {
  const to = app.getPath('userData');
  const from = path.join(app.getPath('appData'), 'Spine Preview');
  const marker = path.join(to, 'first-run.json');
  try {
    if (fs.existsSync(marker)) return;
    fs.mkdirSync(to, { recursive: true });
    if (path.resolve(from) !== path.resolve(to) && fs.existsSync(from) && !fs.existsSync(path.join(to, 'Local State'))) {
      ITEMS.forEach(name => {
        const src = path.join(from, name);
        try {
          if (fs.existsSync(src)) fs.cpSync(src, path.join(to, name), { recursive: true, filter: f => path.basename(f) !== 'LOCK' });
        } catch (e) { /* in use or unreadable: that item just starts fresh */ }
      });
    }
    fs.writeFileSync(marker, JSON.stringify({ at: Date.now() }));
  } catch (e) { /* not critical */ }
}

module.exports = { copyFromStandard };
