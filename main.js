const { app, BrowserWindow, ipcMain, dialog, protocol } = require('electron');
const path = require('path');
const fs = require('fs');
const { initLicense, isLocked } = require('./license.js');
const { initUpdater } = require('./updater.js');

ipcMain.on('get-app-version', e => { e.returnValue = app.getVersion(); });

// Without this, Windows groups the app under Electron's own identity and the taskbar hover
// tooltip / grouping shows "Electron" instead of the app's real name — happens both in dev
// (`npm start`, running electron.exe directly) and, less obviously, in some packaged builds if
// this is left unset. Must be called before `app` is ready, and must match build.appId in
// package.json so a packaged build and a dev run are recognized as the same app.
if (process.platform === 'win32') {
  app.setAppUserModelId('com.mondiro.spinepreviewpro');
}
// Giữ thư mục dữ liệu từ trước khi đổi tên app, để không mất key kích hoạt và cài đặt cũ (KEEP-OLD)
app.setPath('userData', path.join(app.getPath('appData'), 'Spine Preview Pro')); // KEEP-OLD
app.setName('M Spine Preview Pro');
require('./first-run.js').copyFromStandard();

// ---------------------------------------------------------------------------
// spine-asset:// — a real hierarchical URL scheme pointing at files on disk.
//
// PIXI's Spine loader resolves the atlas's page image (the ".png" line inside the .atlas) as a
// path RELATIVE to the atlas's own URL. data: and blob: URLs have no directory structure, so that
// resolution fails with them; a custom scheme keeps the folder layout intact and everything just
// works. Registering it as `standard` is what makes relative resolution behave.
// ---------------------------------------------------------------------------
const ASSET_SCHEME = 'spine-asset';

const MIME_BY_EXT = {
  '.json': 'application/json',
  '.atlas': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
};

protocol.registerSchemesAsPrivileged([{
  scheme: ASSET_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, bypassCSP: true, stream: true }
}]);

function installAssetProtocol() {
  protocol.handle(ASSET_SCHEME, async (request) => {
    const cors = { 'Access-Control-Allow-Origin': '*' };
    try {
      let filePath = decodeURIComponent(new URL(request.url).pathname);
      // On Windows the path arrives as /C:/folder/file.png — drop the leading slash so fs can
      // resolve the drive letter.
      if (/^\/[A-Za-z]:\//.test(filePath)) filePath = filePath.slice(1);
      const bytes = await fs.promises.readFile(filePath);
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: { ...cors, 'Content-Type': MIME_BY_EXT[path.extname(filePath).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' }
      });
    } catch (err) {
      return new Response('Not found', { status: 404, headers: { ...cors, 'Content-Type': 'text/plain; charset=utf-8', 'X-Asset-Error': String(err && err.message) } });
    }
  });
}

const STATE_FILE = path.join(app.getPath('userData'), 'window-state.json');
const MIN_WIDTH = 800;
const MIN_HEIGHT = 600;

function loadWindowState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf-8');
    const state = JSON.parse(raw);
    return {
      width: Math.max(state.width || 1200, MIN_WIDTH),
      height: Math.max(state.height || 800, MIN_HEIGHT),
      x: state.x,
      y: state.y
    };
  } catch (e) {
    return { width: 1200, height: 800 };
  }
}

function saveWindowState(win) {
  if (!win || win.isDestroyed()) return;
  const bounds = win.getBounds();
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(bounds));
  } catch (e) {
    // ignore write failures — not critical
  }
}

let mainWindow;

function createWindow() {
  const state = loadWindowState();
  mainWindow = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    title: 'M Spine Preview Pro',
    backgroundColor: '#1F2126',
    // No Windows title bar: the Mondiro header is the title bar (draggable, see .top in
    // styles.css) and the minimize / maximize / close buttons are drawn over its right end in the
    // header colour. Keeps Snap Layouts, double-click maximize and the native border/shadow.
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#1F2126', symbolColor: '#FFFFFF', height: 58 },
    autoHideMenuBar: true,
    icon: path.join(__dirname, 'build', 'icon.ico'),
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      webSecurity: false
    }
  });

  mainWindow.loadFile('index.html');

  let saveTimer = null;
  const scheduleSave = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveWindowState(mainWindow), 300);
  };
  mainWindow.on('resize', scheduleSave);
  mainWindow.on('move', scheduleSave);
  mainWindow.on('close', () => saveWindowState(mainWindow));
}

app.whenReady().then(() => {
  installAssetProtocol();
  createWindow();
  initLicense(() => mainWindow);
  initUpdater(() => mainWindow);
});

// F12 / Ctrl+Shift+I stay available in the packaged app so a user can copy console errors.
app.on('browser-window-created', (_e, win) => {
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const devtools = input.key === 'F12'
      || (input.control && input.shift && input.key.toLowerCase() === 'i');
    // DevTools stay closed while the app is locked so the lock screen can't simply be deleted.
    if (devtools && !isLocked()) {
      win.webContents.toggleDevTools();
      event.preventDefault();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

// ---- IPC: choose output folder ----
ipcMain.handle('choose-output-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory']
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

// ---- IPC: export a PNG from a dataURL ----
// The PNG goes straight into the chosen folder. A name that is already taken there (an earlier
// export, or two skeletons with the same name in one export) gets _01, _02… appended, so nothing
// is ever overwritten.
ipcMain.handle('export-png', async (event, { outputRoot, fileName, dataUrl }) => {
  if (isLocked()) return { ok: false, error: 'App chưa được kích hoạt.' };
  try {
    fs.mkdirSync(outputRoot, { recursive: true });
    const base = String(fileName).replace(/\.png$/i, '');
    let filePath = path.join(outputRoot, base + '.png');
    for (let n = 1; fs.existsSync(filePath); n++) {
      filePath = path.join(outputRoot, `${base}_${String(n).padStart(2, '0')}.png`);
    }
    const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
    fs.writeFileSync(filePath, Buffer.from(base64, 'base64'));
    return { ok: true, filePath };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Mất shortcut trong Start Menu thì tạo lại khi mở app, để gõ tên trong Start là tìm ra.
// (Bộ cài không tạo lại shortcut khi cập nhật.) Chỉ chạy với bản đã cài, bỏ qua bản DEV / portable.
require('electron').app.whenReady().then(() => {
  const { app, shell } = require('electron'), fs = require('fs'), path = require('path');
  if (process.platform !== 'win32' || !app.isPackaged) return;
  try {
    const dir = path.dirname(process.execPath), name = 'M Spine Preview Pro.lnk';
    if (!fs.readdirSync(dir).some(f => /^uninstall .*\.exe$/i.test(f))) return;
    const menus = [app.getPath('appData'), process.env.ProgramData || 'C:\\ProgramData']
      .map(d => path.join(d, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
    const has = (d, deep) => {
      try { return fs.readdirSync(d, { withFileTypes: true }).some(e => e.isDirectory() ? deep && has(path.join(d, e.name), false) : e.name.toLowerCase() === name.toLowerCase()); } catch { return false; }
    };
    if (menus.some(d => has(d, true))) return;
    fs.mkdirSync(menus[0], { recursive: true });
    shell.writeShortcutLink(path.join(menus[0], name), 'create', { target: process.execPath, cwd: dir, appUserModelId: 'com.mondiro.spinepreviewpro' });
  } catch (e) { console.error('start menu shortcut:', e); }
});
