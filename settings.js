'use strict';

// Tiny JSON-backed settings store (menu-bar display prefs). Lives in the app's
// userData dir so it persists across launches.

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const FILE = path.join(app.getPath('userData'), 'settings.json');

const DEFAULTS = {
  menubarRam: true, // show available RAM in the menu bar
  menubarDisk: true, // show free disk space in the menu bar
  autoFreeRam: false, // auto-run RAM cleaning when available RAM is low
  ramThresholdGB: 2, // free RAM when available drops below this (base-2 GB)
};

let cache = null;

function load() {
  if (cache) return cache;
  try {
    cache = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) };
  } catch {
    cache = { ...DEFAULTS };
  }
  return cache;
}

function get() {
  return { ...load() };
}

function set(patch) {
  cache = { ...load(), ...(patch || {}) };
  try {
    fs.writeFileSync(FILE, JSON.stringify(cache));
  } catch {
    /* best effort */
  }
  return get();
}

module.exports = { get, set };
