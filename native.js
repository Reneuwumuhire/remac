'use strict';

// Shared accessor for the compiled native helper (macmem). Resolves the binary
// for both packaged (Resources/) and dev (build/) layouts and runs a subcommand,
// returning its parsed JSON output.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const HELPER = (() => {
  const packaged = process.resourcesPath ? path.join(process.resourcesPath, 'macmem') : null;
  if (packaged && fs.existsSync(packaged)) return packaged;
  return path.join(__dirname, 'build', 'macmem');
})();

function run(arg) {
  return new Promise((resolve, reject) => {
    execFile(HELPER, [arg], { timeout: 30000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err && !stdout) return reject(err);
      try {
        resolve(JSON.parse(String(stdout)));
      } catch (e) {
        reject(e);
      }
    });
  });
}

module.exports = { HELPER, run };
