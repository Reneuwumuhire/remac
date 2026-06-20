'use strict';

// Application manager — list installed apps, detect duplicates, find each app's
// leftover files (CleanMyMac-style), and uninstall by moving the app + its
// leftovers to the Trash (via Finder, which prompts for auth when needed).

const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');

const HOME = os.homedir();
const APP_DIRS = ['/Applications', path.join(HOME, 'Applications')];

function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

function plistValue(appPath, key) {
  const plist = path.join(appPath, 'Contents', 'Info.plist');
  if (!exists(plist)) return '';
  try {
    return require('child_process')
      .execFileSync('defaults', ['read', plist, key], { timeout: 5000 })
      .toString()
      .trim();
  } catch {
    return '';
  }
}

function dirSizeBytes(p) {
  return new Promise((resolve) => {
    if (!exists(p)) return resolve(0);
    execFile('du', ['-sk', p], { timeout: 60000, maxBuffer: 1024 * 1024 }, (err, out) => {
      if (err || !out) return resolve(0);
      const kb = parseInt(out.trim().split('\t')[0], 10);
      resolve(Number.isFinite(kb) ? kb * 1024 : 0);
    });
  });
}

async function list() {
  const apps = [];
  for (const dir of APP_DIRS) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.endsWith('.app')) continue;
      const appPath = path.join(dir, name);
      const bundleId = plistValue(appPath, 'CFBundleIdentifier');
      const version = plistValue(appPath, 'CFBundleShortVersionString');
      const isApple = bundleId.startsWith('com.apple.');
      let lastUsed = 0;
      try {
        lastUsed = fs.statSync(appPath).atimeMs;
      } catch {
        /* ignore */
      }
      const bytes = await dirSizeBytes(appPath);
      apps.push({
        name: name.replace(/\.app$/, ''),
        path: appPath,
        bundleId,
        version,
        bytes,
        lastUsed,
        protected: isApple, // Apple apps can't be uninstalled here
      });
    }
  }
  apps.sort((a, b) => b.bytes - a.bytes);
  return { apps, duplicates: findDuplicates(apps) };
}

// Group apps that look like duplicates: same bundle id in >1 place, or same
// normalized display name (handling "App 2", "App copy", versioned names).
function findDuplicates(apps) {
  const norm = (n) =>
    n
      .toLowerCase()
      .replace(/\s*\d+(\.\d+)*$/, '')
      .replace(/\s*copy$/i, '')
      .trim();
  const byKey = new Map();
  for (const a of apps) {
    const keys = new Set();
    if (a.bundleId) keys.add('id:' + a.bundleId);
    keys.add('name:' + norm(a.name));
    for (const k of keys) {
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(a);
    }
  }
  const groups = [];
  const seen = new Set();
  for (const [key, arr] of byKey) {
    if (arr.length < 2) continue;
    const sig = arr.map((a) => a.path).sort().join('|');
    if (seen.has(sig)) continue;
    seen.add(sig);
    groups.push({ key, apps: arr });
  }
  return groups;
}

// Candidate leftover locations for an app (bundle id + sanitized name).
function leftoverCandidates(app) {
  const id = app.bundleId;
  const name = app.name;
  const L = path.join(HOME, 'Library');
  const c = [];
  const push = (p) => p && c.push(p);

  if (id) {
    push(path.join(L, 'Application Support', id));
    push(path.join(L, 'Caches', id));
    push(path.join(L, 'Caches', id + '.ShipIt'));
    push(path.join(L, 'Preferences', id + '.plist'));
    push(path.join(L, 'Preferences', 'ByHost', id + '.plist'));
    push(path.join(L, 'Saved Application State', id + '.savedState'));
    push(path.join(L, 'Containers', id));
    push(path.join(L, 'HTTPStorages', id));
    push(path.join(L, 'HTTPStorages', id + '.binarycookies'));
    push(path.join(L, 'WebKit', id));
    push(path.join(L, 'Cookies', id + '.binarycookies'));
    push(path.join(L, 'LaunchAgents', id + '.plist'));
    push(path.join(L, 'Logs', id));
  }
  if (name) {
    push(path.join(L, 'Application Support', name));
    push(path.join(L, 'Caches', name));
    push(path.join(L, 'Logs', name));
    push(path.join(L, 'Preferences', name + '.plist'));
  }
  return [...new Set(c)].filter(exists);
}

async function leftovers(app) {
  const paths = leftoverCandidates(app);
  const out = [];
  for (const p of paths) {
    const bytes = await dirSizeBytes(p);
    out.push({ path: p, bytes });
  }
  const total = out.reduce((s, i) => s + i.bytes, 0);
  return { items: out, total };
}

// Escape a POSIX path for embedding in an AppleScript string literal.
function osaPath(p) {
  return '"' + p.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

// Move a set of paths to the Trash via Finder. Finder triggers the macOS auth
// prompt automatically when an item needs elevated permission.
function moveToTrash(paths) {
  const valid = paths.filter((p) => exists(p) && p.length > 1 && p !== HOME && p !== '/');
  if (valid.length === 0) return Promise.resolve({ trashed: 0, error: null });
  const list = valid.map((p) => 'POSIX file ' + osaPath(p)).join(', ');
  const script = `tell application "Finder" to delete { ${list} }`;
  return new Promise((resolve) => {
    execFile('osascript', ['-e', script], { timeout: 120000 }, (err, _out, stderr) => {
      if (err) return resolve({ trashed: 0, error: (stderr || err.message || '').trim() });
      resolve({ trashed: valid.length, error: null });
    });
  });
}

async function uninstall(app, leftoverPaths) {
  if (!app || !app.path) return { ok: false, error: 'No app specified' };
  if (app.protected) return { ok: false, error: 'System apps cannot be removed.' };
  if (!app.path.endsWith('.app')) return { ok: false, error: 'Invalid app path.' };
  const targets = [app.path, ...(Array.isArray(leftoverPaths) ? leftoverPaths : [])];
  const res = await moveToTrash(targets);
  return { ok: res.trashed > 0, trashed: res.trashed, error: res.error };
}

module.exports = { list, leftovers, uninstall, moveToTrash };
