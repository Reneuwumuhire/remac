'use strict';

// node_modules scanner — find dependency folders under the user's project
// areas so they can be bulk-deleted and reinstalled later.

const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');

const HOME = os.homedir();

// Where we look for projects. All must live under HOME.
const SCAN_ROOTS = [
  path.join(HOME, 'Documents'),
  path.join(HOME, 'Developer'),
  path.join(HOME, 'Desktop'),
  path.join(HOME, 'Projects'),
];

function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

// Only ever operate on a real node_modules dir inside HOME.
function isNodeModules(p) {
  const rp = path.resolve(p);
  return (
    rp.startsWith(HOME + path.sep) &&
    path.basename(rp) === 'node_modules' &&
    rp.length > HOME.length + 12
  );
}

function dirSizeBytes(p) {
  return new Promise((resolve) => {
    if (!exists(p)) return resolve(0);
    execFile('du', ['-sk', p], { timeout: 120000, maxBuffer: 1024 * 1024 }, (err, out) => {
      if (err || !out) return resolve(0);
      const kb = parseInt(out.trim().split('\t')[0], 10);
      resolve(Number.isFinite(kb) ? kb * 1024 : 0);
    });
  });
}

// Find node_modules dirs (pruned — we don't descend into nested ones).
function findNodeModules(root) {
  return new Promise((resolve) => {
    if (!exists(root)) return resolve([]);
    execFile(
      'find',
      [root, '-name', 'node_modules', '-type', 'd', '-prune'],
      { timeout: 120000, maxBuffer: 16 * 1024 * 1024 },
      (err, out) => {
        if (!out) return resolve([]);
        resolve(out.split('\n').map((s) => s.trim()).filter(Boolean));
      }
    );
  });
}

async function scan() {
  const seen = new Set();
  const dirs = [];
  for (const root of SCAN_ROOTS) {
    for (const d of await findNodeModules(root)) {
      if (!seen.has(d)) {
        seen.add(d);
        dirs.push(d);
      }
    }
  }
  const items = [];
  for (const d of dirs) {
    if (!isNodeModules(d)) continue;
    const project = path.basename(path.dirname(d));
    let mtime = 0;
    try {
      mtime = fs.statSync(d).mtimeMs;
    } catch {
      /* ignore */
    }
    const bytes = await dirSizeBytes(d);
    items.push({ path: d, project, projectPath: path.dirname(d), bytes, mtime });
  }
  items.sort((a, b) => b.bytes - a.bytes);
  const total = items.reduce((s, i) => s + i.bytes, 0);
  return { items, total };
}

async function remove(paths) {
  let freed = 0;
  let count = 0;
  for (const p of Array.isArray(paths) ? paths : []) {
    if (!isNodeModules(p) || !exists(p)) continue;
    const before = await dirSizeBytes(p);
    await fs.promises.rm(p, { recursive: true, force: true }).catch(() => {});
    if (!exists(p)) {
      freed += before;
      count += 1;
    }
  }
  return { freed, count };
}

module.exports = { scan, remove, isNodeModules };
