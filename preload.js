'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sweeper', {
  // Caches / disk
  scan: () => ipcRenderer.invoke('scan'),
  clean: (ids) => ipcRenderer.invoke('clean', ids),
  disk: () => ipcRenderer.invoke('disk'),
  // node_modules
  dev: {
    scan: () => ipcRenderer.invoke('dev:scan'),
    delete: (paths) => ipcRenderer.invoke('dev:delete', paths),
  },
  // Apps
  apps: {
    list: () => ipcRenderer.invoke('apps:list'),
    leftovers: (app) => ipcRenderer.invoke('apps:leftovers', app),
    uninstall: (app, leftoverPaths) => ipcRenderer.invoke('apps:uninstall', app, leftoverPaths),
  },
  // Background services
  services: {
    list: () => ipcRenderer.invoke('services:list'),
    stop: (item) => ipcRenderer.invoke('services:stop', item),
  },
  // Full Disk Access
  access: {
    check: () => ipcRenderer.invoke('access:check'),
    open: () => ipcRenderer.send('access:open'),
  },
  // Memory (RAM)
  memory: {
    stats: () => ipcRenderer.invoke('memory:stats'),
    consumers: () => ipcRenderer.invoke('memory:consumers'),
    free: () => ipcRenderer.invoke('memory:free'),
    quit: (group) => ipcRenderer.invoke('memory:quit', group),
  },
  // Launch at login
  login: {
    get: () => ipcRenderer.invoke('login:get'),
    set: (on) => ipcRenderer.invoke('login:set', on),
  },
  // Menu-bar display settings
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    set: (patch) => ipcRenderer.invoke('settings:set', patch),
  },
  // Window
  hide: () => ipcRenderer.send('hide'),
  quit: () => ipcRenderer.send('quit'),
  onShown: (cb) => ipcRenderer.on('window-shown', cb),
  onStatsTick: (cb) => ipcRenderer.on('stats-tick', (_e, data) => cb(data)),
});
