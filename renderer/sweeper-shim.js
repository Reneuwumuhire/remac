'use strict';

// Tauri adapter — recreates the Electron preload's `window.sweeper` API on top
// of Tauri's invoke/event bridge, so renderer.js runs unchanged. Loaded before
// renderer.js. Requires `withGlobalTauri: true` in tauri.conf.json.

(function () {
  const T = window.__TAURI__;
  if (!T) {
    console.error('Tauri global API not found.');
    return;
  }
  const invoke = T.core.invoke;
  const listen = T.event.listen;

  window.sweeper = {
    // Caches / disk
    scan: () => invoke('scan'),
    clean: (ids) => invoke('clean', { ids }),
    disk: () => invoke('disk'),
    // node_modules
    dev: {
      scan: () => invoke('dev_scan'),
      delete: (paths) => invoke('dev_delete', { paths }),
    },
    // Apps
    apps: {
      list: () => invoke('apps_list'),
      leftovers: (app) => invoke('apps_leftovers', { app }),
      uninstall: (app, leftoverPaths) => invoke('apps_uninstall', { app, leftoverPaths }),
    },
    // Disk map (Space Lens) + app icons
    files: {
      list: (path) => invoke('disk_list', { path: path || 'ROOT' }),
      trash: (paths) => invoke('trash_items', { paths }),
      onDirSize: (cb) => listen('dir-size', (e) => cb(e.payload)),
    },
    icon: (path) => invoke('app_icon', { path }),
    // Network usage + speed test
    net: {
      usage: () => invoke('net_usage'),
      speedtest: (phase) => invoke('net_speedtest', { phase }),
    },
    // Background services
    services: {
      list: () => invoke('services_list'),
      stop: (item) => invoke('services_stop', { item }),
    },
    // Full Disk Access
    access: {
      check: () => invoke('access_check'),
      open: () => invoke('access_open'),
      relaunch: () => invoke('relaunch_app'),
    },
    // Memory (RAM)
    memory: {
      stats: () => invoke('memory_stats'),
      consumers: () => invoke('memory_consumers'),
      free: () => invoke('memory_free'),
      quit: (group) => invoke('memory_quit', { group }),
    },
    // Launch at login
    login: {
      get: () => invoke('login_get'),
      set: (on) => invoke('login_set', { on }),
    },
    // Menu-bar display settings
    settings: {
      get: () => invoke('settings_get'),
      set: (patch) => invoke('settings_set', { patch }),
    },
    // Window
    hide: () => invoke('hide_window'),
    quit: () => invoke('quit_app'),
    onShown: (cb) => listen('window-shown', () => cb()),
    onStatsTick: (cb) => listen('stats-tick', (e) => cb(e.payload)),
  };
})();
