'use strict';

// Mac Sweeper — cleanup engine.
//
// SAFETY MODEL
// ------------
// Every path this module ever touches must pass isSafePath(). We only ever
// delete the *contents* of known cache/temp directories — never apps,
// documents, project source, databases, or node_modules of active projects.
// Deletions are funneled through one guarded function (emptyDir).

const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const native = require('./native');

const HOME = os.homedir();
const APP_SUPPORT = path.join(HOME, 'Library', 'Application Support');
const USER_CACHES = path.join(HOME, 'Library', 'Caches');
const SEP = path.sep;

// Roots under which deletion is permitted (whole-tree). Anything outside must
// instead qualify via isAppCachePath()/isTrashPath().
const ALLOWED_ROOTS = [
  USER_CACHES,
  path.join(HOME, '.npm'),
  path.join(HOME, '.yarn'),
  path.join(HOME, '.cache'),
  path.join(HOME, '.bun'),
  path.join(HOME, 'Library', 'Developer', 'Xcode', 'DerivedData'),
  path.join(HOME, 'Library', 'Developer', 'CoreSimulator', 'Caches'),
  path.join(HOME, 'Library', 'Logs'),
  path.join(HOME, '.Trash'),
  '/private/var/folders', // user temp (TMPDIR)
];

// Paths we must never delete even if they fall under an allowed root.
const FORBIDDEN = new Set([HOME, '/', path.join(HOME, 'Library'), USER_CACHES, APP_SUPPORT]);

// Recognized cache *leaf* directory names inside an app's Application Support
// folder. These are Chromium/Electron/editor cache dirs — always regenerable.
// We match by the final path segment, so app data (settings, DBs, the Postgres
// data dir, Service Worker/Database, etc.) is never eligible.
const CACHE_LEAF = new Set([
  'Cache',
  'Code Cache',
  'GPUCache',
  'CachedData',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'CacheStorage',
  'GrShaderCache',
  'ShaderCache',
  'logs',
]);

// Library/Caches children handled by their own dedicated targets — excluded
// from the catch-all "other app caches" target to avoid double counting.
const EXPLICIT_CACHE_DIRS = new Set([
  'Homebrew', 'Yarn', 'pnpm', 'pip', 'typescript', 'node-gyp',
  'electron', 'electron-builder', 'ms-playwright', 'ms-playwright-go',
  'next-swc', 'Google', 'Arc', 'com.apple.Safari',
]);

function resolveSafe(p) {
  return path.resolve(p);
}

function isAppCachePath(rp) {
  // A cache dir living inside ~/Library/Application Support/<App>/.../<leaf>.
  if (rp === APP_SUPPORT || !rp.startsWith(APP_SUPPORT + SEP)) return false;
  const rel = rp.slice(APP_SUPPORT.length + 1).split(SEP);
  if (rel.length < 2) return false; // must be inside an app folder, not AS root
  return CACHE_LEAF.has(rel[rel.length - 1]);
}

function isTrashPath(rp) {
  // External-volume trash: /Volumes/<vol>/.Trashes/...
  return rp.startsWith('/Volumes/') && rp.split(SEP).includes('.Trashes');
}

function isSafePath(p) {
  const rp = resolveSafe(p);
  if (FORBIDDEN.has(rp)) return false;
  if (rp.length < 8) return false; // paranoia: never operate near root
  if (ALLOWED_ROOTS.some((root) => rp === root || rp.startsWith(root + SEP))) return true;
  if (isAppCachePath(rp)) return true;
  if (isTrashPath(rp)) return true;
  return false;
}

function pathExists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

// Combined size of many paths in bytes via a single `du` call (one process for
// the whole list, summing per-path subtotals). Much faster than one du/path.
function duMulti(paths) {
  return new Promise((resolve) => {
    const present = paths.filter(pathExists);
    if (!present.length) return resolve(0);
    execFile('du', ['-sk', ...present], { timeout: 120000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (!stdout) return resolve(0);
      let total = 0;
      for (const line of stdout.split('\n')) {
        const kb = parseInt(line, 10);
        if (Number.isFinite(kb)) total += kb * 1024;
      }
      resolve(total);
    });
  });
}
const dirSize = (p) => duMulti([p]);

// Delete the *contents* of a designated cache/temp directory (the directory
// itself stays). Only runs if the dir passes isSafePath(); child names come
// from readdir so they cannot traverse outside the dir.
function emptyDir(dir) {
  return new Promise((resolve) => {
    const rp = resolveSafe(dir);
    if (!isSafePath(rp) || !pathExists(rp)) return resolve(0);
    let entries;
    try {
      entries = fs.readdirSync(rp);
    } catch {
      return resolve(0);
    }
    let removed = 0;
    let pending = entries.length;
    if (pending === 0) return resolve(0);
    for (const name of entries) {
      if (name === '.' || name === '..') {
        if (--pending === 0) resolve(removed);
        continue;
      }
      const target = path.join(rp, name);
      // Defensive: target must remain strictly inside the approved dir.
      if (!target.startsWith(rp + SEP)) {
        if (--pending === 0) resolve(removed);
        continue;
      }
      fs.rm(target, { recursive: true, force: true }, (err) => {
        if (!err) removed += 1;
        if (--pending === 0) resolve(removed);
      });
    }
  });
}

// Discover Chromium/Electron/editor cache dirs across all apps in
// Application Support (VS Code, Slack, Chrome, Arc, Edge, Claude, Codex…).
function discoverAppCaches() {
  const rels = [
    'Cache', 'Code Cache', 'GPUCache', 'CachedData', 'DawnGraphiteCache',
    'DawnWebGPUCache', 'logs', 'Service Worker/CacheStorage',
    'Default/Cache', 'Default/Code Cache', 'Default/GPUCache',
    'Default/Service Worker/CacheStorage', 'Default/DawnGraphiteCache',
    'Default/DawnWebGPUCache',
  ];
  const out = [];
  let apps;
  try {
    apps = fs.readdirSync(APP_SUPPORT);
  } catch {
    return out;
  }
  for (const app of apps) {
    if (app.startsWith('.')) continue;
    for (const rel of rels) {
      const p = path.join(APP_SUPPORT, app, ...rel.split('/'));
      if (pathExists(p) && isAppCachePath(resolveSafe(p))) out.push(p);
    }
  }
  return out;
}

// Every other cache dir in ~/Library/Caches not already covered by a dedicated
// target (Zoom, GeoServices, app-specific caches, etc.).
function discoverOtherUserCaches() {
  let kids;
  try {
    kids = fs.readdirSync(USER_CACHES);
  } catch {
    return [];
  }
  return kids
    .filter((k) => !k.startsWith('.') && !EXPLICIT_CACHE_DIRS.has(k))
    .map((k) => path.join(USER_CACHES, k));
}

// Empty the Trash the way Finder does. Finder handles locked items and items
// that need administrator access (e.g. root-owned files inside deleted apps) —
// it prompts for auth only when actually required — which plain fs.rm as the
// user cannot, so those would otherwise be left behind. We suppress only the
// "are you sure" warning, not the security auth prompt. A fs.rm pass afterwards
// mops up anything user-owned that Finder left (e.g. on external volumes).
function emptyTrashViaFinder() {
  return new Promise((resolve) => {
    const script = [
      'tell application "Finder"',
      '  set warnsBefore to warns before emptying of trash',
      '  set warns before emptying of trash to false',
      '  try',
      '    empty the trash',
      '  end try',
      '  set warns before emptying of trash to warnsBefore',
      'end tell',
    ].join('\n');
    execFile('osascript', ['-e', script], { timeout: 180000 }, () => {
      // Fallback sweep of any user-owned leftovers in known trash dirs.
      const paths = trashPaths().filter(pathExists);
      Promise.all(paths.map((p) => emptyDir(p))).then(() => resolve());
    });
  });
}

function trashPaths() {
  const list = [path.join(HOME, '.Trash')];
  const uid = String(typeof process.getuid === 'function' ? process.getuid() : '');
  let vols = [];
  try {
    vols = fs.readdirSync('/Volumes');
  } catch {
    /* ignore */
  }
  for (const vol of vols) {
    const perUser = `/Volumes/${vol}/.Trashes/${uid}`;
    const whole = `/Volumes/${vol}/.Trashes`;
    if (uid && pathExists(perUser)) list.push(perUser);
    else if (pathExists(whole)) list.push(whole);
  }
  return list;
}

// Each target describes a category of junk. `paths` are resolved at runtime so
// we always reflect the live filesystem.
const TARGETS = [
  {
    id: 'appcache',
    label: 'App caches (Slack, Chrome, VS Code, Claude…)',
    desc: 'Cache folders inside Electron/Chromium apps — rebuilt automatically.',
    safe: true,
    paths: discoverAppCaches,
  },
  {
    id: 'npm',
    label: 'npm cache',
    desc: 'Downloaded package tarballs — re-downloaded on demand.',
    safe: true,
    paths: () => [path.join(HOME, '.npm', '_cacache'), path.join(HOME, '.npm', '_logs')],
  },
  {
    id: 'yarn',
    label: 'Yarn cache',
    desc: 'Yarn package cache.',
    safe: true,
    paths: () => [path.join(USER_CACHES, 'Yarn'), path.join(HOME, '.yarn', 'berry', 'cache')],
  },
  {
    id: 'pnpm',
    label: 'pnpm store',
    desc: 'pnpm content-addressed store — re-fetched when needed.',
    safe: true,
    paths: () => [path.join(USER_CACHES, 'pnpm')],
  },
  {
    id: 'bun',
    label: 'Bun cache',
    desc: 'Bun install cache.',
    safe: true,
    paths: () => [path.join(HOME, '.bun', 'install', 'cache')],
  },
  {
    id: 'homebrew',
    label: 'Homebrew cache',
    desc: 'Downloaded bottles and formula caches.',
    safe: true,
    paths: () => [path.join(USER_CACHES, 'Homebrew')],
  },
  {
    id: 'pip',
    label: 'pip cache',
    desc: 'Python wheel/download cache.',
    safe: true,
    paths: () => [path.join(USER_CACHES, 'pip')],
  },
  {
    id: 'typescript',
    label: 'TypeScript cache',
    desc: 'tsc incremental build cache.',
    safe: true,
    paths: () => [path.join(USER_CACHES, 'typescript')],
  },
  {
    id: 'node-gyp',
    label: 'node-gyp headers',
    desc: 'Cached Node headers for native builds.',
    safe: true,
    paths: () => [path.join(USER_CACHES, 'node-gyp')],
  },
  {
    id: 'electron',
    label: 'Electron / electron-builder cache',
    desc: 'Downloaded Electron binaries — re-fetched on build.',
    safe: true,
    paths: () => [path.join(USER_CACHES, 'electron'), path.join(USER_CACHES, 'electron-builder')],
  },
  {
    id: 'playwright',
    label: 'Playwright browsers',
    desc: 'Downloaded test browsers — reinstalled via `playwright install`.',
    safe: true,
    paths: () => [path.join(USER_CACHES, 'ms-playwright'), path.join(USER_CACHES, 'ms-playwright-go')],
  },
  {
    id: 'next-swc',
    label: 'Next.js SWC cache',
    desc: 'Next.js compiler cache.',
    safe: true,
    paths: () => [path.join(USER_CACHES, 'next-swc')],
  },
  {
    id: 'xcode',
    label: 'Xcode DerivedData',
    desc: 'Build intermediates — regenerated on next build.',
    safe: true,
    paths: () => [path.join(HOME, 'Library', 'Developer', 'Xcode', 'DerivedData')],
  },
  {
    id: 'logs',
    label: 'User logs',
    desc: 'Old application log files in ~/Library/Logs.',
    safe: true,
    paths: () => [path.join(HOME, 'Library', 'Logs')],
  },
  {
    id: 'othercaches',
    label: 'Other app caches (~/Library/Caches)',
    desc: 'All remaining caches (Zoom, system services, misc apps). Review before clearing.',
    safe: false,
    paths: discoverOtherUserCaches,
  },
  {
    id: 'browser',
    label: 'Browser caches',
    desc: 'Chrome/Arc/Safari web caches in ~/Library/Caches — pages re-cache as you browse.',
    safe: false,
    paths: () => [
      path.join(USER_CACHES, 'Google'),
      path.join(USER_CACHES, 'Arc'),
      path.join(USER_CACHES, 'com.apple.Safari'),
    ],
  },
  {
    id: 'trash',
    label: 'Empty Trash',
    desc: 'Permanently remove items in the Trash (incl. external drives).',
    safe: true,
    action: true, // always selectable, even when it reports 0 B
    emptyTrash: true, // use Finder (handles locked / admin-owned items)
    paths: trashPaths,
  },
];

async function scan() {
  // One du call per target, all targets concurrently.
  return Promise.all(
    TARGETS.map(async (t) => {
      const paths = t.paths().filter(pathExists);
      const bytes = await duMulti(paths);
      return { id: t.id, label: t.label, desc: t.desc, safe: t.safe, action: !!t.action, bytes, count: paths.length };
    })
  );
}

async function clean(ids) {
  const wanted = new Set(ids);
  let freed = 0;
  const detail = [];
  for (const t of TARGETS) {
    if (!wanted.has(t.id)) continue;
    const paths = t.paths().filter(pathExists);
    const before = await duMulti(paths);
    if (t.emptyTrash) await emptyTrashViaFinder();
    else await Promise.all(paths.map((p) => emptyDir(p)));
    const after = await duMulti(paths.filter(pathExists));
    const f = Math.max(0, before - after);
    freed += f;
    detail.push({ id: t.id, label: t.label, freed: f });
  }
  return { freed, detail };
}

function dfDiskInfo() {
  return new Promise((resolve) => {
    execFile('df', ['-k', '/'], { timeout: 10000 }, (err, stdout) => {
      if (err || !stdout) return resolve(null);
      const line = stdout.trim().split('\n').pop().split(/\s+/);
      const totalKb = parseInt(line[1], 10);
      const usedKb = parseInt(line[2], 10);
      const availKb = parseInt(line[3], 10);
      resolve({ total: totalKb * 1024, used: usedKb * 1024, avail: availKb * 1024 });
    });
  });
}

// Free/total that matches Finder & System Settings (counts purgeable space) via
// the native helper. Falls back to df if the helper is unavailable.
async function diskInfo() {
  try {
    const d = await native.run('disk');
    if (d && d.total > 0) return { total: d.total, used: d.used, avail: d.avail };
  } catch {
    /* fall through */
  }
  return dfDiskInfo();
}

module.exports = { scan, clean, diskInfo, TARGETS, isSafePath, isAppCachePath, isTrashPath };
