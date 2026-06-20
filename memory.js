'use strict';

// RAM monitor + freeing (CleanMyMac "Memory" style). Reads live memory stats
// from vm_stat / sysctl, lists the apps eating the most RAM (aggregated across
// their helper processes), can quit them, and can free inactive/cached memory
// via the system `purge` tool (run with a GUI admin prompt since it needs root).

const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { run: runHelper } = require('./native');

const SELF_PID = process.pid;

function sh(cmd, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      resolve(stdout ? String(stdout) : '');
    });
  });
}

function num(s) {
  const n = parseInt(String(s).replace(/[^0-9]/g, ''), 10);
  return Number.isFinite(n) ? n : 0;
}

// Parse `vm_stat` into a { pageSize, ...counts } object.
function parseVmStat(out) {
  const lines = out.split('\n');
  const pageMatch = lines[0] && lines[0].match(/page size of (\d+) bytes/);
  const pageSize = pageMatch ? parseInt(pageMatch[1], 10) : 16384;
  const get = (label) => {
    const line = lines.find((l) => l.startsWith(label));
    return line ? num(line.split(':')[1]) : 0;
  };
  return {
    pageSize,
    free: get('Pages free'),
    active: get('Pages active'),
    inactive: get('Pages inactive'),
    speculative: get('Pages speculative'),
    wired: get('Pages wired down'),
    purgeable: get('Pages purgeable'),
    fileBacked: get('File-backed pages'),
    anonymous: get('Anonymous pages'),
    compressed: get('Pages occupied by compressor'),
  };
}

// Activity-Monitor-style breakdown straight from the kernel (native helper).
// Falls back to parsing vm_stat if the helper is unavailable.
async function stats() {
  try {
    const s = await runHelper('stats');
    return {
      total: s.total,
      used: s.used,
      available: s.available,
      wired: s.wired,
      compressed: s.compressed,
      appMemory: s.app,
      cached: s.cached,
      free: s.free,
      pressure: s.pressure,
      level: s.level,
      swapUsed: s.swapUsed,
    };
  } catch {
    return statsFallback();
  }
}

async function statsFallback() {
  const [vmOut, memOut, swapOut] = await Promise.all([
    sh('vm_stat', []),
    sh('sysctl', ['-n', 'hw.memsize']),
    sh('sysctl', ['-n', 'vm.swapusage']),
  ]);
  const vm = parseVmStat(vmOut);
  const ps = vm.pageSize;
  const total = num(memOut) || os.totalmem();
  const wired = vm.wired * ps;
  const compressed = vm.compressed * ps;
  const appMemory = vm.anonymous * ps;
  const cached = vm.fileBacked * ps;
  const used = Math.min(total, wired + compressed + appMemory);
  const available = Math.max(0, total - used);
  const pressure = Math.round((used / total) * 100);
  const level = pressure >= 80 ? 'high' : pressure >= 60 ? 'mid' : 'low';
  const swapUsed = (() => {
    const m = swapOut.match(/used\s*=\s*([\d.]+)([MGK])/i);
    if (!m) return 0;
    const mult = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 }[m[2].toUpperCase()] || 1;
    return Math.round(parseFloat(m[1]) * mult);
  })();
  return { total, used, available, wired, compressed, appMemory, cached, free: vm.free * ps, pressure, level, swapUsed };
}

// Derive a friendly app name from a process executable path.
function appName(comm) {
  const appSeg = comm.match(/\/([^/]+)\.app\//);
  if (appSeg) return appSeg[1];
  return path.basename(comm);
}

function isSystem(comm) {
  return comm.startsWith('/System/') || comm.startsWith('/usr/') || comm.startsWith('/sbin/') || comm === 'kernel_task';
}

// Top memory consumers, aggregated per app (helper processes summed together).
async function topConsumers(limit = 6) {
  const out = await sh('ps', ['-axo', 'pid=,rss=,comm=']);
  const groups = new Map();
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = parseInt(m[1], 10);
    const rss = parseInt(m[2], 10) * 1024; // KB → bytes
    const comm = m[3].trim();
    if (!comm || pid === SELF_PID) continue;
    const name = appName(comm);
    if (name === 'Mac Sweeper') continue;
    const key = name;
    const g = groups.get(key) || { name, bytes: 0, pids: [], system: isSystem(comm) };
    g.bytes += rss;
    g.pids.push(pid);
    groups.set(key, g);
  }
  return [...groups.values()]
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, limit)
    .map((g) => ({ name: g.name, bytes: g.bytes, pids: g.pids, system: g.system, quittable: !g.system }));
}

// Quit an app group: graceful AppleScript quit, falling back to SIGTERM on its
// processes. Never touches system processes.
function quit(group) {
  return new Promise((resolve) => {
    if (!group || group.system || !Array.isArray(group.pids) || !group.pids.length) {
      return resolve({ ok: false, error: 'Cannot quit this process.' });
    }
    execFile('osascript', ['-e', `tell application "${String(group.name).replace(/"/g, '')}" to quit`], { timeout: 8000 }, (err) => {
      if (!err) return resolve({ ok: true });
      // Fallback: SIGTERM each pid.
      let ok = false;
      for (const pid of group.pids) {
        try {
          process.kill(pid, 'SIGTERM');
          ok = true;
        } catch {
          /* ignore */
        }
      }
      resolve(ok ? { ok: true } : { ok: false, error: 'Could not quit ' + group.name });
    });
  });
}

// Free RAM via the native helper — applies bounded memory pressure to reclaim
// inactive/cached pages. No root, no password prompt. Returns the reclaimed
// amount plus fresh stats. Falls back to no-op stats if the helper is missing.
async function free() {
  try {
    const r = await runHelper('free');
    const s = r.stats;
    return {
      freed: r.freed || 0,
      stats: {
        total: s.total,
        used: s.used,
        available: s.available,
        wired: s.wired,
        compressed: s.compressed,
        appMemory: s.app,
        cached: s.cached,
        free: s.free,
        pressure: s.pressure,
        level: s.level,
        swapUsed: s.swapUsed,
      },
    };
  } catch {
    return { freed: 0, stats: await stats() };
  }
}

module.exports = { stats, topConsumers, quit, free };
