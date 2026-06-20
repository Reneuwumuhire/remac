'use strict';

const { app, BrowserWindow, Tray, ipcMain, nativeImage, screen, shell, Notification } = require('electron');
const path = require('path');
const cleaner = require('./cleaner');
const junk = require('./junk');
const devscan = require('./devscan');
const appsmgr = require('./apps');
const services = require('./services');
const access = require('./access');
const memory = require('./memory');
const settings = require('./settings');

let tray = null;
let win = null;
let trayTimer = null;
// Last sampled stats — the single source of truth shared by the menu bar AND
// the widget window, so the two can never show different numbers.
let lastMem = null;
let lastDisk = null;

// RAM available: base-2 GB (matches Activity Monitor).
const ramGB = (bytes) => (bytes / 1024 ** 3).toFixed(1);
// Disk free: base-10 GB (matches Finder / System Settings).
const diskGB = (bytes) => (bytes / 1e9).toFixed(1);

// Paint the menu-bar title from the last sample, honoring user settings.
// Labeled so each number is unambiguous, e.g. "6.8 RAM | 21.0 Free Storage".
function applyTrayTitle() {
  if (!tray) return;
  const cfg = settings.get();
  const parts = [];
  const tip = [];
  if (cfg.menubarRam && lastMem) {
    parts.push(`${ramGB(lastMem.available)} RAM`);
    tip.push(`RAM available: ${ramGB(lastMem.available)} GB`);
  }
  if (cfg.menubarDisk && lastDisk) {
    parts.push(`${diskGB(lastDisk.avail)} Free Storage`);
    tip.push(`Free storage: ${diskGB(lastDisk.avail)} GB`);
  }
  if (!parts.length) {
    tray.setTitle(TRAY_ICON.isEmpty() ? '🧹' : '');
    tray.setToolTip('Mac Sweeper — free up disk space');
    return;
  }
  tray.setTitle(` ${parts.join(' | ')}`);
  tray.setToolTip(`Mac Sweeper — ${tip.join('  ·  ')}`);
}

// Take one fresh sample, update the menu bar, and push it to the open window so
// both surfaces display identical numbers.
async function sample() {
  try {
    const [mem, disk] = await Promise.all([memory.stats(), cleaner.diskInfo()]);
    lastMem = mem;
    lastDisk = disk;
    applyTrayTitle();
    pushStats();
    maybeAutoFree();
  } catch {
    /* keep previous sample */
  }
}

function pushStats() {
  if (win && !win.isDestroyed()) win.webContents.send('stats-tick', { mem: lastMem, disk: lastDisk });
}

// Auto-free RAM when available drops below the user's threshold. Rate-limited so
// it never thrashes (the reclaim is password-free, so this is safe to automate).
let lastAutoFree = 0;
async function maybeAutoFree() {
  const cfg = settings.get();
  if (!cfg.autoFreeRam || !lastMem) return;
  const thresholdBytes = (cfg.ramThresholdGB || 0) * 1024 ** 3;
  if (thresholdBytes <= 0 || lastMem.available >= thresholdBytes) return;
  const now = Date.now();
  if (now - lastAutoFree < 60000) return; // at most once a minute
  lastAutoFree = now;
  try {
    const r = await memory.free();
    if (r && r.stats) {
      lastMem = r.stats;
      applyTrayTitle();
      pushStats();
    }
    if (Notification.isSupported()) {
      const freedGB = (r.freed / 1024 ** 3).toFixed(1);
      new Notification({
        title: 'Mac Sweeper — low RAM',
        body: r.freed > 0 ? `Freed ${freedGB} GB automatically.` : 'Ran a memory cleanup.',
        silent: true,
      }).show();
    }
  } catch {
    /* ignore */
  }
}

function startTrayUpdater() {
  sample();
  if (trayTimer) clearInterval(trayTimer);
  trayTimer = setInterval(sample, 5000);
}

// Monochrome broom template icon for the menubar. Loaded from file (16px +
// @2x). Template image => macOS auto-tints for light/dark menubar.
const TRAY_ICON = nativeImage.createFromPath(path.join(__dirname, 'build', 'trayTemplate.png'));
TRAY_ICON.setTemplateImage(true);

function createWindow() {
  win = new BrowserWindow({
    width: 440,
    height: 640,
    show: false,
    frame: false,
    resizable: false,
    fullscreenable: false,
    movable: false,
    transparent: true,
    vibrancy: 'sidebar',
    visualEffectState: 'active',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('blur', () => {
    if (win && !win.webContents.isDevToolsOpened()) win.hide();
  });
}

function positionWindow() {
  if (!tray || !win) return;
  const trayBounds = tray.getBounds();
  const winBounds = win.getBounds();
  const display = screen.getDisplayNearestPoint({ x: trayBounds.x, y: trayBounds.y });
  let x = Math.round(trayBounds.x + trayBounds.width / 2 - winBounds.width / 2);
  x = Math.max(display.workArea.x + 8, Math.min(x, display.workArea.x + display.workArea.width - winBounds.width - 8));
  const y = Math.round(trayBounds.y + trayBounds.height + 4);
  win.setPosition(x, y, false);
}

function toggleWindow() {
  if (!win) return;
  if (win.isVisible()) {
    win.hide();
  } else {
    positionWindow();
    win.show();
    win.focus();
    win.webContents.send('window-shown');
    sample(); // refresh + sync the menu bar and the widget to the same numbers
  }
}

app.whenReady().then(() => {
  if (app.dock) app.dock.hide(); // menubar-only widget

  // Start automatically at login (idempotent — safe to set every launch).
  if (!app.getLoginItemSettings().openAtLogin) {
    app.setLoginItemSettings({ openAtLogin: true, openAsHidden: true });
  }

  createWindow();
  tray = new Tray(TRAY_ICON);
  tray.setToolTip('Mac Sweeper — free up disk space');
  tray.on('click', toggleWindow);
  tray.on('right-click', toggleWindow);

  // Live RAM + disk readout in the menu bar (refreshes every 5s).
  startTrayUpdater();

  // Show the widget once on first launch so it's obvious the app opened
  // (it has no Dock icon). After that it lives in the menubar.
  win.webContents.once('did-finish-load', () => {
    setTimeout(toggleWindow, 350);
  });
});

app.on('window-all-closed', (e) => {
  // Keep running in the menubar.
  e.preventDefault?.();
});

// ---- IPC ----
ipcMain.handle('scan', async () => {
  const [cacheTargets, junkTargets, disk] = await Promise.all([
    cleaner.scan(),
    junk.scan(),
    cleaner.diskInfo(),
  ]);
  return { targets: [...cacheTargets, ...junkTargets], disk };
});

ipcMain.handle('clean', async (_e, ids) => {
  const idList = Array.isArray(ids) ? ids : [];
  const cacheIds = idList.filter((id) => !junk.ownsId(id));
  const junkIds = idList.filter((id) => junk.ownsId(id));
  const [a, b] = await Promise.all([cleaner.clean(cacheIds), junk.clean(junkIds)]);
  const disk = await cleaner.diskInfo();
  return { freed: (a.freed || 0) + (b.freed || 0), detail: a.detail, disk };
});

ipcMain.handle('disk', async () => lastDisk || cleaner.diskInfo());

ipcMain.on('hide', () => win && win.hide());
ipcMain.on('quit', () => app.quit());
ipcMain.on('open-external', (_e, url) => shell.openExternal(url));

// ---- Dev (node_modules) ----
ipcMain.handle('dev:scan', () => devscan.scan());
ipcMain.handle('dev:delete', (_e, paths) => devscan.remove(paths));

// ---- Apps ----
ipcMain.handle('apps:list', () => appsmgr.list());
ipcMain.handle('apps:leftovers', (_e, appObj) => appsmgr.leftovers(appObj));
ipcMain.handle('apps:uninstall', (_e, appObj, leftoverPaths) => appsmgr.uninstall(appObj, leftoverPaths));

// ---- Services ----
ipcMain.handle('services:list', () => services.list());
ipcMain.handle('services:stop', (_e, item) => services.stop(item));

// ---- Full Disk Access ----
ipcMain.handle('access:check', () => access.hasFullDiskAccess());
ipcMain.on('access:open', () => access.openSettings());

// ---- Memory (RAM) ----
ipcMain.handle('memory:stats', async () => lastMem || memory.stats());
ipcMain.handle('memory:consumers', () => memory.topConsumers());
ipcMain.handle('memory:free', () => memory.free());
ipcMain.handle('memory:quit', (_e, group) => memory.quit(group));

// ---- Menu-bar display settings ----
ipcMain.handle('settings:get', () => settings.get());
ipcMain.handle('settings:set', (_e, patch) => {
  const next = settings.set(patch);
  applyTrayTitle();
  return next;
});

// ---- Login item ----
ipcMain.handle('login:get', () => app.getLoginItemSettings().openAtLogin);
ipcMain.handle('login:set', (_e, on) => {
  app.setLoginItemSettings({ openAtLogin: !!on, openAsHidden: true });
  return app.getLoginItemSettings().openAtLogin;
});
