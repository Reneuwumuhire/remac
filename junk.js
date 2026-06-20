'use strict';

// System-junk scanner (CleanMyMac-style). Complements cleaner.js (caches) with
// broader junk categories: leftover installers, .DS_Store files, Xcode junk,
// saved window state, crash/diagnostic reports, mail downloads, iOS backups,
// and broken (orphaned) login items.
//
// Two deletion modes per category:
//   'empty'  — delete the *contents* of the listed directories (dir stays).
//   'delete' — delete the listed paths themselves (individual files/dirs).
// Every path passes a per-category validator before removal.

const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');

const HOME = os.homedir();
const LIB = path.join(HOME, 'Library');
const DEV = path.join(LIB, 'Developer');

function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

// Combined size of many paths via a single `du` call.
function duMulti(paths) {
  return new Promise((resolve) => {
    const present = paths.filter(exists);
    if (!present.length) return resolve(0);
    execFile('du', ['-sk', ...present], { timeout: 120000, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
      if (!out) return resolve(0);
      let total = 0;
      for (const line of out.split('\n')) {
        const kb = parseInt(line, 10);
        if (Number.isFinite(kb)) total += kb * 1024;
      }
      resolve(total);
    });
  });
}
const dirSize = (p) => duMulti([p]);

// ---- validators: a path may only be removed if its category's check passes ----
const under = (p, root) => p === root || p.startsWith(root + path.sep);
const VALIDATORS = {
  installers: (p) => under(p, path.join(HOME, 'Downloads')) && /\.(dmg|pkg|iso)$/i.test(p),
  dsstore: (p) => path.basename(p) === '.DS_Store' && under(p, HOME),
  xcode: (p) => under(p, DEV),
  archives: (p) => under(p, path.join(DEV, 'Xcode', 'Archives')),
  savedstate: (p) => under(p, path.join(LIB, 'Saved Application State')),
  crashreports: (p) => under(p, path.join(LIB, 'Logs', 'DiagnosticReports')),
  mail: (p) => p.includes('/Mail Downloads'),
  iosbackups: (p) => under(p, path.join(LIB, 'Application Support', 'MobileSync', 'Backup')),
  loginitems: (p) => under(p, path.join(LIB, 'LaunchAgents')) && p.endsWith('.plist'),
};

function emptyDir(dir, validate) {
  return new Promise((resolve) => {
    const rp = path.resolve(dir);
    if (!validate(rp) || !exists(rp)) return resolve();
    let entries = [];
    try {
      entries = fs.readdirSync(rp);
    } catch {
      return resolve();
    }
    let pending = entries.length;
    if (!pending) return resolve();
    for (const name of entries) {
      const t = path.join(rp, name);
      if (!t.startsWith(rp + path.sep)) {
        if (--pending === 0) resolve();
        continue;
      }
      fs.rm(t, { recursive: true, force: true }, () => {
        if (--pending === 0) resolve();
      });
    }
  });
}

function deletePaths(paths, validate) {
  return new Promise((resolve) => {
    const list = paths.filter((p) => validate(path.resolve(p)) && exists(p));
    let pending = list.length;
    if (!pending) return resolve();
    for (const p of list) {
      fs.rm(p, { recursive: true, force: true }, () => {
        if (--pending === 0) resolve();
      });
    }
  });
}

// ---- discovery helpers ----
function findFiles(roots, args, timeout = 60000) {
  return new Promise((resolve) => {
    const present = roots.filter(exists);
    if (!present.length) return resolve([]);
    execFile('find', [...present, ...args], { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
      resolve(out ? out.split('\n').map((s) => s.trim()).filter(Boolean) : []);
    });
  });
}

// Prune heavy/irrelevant trees (deps, VCS, media + app bundles) so the scan
// stays fast and never walks into a Photos library or node_modules.
const findDSStore = () =>
  findFiles(
    [path.join(HOME, 'Documents'), path.join(HOME, 'Desktop'), path.join(HOME, 'Downloads')],
    [
      '(', '-type', 'd', '(',
      '-name', 'node_modules', '-o', '-name', '.git', '-o',
      '-name', '*.photoslibrary', '-o', '-name', '*.app', '-o',
      '-name', '*.imovielibrary', '-o', '-name', '*.theater', '-o', '-name', '*.fcpbundle',
      ')', '-prune', ')', '-o',
      '-name', '.DS_Store', '-type', 'f', '-print',
    ],
    20000
  );

const findInstallers = () =>
  findFiles([path.join(HOME, 'Downloads')], ['-maxdepth', '2', '(', '-iname', '*.dmg', '-o', '-iname', '*.pkg', '-o', '-iname', '*.iso', ')', '-type', 'f']);

// Orphaned login items: LaunchAgents whose target program no longer exists.
function findBrokenLoginItems() {
  const dir = path.join(LIB, 'LaunchAgents');
  const out = [];
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.plist'));
  } catch {
    return out;
  }
  for (const f of files) {
    const p = path.join(dir, f);
    const readKey = (key) => {
      try {
        return require('child_process')
          .execFileSync('defaults', ['read', p, key], { timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] })
          .toString();
      } catch {
        return '';
      }
    };
    let prog = readKey('Program').trim();
    if (!prog) {
      const m = readKey('ProgramArguments').match(/"?([^"\n]+\/[^"\n]+)"?/);
      prog = m ? m[1].trim() : '';
    }
    if (prog && !prog.startsWith('/usr/') && !prog.startsWith('/bin/') && !exists(prog)) out.push(p);
  }
  return out;
}

const TARGETS = [
  {
    id: 'installers',
    label: 'Installer leftovers (Downloads)',
    desc: 'Old .dmg / .pkg / .iso files in ~/Downloads — safe to delete after installing.',
    safe: false,
    mode: 'delete',
    paths: findInstallers,
    validate: VALIDATORS.installers,
  },
  {
    id: 'dsstore',
    label: '.DS_Store files',
    desc: 'Finder folder-metadata files scattered across your folders.',
    safe: true,
    mode: 'delete',
    paths: findDSStore,
    validate: VALIDATORS.dsstore,
  },
  {
    id: 'savedstate',
    label: 'Saved application state',
    desc: 'Saved window/state snapshots — apps reopen fresh.',
    safe: true,
    mode: 'empty',
    paths: () => [path.join(LIB, 'Saved Application State')],
    validate: VALIDATORS.savedstate,
  },
  {
    id: 'crashreports',
    label: 'Crash & diagnostic reports',
    desc: 'Crash logs and spin/diagnostic reports in ~/Library/Logs.',
    safe: true,
    mode: 'empty',
    paths: () => [path.join(LIB, 'Logs', 'DiagnosticReports')],
    validate: VALIDATORS.crashreports,
  },
  {
    id: 'xcode',
    label: 'Xcode junk',
    desc: 'iOS/watchOS device-support files and Simulator caches.',
    safe: true,
    mode: 'empty',
    paths: () => [
      path.join(DEV, 'Xcode', 'iOS DeviceSupport'),
      path.join(DEV, 'Xcode', 'watchOS DeviceSupport'),
      path.join(DEV, 'Xcode', 'tvOS DeviceSupport'),
      path.join(DEV, 'CoreSimulator', 'Caches'),
    ],
    validate: VALIDATORS.xcode,
  },
  {
    id: 'archives',
    label: 'Xcode archives',
    desc: 'Built .xcarchive bundles — keep if you still ship/notarize them.',
    safe: false,
    mode: 'empty',
    paths: () => [path.join(DEV, 'Xcode', 'Archives')],
    validate: VALIDATORS.archives,
  },
  {
    id: 'mail',
    label: 'Mail downloads',
    desc: 'Attachments saved by Mail.app.',
    safe: true,
    mode: 'empty',
    paths: () => [
      path.join(LIB, 'Containers', 'com.apple.mail', 'Data', 'Library', 'Mail Downloads'),
      path.join(LIB, 'Mail Downloads'),
    ],
    validate: VALIDATORS.mail,
  },
  {
    id: 'iosbackups',
    label: 'iOS device backups',
    desc: 'Local iPhone/iPad backups — DATA. Only clear if backed up elsewhere.',
    safe: false,
    mode: 'empty',
    paths: () => [path.join(LIB, 'Application Support', 'MobileSync', 'Backup')],
    validate: VALIDATORS.iosbackups,
  },
  {
    id: 'loginitems',
    label: 'Broken login items',
    desc: 'Launch agents pointing to apps that are no longer installed.',
    safe: true,
    mode: 'delete',
    paths: findBrokenLoginItems,
    validate: VALIDATORS.loginitems,
  },
];

function byId(id) {
  return TARGETS.find((t) => t.id === id);
}

async function scan() {
  return Promise.all(
    TARGETS.map(async (t) => {
      const paths = (await t.paths()).filter(exists);
      const bytes = await duMulti(paths);
      return { id: t.id, label: t.label, desc: t.desc, safe: t.safe, bytes, count: paths.length, junk: true };
    })
  );
}

async function clean(ids) {
  const wanted = new Set(ids);
  let freed = 0;
  for (const t of TARGETS) {
    if (!wanted.has(t.id)) continue;
    const paths = (await t.paths()).filter(exists);
    const before = await duMulti(paths);
    if (t.mode === 'delete') await deletePaths(paths, t.validate);
    else await Promise.all(paths.map((p) => emptyDir(p, t.validate)));
    const after = await duMulti(paths.filter(exists));
    freed += Math.max(0, before - after);
  }
  return { freed };
}

function ownsId(id) {
  return !!byId(id);
}

module.exports = { scan, clean, ownsId, TARGETS };
