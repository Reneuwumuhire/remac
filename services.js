'use strict';

// Background services manager — list user launch agents, Homebrew services, and
// memory-heavy background processes; let the user stop selected ones.
// Apple/system services are surfaced read-only and never stoppable here.

const { execFile } = require('child_process');

function run(cmd, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
      resolve(out ? out.toString() : '');
    });
  });
}

function uid() {
  return typeof process.getuid === 'function' ? process.getuid() : 501;
}

// Third-party user launch agents (running, not Apple, not just-a-GUI-app).
async function launchAgents() {
  const out = await run('launchctl', ['list']);
  const items = [];
  for (const line of out.split('\n').slice(1)) {
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const pid = parts[0].trim();
    const label = parts[2].trim();
    if (!label || label === '-') continue;
    if (label.startsWith('com.apple.')) continue; // system — read only
    if (label.startsWith('application.')) continue; // a running GUI app, not an agent
    items.push({
      id: 'agent:' + label,
      kind: 'Launch agent',
      name: label,
      pid: pid === '-' ? null : pid,
      running: pid !== '-' && pid !== '0',
      stoppable: true,
    });
  }
  return items;
}

async function brewServices() {
  const out = await run('brew', ['services', 'list'], 20000);
  if (!out) return [];
  const items = [];
  for (const line of out.split('\n').slice(1)) {
    const m = line.trim().match(/^(\S+)\s+(\S+)/);
    if (!m) continue;
    const [, name, status] = m;
    if (status === 'none') continue;
    items.push({
      id: 'brew:' + name,
      kind: 'Homebrew service',
      name,
      pid: null,
      running: status === 'started' || status === 'scheduled',
      stoppable: true,
    });
  }
  return items;
}

// Top background processes by memory (user-owned), excluding our own helpers.
async function heavyProcesses() {
  const out = await run('ps', ['-axo', 'pid=,rss=,comm=']);
  const procs = [];
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    const pid = m[1];
    const rssKb = parseInt(m[2], 10);
    const comm = m[3];
    if (rssKb < 150 * 1024) continue; // only >150MB
    if (/Mac Sweeper/i.test(comm)) continue;
    const base = comm.split('/').pop();
    procs.push({
      id: 'proc:' + pid,
      kind: 'Process',
      name: base,
      fullName: comm,
      pid,
      rss: rssKb * 1024,
      running: true,
      stoppable: true,
    });
  }
  procs.sort((a, b) => b.rss - a.rss);
  return procs.slice(0, 20);
}

async function list() {
  const [agents, brew, procs] = await Promise.all([launchAgents(), brewServices(), heavyProcesses()]);
  return { agents, brew, procs };
}

async function stop(item) {
  if (!item || !item.id) return { ok: false, error: 'No service specified' };
  try {
    if (item.id.startsWith('brew:')) {
      await run('brew', ['services', 'stop', item.id.slice(5)], 30000);
      return { ok: true };
    }
    if (item.id.startsWith('agent:')) {
      const label = item.id.slice(6);
      if (label.startsWith('com.apple.')) return { ok: false, error: 'System service is protected.' };
      await run('launchctl', ['bootout', `gui/${uid()}/${label}`]);
      return { ok: true };
    }
    if (item.id.startsWith('proc:')) {
      const pid = item.id.slice(5);
      process.kill(parseInt(pid, 10), 'SIGTERM');
      return { ok: true };
    }
  } catch (e) {
    return { ok: false, error: e.message };
  }
  return { ok: false, error: 'Unknown service type' };
}

module.exports = { list, stop };
