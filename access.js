'use strict';

// Full Disk Access detection + helper to open the right System Settings pane.
// macOS won't let an app grant itself FDA; the user must add it manually. We
// detect whether we currently have it by trying to read a TCC-protected path.

const os = require('os');
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');

const HOME = os.homedir();
// These directories are readable ONLY with Full Disk Access.
const PROTECTED = [
  path.join(HOME, 'Library', 'Application Support', 'com.apple.TCC'),
  path.join(HOME, 'Library', 'Safari'),
];

function hasFullDiskAccess() {
  for (const p of PROTECTED) {
    try {
      fs.readdirSync(p);
      return true; // managed to read a protected dir => FDA granted
    } catch (e) {
      if (e.code === 'ENOENT') continue; // path absent, inconclusive — try next
      if (e.code === 'EPERM' || e.code === 'EACCES') return false; // blocked => no FDA
    }
  }
  return true; // nothing conclusively blocked
}

function openSettings() {
  execFile('open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles']);
}

module.exports = { hasFullDiskAccess, openSettings };
