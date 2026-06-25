'use strict';

const $ = (id) => document.getElementById(id);

function fmt(bytes) {
  if (!bytes || bytes < 1) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const v = bytes / Math.pow(1024, i);
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${u[i]}`;
}
// Disk/file sizes use base-10 (B…TB) to match Finder & System Settings.
function fmtDisk(bytes) {
  if (!bytes || bytes < 1) return '0 KB';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log10(bytes) / 3));
  const v = bytes / Math.pow(1000, i);
  const s = v >= 100 || i === 0 ? Math.round(v) : i >= 4 ? v.toFixed(2) : v.toFixed(1);
  return `${s} ${u[i]}`;
}
function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
function toast(msg, ok = true) {
  const el = $('toast');
  el.textContent = msg;
  el.style.background = ok ? 'var(--good)' : 'var(--warn)';
  el.style.color = ok ? '#00310f' : '#3a2500';
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 3400);
}

// ---------- Tabs ----------
const loaded = { clean: false, memory: false, files: false, dev: false, apps: false, net: false, services: false };
function loadTab(name) {
  if (name === 'memory') loadMemory();
  else if (name === 'files') loadFiles();
  else if (name === 'clean') scanClean();
  else if (name === 'dev') loadDev();
  else if (name === 'apps') loadApps();
  else if (name === 'net') loadNet();
  else if (name === 'services') loadServices();
}
// Cache the tab/view nodes so switching is a pure class flip — no DOM queries.
const tabEls = [...document.querySelectorAll('.tab')];
const viewEls = [...document.querySelectorAll('.view')];
function showTab(name) {
  for (const t of tabEls) t.classList.toggle('active', t.dataset.tab === name);
  for (const v of viewEls) v.classList.toggle('active', v.id === 'view-' + name);
  if (!loaded[name]) {
    loaded[name] = true;
    loadTab(name);
  } else if (name === 'files' && filesData) {
    // Bubbles were laid out while hidden (0-width) during prewarm — re-fit now
    // that the view has real dimensions.
    requestAnimationFrame(() => renderBubbles());
  }
}
for (const tab of tabEls) {
  tab.addEventListener('click', () => showTab(tab.dataset.tab));
}
function activeTabName() {
  const t = document.querySelector('.tab.active');
  return t ? t.dataset.tab : 'memory';
}

// Prewarm SOME tabs in the background so their first click is instant. We only
// prewarm tabs that read non-private locations (Apps → /Applications, Services →
// launchctl/ps). Files, Dev and Clean traverse Documents/Desktop/Downloads,
// which makes macOS show a file-access prompt — so we DON'T scan those until you
// actually open the tab, to avoid a barrage of permission dialogs at launch.
// Runs once; the webview stays alive when the popover hides, so tabs stay warm.
let prewarmed = false;
function prewarmTabs() {
  if (prewarmed) return;
  prewarmed = true;
  const order = ['apps', 'services'];
  let delay = 700;
  for (const name of order) {
    setTimeout(() => {
      if (loaded[name]) return; // user already opened it
      loaded[name] = true;
      loadTab(name);
    }, delay);
    delay += 900;
  }
}

// ---------- Full Disk Access ----------
async function checkFDA() {
  const ok = await window.sweeper.access.check();
  $('fda-banner').classList.toggle('hidden', ok);
  return ok;
}
$('fda-open').addEventListener('click', () => {
  window.sweeper.access.open();
  // A Full Disk Access grant doesn't reach an already-running process, so the
  // banner can't clear on its own — flip to a relaunch prompt instead.
  $('fda-text').innerHTML = 'Enable <b>ReMac</b> in the list, then relaunch to apply.';
  $('fda-open').classList.add('hidden');
  $('fda-relaunch').classList.remove('hidden');
  toast('Turn on "ReMac" in the list, then click Relaunch.', false);
});
$('fda-relaunch').addEventListener('click', () => window.sweeper.access.relaunch());

// ================= CLEAN TAB =================
let targets = [];
const selected = new Set();

function renderDisk(disk) {
  if (!disk) return;
  $('disk-avail').textContent = fmtDisk(disk.avail);
  $('disk-total').textContent = fmtDisk(disk.total);
  const usedPct = disk.total ? (disk.used / disk.total) * 100 : 0;
  const fill = $('meter-fill');
  fill.style.width = `${usedPct.toFixed(1)}%`;
  fill.classList.toggle('mid', usedPct >= 75 && usedPct < 90);
  fill.classList.toggle('full', usedPct >= 90);
  $('disk-warn').classList.toggle('hidden', disk.avail / 1e9 >= 15);
}

function cleanRow(t) {
  const disabled = t.bytes === 0 && !t.action; // action rows (Trash) stay selectable
  const row = document.createElement('div');
  row.className = 'item' + (disabled ? ' disabled' : '');
  row.innerHTML = `
    <input type="checkbox" ${selected.has(t.id) ? 'checked' : ''} ${disabled ? 'disabled' : ''} />
    <div class="item-body">
      <div class="item-label">${esc(t.label)}${t.safe ? '' : '<span class="badge">review</span>'}</div>
      <div class="item-desc">${esc(t.desc)}</div>
    </div>
    <div class="item-size ${t.bytes > 500 * 1024 * 1024 ? 'big' : ''}">${t.action && t.bytes === 0 ? 'empty' : fmt(t.bytes)}</div>`;
  const cb = row.querySelector('input');
  const toggle = () => {
    if (disabled) return;
    if (selected.has(t.id)) selected.delete(t.id);
    else selected.add(t.id);
    cb.checked = selected.has(t.id);
    updateCleanSummary();
  };
  row.addEventListener('click', (e) => {
    if (e.target === cb) {
      cb.checked ? selected.add(t.id) : selected.delete(t.id);
      updateCleanSummary();
    } else toggle();
  });
  return row;
}

function renderCleanList() {
  const listEl = $('list');
  listEl.innerHTML = '';
  const sortFn = (a, b) => (b.action - a.action) || b.bytes - a.bytes;
  const groups = [
    { title: 'Caches & temp', items: targets.filter((t) => !t.junk).sort(sortFn) },
    { title: 'System junk', items: targets.filter((t) => t.junk).sort(sortFn) },
  ];
  for (const g of groups) {
    if (!g.items.length) continue;
    const h = document.createElement('div');
    h.className = 'group-head';
    h.textContent = g.title;
    listEl.appendChild(h);
    for (const t of g.items) listEl.appendChild(cleanRow(t));
  }
}

function updateCleanSummary() {
  const total = targets.filter((t) => selected.has(t.id)).reduce((s, t) => s + t.bytes, 0);
  $('reclaimable').textContent = fmt(total);
  $('clean').disabled = selected.size === 0;
  const safeIds = targets.filter((t) => t.safe && (t.bytes > 0 || t.action)).map((t) => t.id);
  $('toggle-all').checked = safeIds.length > 0 && safeIds.every((id) => selected.has(id));
}

async function scanClean() {
  $('rescan').classList.add('spin');
  window.sweeper.disk().then(renderDisk); // paint the meter immediately
  const { targets: t, disk } = await window.sweeper.scan();
  targets = t;
  selected.clear();
  for (const x of targets) if (x.safe && (x.bytes > 0 || x.action)) selected.add(x.id);
  renderDisk(disk);
  renderCleanList();
  updateCleanSummary();
  $('rescan').classList.remove('spin');
}

$('clean').addEventListener('click', async () => {
  if (selected.size === 0) return;
  const btn = $('clean');
  btn.disabled = true;
  btn.textContent = 'Cleaning…';
  const { freed, disk } = await window.sweeper.clean([...selected]);
  renderDisk(disk);
  await scanClean();
  btn.textContent = 'Clean';
  toast(freed > 0 ? `Freed ${fmt(freed)} 🎉` : 'Nothing to clean — already tidy.');
});
$('rescan').addEventListener('click', scanClean);
$('quit').addEventListener('click', () => window.sweeper.quit());
$('toggle-all').addEventListener('change', (e) => {
  const on = e.target.checked;
  for (const t of targets) {
    if (!t.safe || (t.bytes === 0 && !t.action)) continue;
    on ? selected.add(t.id) : selected.delete(t.id);
  }
  renderCleanList();
  updateCleanSummary();
});

// ================= MEMORY (RAM) TAB =================
let memConsumers = [];

// GB shown with one decimal, e.g. "5.4".
function gb(bytes) {
  return (bytes / 1024 ** 3).toFixed(1);
}

function renderMemStats(s) {
  if (!s) return;
  const total = s.total || 1;
  $('mem-avail').textContent = gb(s.available);
  $('mem-total').textContent = `of ${gb(total)} GB RAM`;

  // Segmented donut: app (blue) + wired (purple) + compressed (teal) + free track.
  const seg = (b) => Math.max(0, (b / total) * 360);
  const a = seg(s.appMemory);
  const w = a + seg(s.wired);
  const c = w + seg(s.compressed);
  const ring = $('mem-ring');
  ring.style.setProperty(
    '--ring-bg',
    `conic-gradient(var(--c-app) 0 ${a}deg, var(--c-wired) ${a}deg ${w}deg, ` +
      `var(--c-comp) ${w}deg ${c}deg, var(--c-free) ${c}deg 360deg)`
  );

  // Legend.
  const legend = [
    ['var(--c-app)', 'App memory', s.appMemory],
    ['var(--c-wired)', 'Wired', s.wired],
    ['var(--c-comp)', 'Compressed', s.compressed],
    ['var(--c-free)', 'Free / cached', s.available],
  ];
  $('mem-legend').innerHTML = legend
    .map(
      ([col, name, val]) =>
        `<div class="leg-row"><span class="leg-dot" style="background:${col}"></span>` +
        `<span class="leg-name">${name}</span><span class="leg-val">${fmt(val)}</span></div>`
    )
    .join('');

  // Pressure + swap cards.
  const dot = $('mem-pressure-dot');
  dot.classList.remove('mid', 'high');
  if (s.level !== 'low') dot.classList.add(s.level);
  $('mem-pressure-val').textContent = `${s.pressure}%`;
  $('mem-pressure-sub').textContent =
    s.level === 'low' ? 'Healthy' : s.level === 'mid' ? 'Moderate' : 'High — free up RAM';
  $('mem-swap-val').textContent = fmt(s.swapUsed);
}

function renderMemConsumers() {
  const el = $('mem-list');
  if (!memConsumers.length) {
    el.innerHTML = '<div class="loading">No heavy apps right now. 🎉</div>';
    return;
  }
  el.innerHTML = '';
  for (const c of memConsumers) {
    const row = document.createElement('div');
    row.className = 'item';
    row.innerHTML = `
      <div class="app-icon">${esc(c.name.charAt(0).toUpperCase())}</div>
      <div class="item-body">
        <div class="item-label">${esc(c.name)}${c.system ? '<span class="badge">system</span>' : ''}</div>
        <div class="item-desc">${c.pids.length} process${c.pids.length !== 1 ? 'es' : ''}</div>
      </div>
      <div class="item-size big">${fmt(c.bytes)}</div>
      <button class="mini-btn danger" ${c.quittable ? '' : 'disabled'}>Quit</button>`;
    const btn = row.querySelector('.mini-btn');
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (!c.quittable) return;
      btn.disabled = true;
      btn.textContent = '…';
      const res = await window.sweeper.memory.quit(c);
      if (res.ok) {
        toast(`Quit ${c.name}.`);
        setTimeout(loadMemory, 800);
      } else {
        toast(res.error || 'Could not quit.', false);
        btn.disabled = false;
        btn.textContent = 'Quit';
      }
    });
    el.appendChild(row);
  }
}

async function loadMemory() {
  $('mem-rescan').classList.add('spin');
  const [s, consumers, loginOn, cfg] = await Promise.all([
    window.sweeper.memory.stats(),
    window.sweeper.memory.consumers(),
    window.sweeper.login.get(),
    window.sweeper.settings.get(),
  ]);
  renderMemStats(s);
  memConsumers = consumers;
  renderMemConsumers();
  $('login-toggle').checked = !!loginOn;
  $('mb-ram').checked = !!cfg.menubarRam;
  $('mb-disk').checked = !!cfg.menubarDisk;
  $('autofree-toggle').checked = !!cfg.autoFreeRam;
  $('autofree-threshold').value = cfg.ramThresholdGB;
  $('autofree-threshold').disabled = !cfg.autoFreeRam;
  $('mem-rescan').classList.remove('spin');
}

$('mb-ram').addEventListener('change', (e) => window.sweeper.settings.set({ menubarRam: e.target.checked }));
$('mb-disk').addEventListener('change', (e) => window.sweeper.settings.set({ menubarDisk: e.target.checked }));
$('autofree-toggle').addEventListener('change', (e) => {
  const on = e.target.checked;
  $('autofree-threshold').disabled = !on;
  window.sweeper.settings.set({ autoFreeRam: on });
  toast(on ? `Auto-free on when RAM drops below ${$('autofree-threshold').value} GB.` : 'Auto-free off.');
});
$('autofree-threshold').addEventListener('change', (e) => {
  let v = parseFloat(e.target.value);
  if (!Number.isFinite(v) || v < 0.5) v = 0.5;
  e.target.value = v;
  window.sweeper.settings.set({ ramThresholdGB: v });
});

$('mem-rescan').addEventListener('click', loadMemory);
$('mem-free').addEventListener('click', async () => {
  const btn = $('mem-free');
  btn.disabled = true;
  btn.textContent = 'Freeing…';
  const res = await window.sweeper.memory.free();
  renderMemStats(res.stats);
  memConsumers = await window.sweeper.memory.consumers();
  renderMemConsumers();
  btn.disabled = false;
  btn.textContent = 'Free Up RAM';
  toast(res.freed > 0 ? `Freed ${fmt(res.freed)} of RAM 🎉` : 'RAM already optimized.');
});
$('login-toggle').addEventListener('change', async (e) => {
  const on = await window.sweeper.login.set(e.target.checked);
  e.target.checked = on;
  toast(on ? 'ReMac will start at login.' : 'Won’t start at login.');
});

// ================= DEV (build & dependency caches) TAB =================
let devItems = [];
const devSel = new Set();

function homeShort(p) {
  return String(p).replace(/^\/Users\/[^/]+/, '~');
}

async function loadDev() {
  $('dev-rescan').classList.add('spin');
  $('dev-list').innerHTML = '<div class="loading">Scanning your projects for build & dependency caches…</div>';
  const { items, total } = await window.sweeper.dev.scan();
  devItems = items;
  devSel.clear();
  // Pre-select the clearly-safe ones (node_modules, Rust target, caches).
  for (const it of devItems) if (it.safe) devSel.add(it.path);
  $('dev-total').textContent = fmt(total);
  renderDev();
  $('dev-rescan').classList.remove('spin');
}

function renderDev() {
  const el = $('dev-list');
  if (devItems.length === 0) {
    el.innerHTML = '<div class="loading">No regenerable build caches found. 🎉</div>';
    updateDevSummary();
    return;
  }
  el.innerHTML = '';
  for (const it of devItems) {
    const row = document.createElement('div');
    row.className = 'item';
    const age = it.mtime ? Math.floor((Date.now() - it.mtime) / 86400000) : null;
    row.innerHTML = `
      <input type="checkbox" ${devSel.has(it.path) ? 'checked' : ''} />
      <div class="item-body">
        <div class="item-label">${esc(it.project)} <span class="badge kind">${esc(it.kind)}</span>${it.safe ? '' : '<span class="badge">review</span>'}</div>
        <div class="item-desc">${esc(homeShort(it.projectPath))} · rebuild: <b>${esc(it.regen)}</b>${age !== null ? ` · ${age}d old` : ''}</div>
      </div>
      <div class="item-size ${it.bytes > 300 * 1024 * 1024 ? 'big' : ''}">${fmt(it.bytes)}</div>`;
    const cb = row.querySelector('input');
    row.addEventListener('click', (e) => {
      if (e.target !== cb) cb.checked = !cb.checked;
      cb.checked ? devSel.add(it.path) : devSel.delete(it.path);
      updateDevSummary();
    });
    el.appendChild(row);
  }
  updateDevSummary();
}

function updateDevSummary() {
  const selBytes = devItems.filter((i) => devSel.has(i.path)).reduce((s, i) => s + i.bytes, 0);
  $('dev-delete').disabled = devSel.size === 0;
  $('dev-delete').textContent = devSel.size ? `Delete ${devSel.size} · ${fmt(selBytes)}` : 'Delete';
  $('dev-all').checked = devItems.length > 0 && devItems.every((i) => devSel.has(i.path));
}

$('dev-all').addEventListener('change', (e) => {
  devSel.clear();
  if (e.target.checked) devItems.forEach((i) => devSel.add(i.path));
  renderDev();
});
$('dev-rescan').addEventListener('click', loadDev);
$('dev-delete').addEventListener('click', () => {
  const paths = [...devSel];
  if (!paths.length) return;
  const items = devItems.filter((i) => devSel.has(i.path));
  const bytes = items.reduce((s, i) => s + i.bytes, 0);
  const rows = items
    .slice(0, 14)
    .map(
      (i) =>
        `<div class="lo-row"><span>${esc(i.project)} <i>${esc(i.kind)}</i></span><span class="lo-size">${fmt(i.bytes)}</span></div>`
    )
    .join('');
  showModal(
    `Delete ${paths.length} build cache${paths.length > 1 ? 's' : ''}?`,
    `<p>Frees about <b>${fmt(bytes)}</b>. These are all regenerable — rebuild each project with its command (<b>npm install</b>, <b>cargo build</b>, etc.) when you next need it.</p>${rows}`,
    'Delete',
    async () => {
      const { freed, count } = await window.sweeper.dev.delete(paths);
      toast(`Deleted ${count} folder${count !== 1 ? 's' : ''}, freed ${fmt(freed)}.`);
      await loadDev();
    }
  );
});

// ================= APPS TAB =================
let appList = [];

async function loadApps() {
  $('apps-rescan').classList.add('spin');
  $('apps-list').innerHTML = '<div class="loading">Reading installed apps…</div>';
  const { apps, duplicates } = await window.sweeper.apps.list();
  appList = apps;
  $('apps-count').textContent = apps.length;
  const dupCount = duplicates.reduce((s, g) => s + g.apps.length, 0);
  $('apps-sub').textContent = `installed apps${dupCount ? ` · ${dupCount} possible duplicates` : ''}`;
  renderApps(duplicates);
  $('apps-rescan').classList.remove('spin');
}

function appRow(a, isDup) {
  const row = document.createElement('div');
  row.className = 'item';
  const icon = a.name.charAt(0).toUpperCase();
  row.innerHTML = `
    <div class="app-icon">${esc(icon)}</div>
    <div class="item-body">
      <div class="item-label">${esc(a.name)}${isDup ? '<span class="badge dup">dup</span>' : ''}${a.protected ? '<span class="badge">system</span>' : ''}</div>
      <div class="item-desc">${esc(a.version || '')}${a.version ? ' · ' : ''}${fmt(a.bytes)} · ${esc(a.path.replace(/^\/Users\/[^/]+/, '~'))}</div>
    </div>
    <button class="mini-btn danger" ${a.protected ? 'disabled' : ''}>Uninstall</button>`;
  row.querySelector('.mini-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    if (!a.protected) confirmUninstall(a);
  });
  // Replace the letter avatar with the app's real icon when available.
  window.sweeper.icon(a.path).then((url) => {
    if (url) {
      const ic = row.querySelector('.app-icon');
      if (ic) ic.innerHTML = `<img src="${url}" alt="" />`;
    }
  });
  return row;
}

function renderApps(duplicates) {
  const el = $('apps-list');
  el.innerHTML = '';
  const dupPaths = new Set(duplicates.flatMap((g) => g.apps.map((a) => a.path)));
  if (duplicates.length) {
    const h = document.createElement('div');
    h.className = 'group-head';
    h.textContent = 'Possible duplicates';
    el.appendChild(h);
    for (const g of duplicates) for (const a of g.apps) el.appendChild(appRow(a, true));
    const h2 = document.createElement('div');
    h2.className = 'group-head';
    h2.textContent = 'All applications';
    el.appendChild(h2);
  }
  for (const a of appList) el.appendChild(appRow(a, dupPaths.has(a.path) && !duplicates.length));
}

async function confirmUninstall(a) {
  showModal(`Uninstall ${esc(a.name)}?`, '<p>Finding related files…</p>', 'Move to Trash', null);
  const { items, total } = await window.sweeper.apps.leftovers(a);
  const rows = items
    .map((i) => `<div class="lo-row"><span>${esc(i.path.replace(/^\/Users\/[^/]+/, '~'))}</span><span class="lo-size">${fmt(i.bytes)}</span></div>`)
    .join('');
  const body = `
    <p>Moves the app and <b>${items.length}</b> related file${items.length !== 1 ? 's' : ''} (${fmt(total + a.bytes)}) to the Trash. macOS may ask for your password.</p>
    <div class="lo-row"><span><b>${esc(a.name)}.app</b></span><span class="lo-size">${fmt(a.bytes)}</span></div>
    ${rows}`;
  showModal(`Uninstall ${esc(a.name)}?`, body, 'Move to Trash', async () => {
    const res = await window.sweeper.apps.uninstall(a, items.map((i) => i.path));
    if (res.ok) {
      toast(`${a.name} moved to Trash (${res.trashed} items).`);
      await loadApps();
    } else {
      toast(res.error || 'Uninstall failed.', false);
    }
  });
}

$('apps-rescan').addEventListener('click', loadApps);

// ================= NETWORK TAB =================
async function loadNet() {
  $('net-rescan').classList.add('spin');
  $('net-list').innerHTML = '<div class="loading">Reading network activity…</div>';
  const { apps, totalRx, totalTx } = await window.sweeper.net.usage();
  $('net-sub').textContent = `↓ ${fmt(totalRx)} in · ↑ ${fmt(totalTx)} out · totals since each app launched`;
  const el = $('net-list');
  if (!apps.length) {
    el.innerHTML = '<div class="loading">No network activity detected.</div>';
    $('net-rescan').classList.remove('spin');
    return;
  }
  const max = Math.max(...apps.map((a) => a.rx + a.tx), 1);
  el.innerHTML = '';
  for (const a of apps) {
    const total = a.rx + a.tx;
    const pct = Math.max(2, (total / max) * 100);
    const row = document.createElement('div');
    row.className = 'item net-item';
    row.innerHTML = `
      <div class="app-icon">${esc(a.name.charAt(0).toUpperCase())}</div>
      <div class="item-body">
        <div class="item-label">${esc(a.name)}</div>
        <div class="net-bar"><div class="net-bar-fill" style="width:${pct}%"></div></div>
        <div class="item-desc">↓ ${fmt(a.rx)} · ↑ ${fmt(a.tx)}</div>
      </div>
      <div class="item-size big">${fmt(total)}</div>`;
    el.appendChild(row);
  }
  $('net-rescan').classList.remove('spin');
}

let speedtestRunning = false;

// Mark a gauge as actively measuring — it shows pulsing dots, no fake numbers.
function setMeasuring(ids, on) {
  for (const id of ids) {
    const el = $(id);
    el.classList.toggle('measuring', on);
    if (on) el.textContent = '•••';
  }
}

// Ease a gauge from 0 to its real measured value so the result lands with a
// flourish (the only animated number is the true one).
function countUp(el, to, decimals) {
  const dur = 700;
  const start = performance.now();
  const step = (now) => {
    const p = Math.min(1, (now - start) / dur);
    const eased = 1 - Math.pow(1 - p, 3);
    el.textContent = (to * eased).toFixed(decimals);
    if (p < 1) requestAnimationFrame(step);
    else el.textContent = to.toFixed(decimals);
  };
  requestAnimationFrame(step);
}

function endSpeedtest() {
  setMeasuring(['net-down', 'net-up', 'net-rtt'], false);
  $('net-speed').classList.remove('testing');
  const btn = $('net-speedtest');
  btn.disabled = false;
  btn.textContent = 'Run speed test';
  speedtestRunning = false;
}

// FAST.com-style: measure download (+ latency) first, reveal it, then upload.
// Only real measured values are ever shown.
async function runSpeedtest() {
  if (speedtestRunning) return;
  speedtestRunning = true;
  const btn = $('net-speedtest');
  const panel = $('net-speed');
  btn.disabled = true;
  panel.classList.add('testing');

  // Phase 1 — download + latency.
  btn.textContent = 'Measuring download…';
  $('net-up').textContent = '—';
  setMeasuring(['net-down', 'net-rtt'], true);
  const d = await window.sweeper.net.speedtest('download');
  if (!d.ok) {
    $('net-down').textContent = $('net-rtt').textContent = '—';
    toast(d.error || 'Download test failed.', false);
    endSpeedtest();
    return;
  }
  setMeasuring(['net-down', 'net-rtt'], false);
  countUp($('net-down'), d.downMbps, 1);
  countUp($('net-rtt'), Math.round(d.rttMs), 0);

  // Phase 2 — upload.
  btn.textContent = 'Measuring upload…';
  setMeasuring(['net-up'], true);
  const u = await window.sweeper.net.speedtest('upload');
  setMeasuring(['net-up'], false);
  if (u.ok) {
    countUp($('net-up'), u.upMbps, 1);
    toast(`↓ ${d.downMbps.toFixed(0)} · ↑ ${u.upMbps.toFixed(0)} Mbps · ${Math.round(d.rttMs)} ms`);
  } else {
    $('net-up').textContent = '—';
    toast(u.error || 'Upload test failed.', false);
  }
  endSpeedtest();
}
$('net-rescan').addEventListener('click', loadNet);
$('net-speedtest').addEventListener('click', runSpeedtest);

// ================= SERVICES TAB =================
async function loadServices() {
  $('svc-rescan').classList.add('spin');
  $('svc-list').innerHTML = '<div class="loading">Reading background services…</div>';
  const { agents, brew, procs } = await window.sweeper.services.list();
  const el = $('svc-list');
  el.innerHTML = '';
  const section = (title, items, sizeKey) => {
    if (!items.length) return;
    const h = document.createElement('div');
    h.className = 'group-head';
    h.textContent = title;
    el.appendChild(h);
    for (const it of items) el.appendChild(svcRow(it, sizeKey));
  };
  section('Homebrew services', brew);
  section('Launch agents', agents);
  section('Heavy processes', procs, 'rss');
  if (!agents.length && !brew.length && !procs.length)
    el.innerHTML = '<div class="loading">No stoppable background services found.</div>';
  $('svc-rescan').classList.remove('spin');
}

function svcRow(it, sizeKey) {
  const row = document.createElement('div');
  row.className = 'item';
  const meta = [it.kind, it.pid ? `pid ${it.pid}` : '', sizeKey && it[sizeKey] ? fmt(it[sizeKey]) : '']
    .filter(Boolean)
    .join(' · ');
  row.innerHTML = `
    <div class="item-body">
      <div class="item-label">${esc(it.name)}${it.running ? '<span class="badge run">running</span>' : ''}</div>
      <div class="item-desc">${esc(meta)}</div>
    </div>
    <button class="mini-btn" ${it.stoppable ? '' : 'disabled'}>Stop</button>`;
  const btn = row.querySelector('.mini-btn');
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    btn.disabled = true;
    btn.textContent = '…';
    const res = await window.sweeper.services.stop(it);
    if (res.ok) {
      toast(`Stopped ${it.name}.`);
      row.style.opacity = '0.4';
      btn.textContent = 'Stopped';
    } else {
      toast(res.error || 'Could not stop.', false);
      btn.disabled = false;
      btn.textContent = 'Stop';
    }
  });
  return row;
}
$('svc-rescan').addEventListener('click', loadServices);

// ================= FILES (disk map / Space Lens) =================
// Navigation is instant: disk_list() returns entries immediately; folder sizes
// stream in via `dir-size` events (computed in parallel, cached for revisits).
let filesData = null;
const filesSel = new Set();
let homePath = null;
let bubbleTimer = null;

// Children to display. At the Macintosh HD root, once Home + Applications sizes
// are known (whether streamed OR cached/instant), append the synthetic
// "System & other" bucket = used − home − apps so the rows always sum to the
// occupied storage. Computed at render time so it works in the cached case too.
function displayChildren() {
  if (!filesData) return [];
  const list = filesData.children.slice();
  if (filesData.isRoot) {
    const home = list.find((c) => c.name === 'Home');
    const apps = list.find((c) => c.name === 'Applications');
    if (home && apps && home.bytes != null && apps.bytes != null && !list.find((c) => c.path === '__system__')) {
      const other = Math.max(0, (filesData.volume.used || 0) - home.bytes - apps.bytes);
      if (other > 0) {
        list.push({ name: 'System & other (protected)', path: '__system__', bytes: other, isDir: false, isApp: false, removable: false });
      }
    }
  }
  // Largest first, always; folders still being measured (null) sink to the bottom.
  const k = (c) => (c.bytes == null ? -1 : c.bytes);
  list.sort((a, b) => k(b) - k(a));
  return list;
}

async function loadFiles(path) {
  const target = path || (filesData ? filesData.path : 'ROOT');
  $('files-rescan').classList.add('spin');
  const res = await window.sweeper.files.list(target);
  filesData = res;
  filesSel.clear();
  if (res.isRoot) {
    const h = res.children.find((c) => c.name === 'Home');
    if (h) homePath = h.path;
  }
  renderFiles();
  $('files-rescan').classList.remove('spin');
}

function shortPath(p) {
  if (homePath && (p === homePath || p.startsWith(homePath + '/'))) return '~' + p.slice(homePath.length);
  return p;
}

function renderCrumbs(d) {
  const el = $('files-crumbs');
  el.innerHTML = '';
  const add = (label, path, active) => {
    const b = document.createElement('button');
    b.className = 'crumb' + (active ? ' active' : '');
    b.textContent = label;
    if (!active) b.addEventListener('click', () => loadFiles(path));
    el.appendChild(b);
  };
  const sep = () => {
    const s = document.createElement('span');
    s.className = 'crumb-sep';
    s.textContent = '›';
    el.appendChild(s);
  };
  add('Macintosh HD', 'ROOT', d.isRoot);
  if (!d.isRoot && d.path && d.path !== '/') {
    const parts = d.path.split('/').filter(Boolean);
    let cur = '';
    parts.forEach((seg, i) => {
      cur += '/' + seg;
      const label = homePath && cur === homePath ? '~' : seg;
      sep();
      add(label, cur, i === parts.length - 1);
    });
  }
}

function renderFiles() {
  renderCrumbs(filesData);
  renderFilesList();
  renderBubbles();
  updateFilesBar();
}

function fileGlyph(c) {
  if (c.isApp) return '📦';
  if (c.isDir) return '📁';
  const ext = (c.name.split('.').pop() || '').toLowerCase();
  if (['png', 'jpg', 'jpeg', 'gif', 'heic', 'webp', 'tiff', 'svg'].includes(ext)) return '🖼️';
  if (['mp4', 'mov', 'avi', 'mkv', 'm4v'].includes(ext)) return '🎞️';
  if (['zip', 'dmg', 'pkg', 'tar', 'gz', '7z'].includes(ext)) return '🗜️';
  return '📄';
}

function sizeCell(c) {
  if (c.bytes === null || c.bytes === undefined) return '<span class="calc">calculating…</span>';
  return fmtDisk(c.bytes);
}

function isNav(c) {
  return c.isDir && c.path && c.path !== '__system__';
}

function renderFilesList() {
  const el = $('files-list');
  const keepScroll = el.scrollTop; // preserve position across live re-sorts
  el.innerHTML = '';
  const children = displayChildren();
  if (!children.length) {
    el.innerHTML = '<div class="loading">Empty folder.</div>';
    return;
  }
  for (const c of children) {
    const navi = isNav(c);
    const row = document.createElement('div');
    row.className = 'item file-row' + (navi ? ' nav' : '');
    row.dataset.path = c.path;
    const sel = filesSel.has(c.path);
    row.innerHTML =
      (c.removable ? `<input type="checkbox" ${sel ? 'checked' : ''} />` : '<span class="cb-spacer"></span>') +
      `<div class="app-icon file-ic">${esc(fileGlyph(c))}</div>` +
      `<div class="item-body"><div class="item-label">${esc(c.name)}</div>` +
      `<div class="item-desc">${c.isDir ? (navi ? 'folder — click to open' : 'protected') : 'file'}</div></div>` +
      `<div class="item-size ${(c.bytes || 0) > 1e9 ? 'big' : ''}">${sizeCell(c)}</div>`;
    if (c.isApp && c.path) {
      window.sweeper.icon(c.path).then((url) => {
        if (url) {
          const ic = row.querySelector('.file-ic');
          if (ic) ic.innerHTML = `<img src="${url}" alt="" />`;
        }
      });
    }
    const cb = row.querySelector('input');
    if (cb) {
      cb.addEventListener('click', (e) => {
        e.stopPropagation();
        cb.checked ? filesSel.add(c.path) : filesSel.delete(c.path);
        updateFilesBar();
        syncBubbleSel();
      });
    }
    if (navi) {
      row.addEventListener('click', (e) => {
        if (e.target === cb) return;
        loadFiles(c.path);
      });
    }
    el.appendChild(row);
  }
  el.scrollTop = keepScroll;
}

function renderBubbles() {
  const box = $('files-bubbles');
  box.innerHTML = '';
  const W = box.clientWidth || 400;
  const H = box.clientHeight || 190;
  const known = displayChildren().filter((c) => (c.bytes || 0) > 0);
  if (!known.length) {
    box.innerHTML = '<div class="loading">Calculating folder sizes…</div>';
    return;
  }
  const top = known.slice().sort((a, b) => b.bytes - a.bytes).slice(0, 16);
  const maxB = top[0].bytes;
  const rMax = Math.min(W, H) * 0.44;
  const rMin = 9;
  const placed = [];
  for (const c of top) {
    const r = Math.max(rMin, rMax * Math.sqrt(c.bytes / maxB));
    const pos = placeCircle(r, placed, W, H);
    placed.push({ c, r, x: pos.x, y: pos.y });
  }
  const HUES = [18, 36, 8, 45, 28, 200, 14, 50]; /* warm REMAC palette + a cool accent */
  placed.forEach((b, i) => {
    const navi = isNav(b.c);
    const el = document.createElement('div');
    el.className = 'bubble' + (navi ? ' nav' : '') + (filesSel.has(b.c.path) ? ' sel' : '');
    el.style.width = el.style.height = b.r * 2 + 'px';
    el.style.left = b.x - b.r + 'px';
    el.style.top = b.y - b.r + 'px';
    el.style.setProperty('--h', HUES[i % HUES.length]);
    el.dataset.path = b.c.path;
    const showLabel = b.r > 24;
    el.innerHTML = showLabel
      ? `<span class="bub-name">${esc(b.c.name.length > 13 ? b.c.name.slice(0, 11) + '…' : b.c.name)}</span><span class="bub-size">${fmtDisk(b.c.bytes)}</span>`
      : '';
    el.title = `${b.c.name} — ${fmtDisk(b.c.bytes)}`;
    if (navi) el.addEventListener('click', () => loadFiles(b.c.path));
    box.appendChild(el);
  });
}

function placeCircle(r, placed, W, H) {
  const cx = W / 2, cy = H / 2;
  if (!placed.length) return { x: cx, y: cy };
  const collide = (x, y) => {
    if (x - r < 1 || x + r > W - 1 || y - r < 1 || y + r > H - 1) return true;
    for (const p of placed) {
      if (Math.hypot(x - p.x, y - p.y) < r + p.r + 3) return true;
    }
    return false;
  };
  for (let a = 0; a < 600; a++) {
    const ang = a * 0.5;
    const rad = 5 + a * 1.2;
    const x = cx + Math.cos(ang) * rad;
    const y = cy + Math.sin(ang) * rad;
    if (!collide(x, y)) return { x, y };
  }
  return { x: cx, y: cy };
}

function syncBubbleSel() {
  document.querySelectorAll('#files-bubbles .bubble').forEach((el) => {
    el.classList.toggle('sel', filesSel.has(el.dataset.path));
  });
}

function scheduleBubbleRefresh() {
  clearTimeout(bubbleTimer);
  bubbleTimer = setTimeout(() => renderBubbles(), 280);
}

let resortTimer = null;
// Re-sort the list (largest first) as folder sizes stream in — debounced so
// rows don't thrash, and scroll position is preserved across the re-render.
function scheduleListResort() {
  clearTimeout(resortTimer);
  resortTimer = setTimeout(() => renderFilesList(), 450);
}

function knownTotal() {
  return displayChildren().reduce((s, c) => s + (c.bytes || 0), 0);
}

function updateFilesBar() {
  const d = filesData;
  if (!d) return;
  const children = displayChildren();
  const selItems = children.filter((c) => filesSel.has(c.path));
  const selBytes = selItems.reduce((s, c) => s + (c.bytes || 0), 0);
  const vol = d.volume || { used: 0, total: 0, avail: 0 };
  if (selItems.length) {
    $('files-vol-main').textContent = `${selItems.length} selected · ${fmtDisk(selBytes)}`;
    $('files-vol-sub').textContent = `in ${d.isRoot ? 'Macintosh HD' : d.name}`;
  } else {
    $('files-vol-main').textContent = `${fmtDisk(vol.used)} used`;
    const folderTotal = d.isRoot ? 'all accounted for' : 'this folder ' + fmtDisk(knownTotal());
    $('files-vol-sub').textContent = `${folderTotal} · ${fmtDisk(vol.avail)} free of ${fmtDisk(vol.total)}`;
  }
  $('files-trash').disabled = selItems.length === 0;
  $('files-trash').textContent = selItems.length ? `Move ${selItems.length} to Trash` : 'Move to Trash';
  const removable = children.filter((c) => c.removable);
  $('files-all').checked = removable.length > 0 && removable.every((c) => filesSel.has(c.path));
  $('files-all').disabled = removable.length === 0;
}

// Streamed folder sizes — update in place (no jank), reveal root remainder.
// Matched by parent so a computation that finishes after you've navigated back
// still updates the row you're now looking at.
window.sweeper.files.onDirSize((p) => {
  if (!filesData || p.parent !== filesData.path) return;
  const c = filesData.children.find((x) => x.path === p.path);
  if (c) c.bytes = p.bytes;
  for (const row of document.querySelectorAll('#files-list .file-row')) {
    if (row.dataset.path === p.path) {
      const sz = row.querySelector('.item-size');
      if (sz) {
        sz.textContent = fmtDisk(p.bytes);
        if (p.bytes > 1e9) sz.classList.add('big');
      }
      break;
    }
  }
  // Re-sort largest-first as sizes land (and reveal the root System bucket).
  scheduleListResort();
  scheduleBubbleRefresh();
  updateFilesBar();
});

$('files-rescan').addEventListener('click', () => loadFiles(filesData ? filesData.path : 'ROOT'));
$('files-all').addEventListener('change', (e) => {
  const on = e.target.checked;
  filesSel.clear();
  if (on) for (const c of displayChildren()) if (c.removable) filesSel.add(c.path);
  renderFilesList();
  syncBubbleSel();
  updateFilesBar();
});
$('files-trash').addEventListener('click', () => {
  const paths = [...filesSel];
  if (!paths.length) return;
  const items = displayChildren().filter((c) => filesSel.has(c.path));
  const bytes = items.reduce((s, c) => s + (c.bytes || 0), 0);
  showModal(
    `Move ${paths.length} item${paths.length > 1 ? 's' : ''} to Trash?`,
    `<p>Frees about <b>${fmtDisk(bytes)}</b>. Items go to the Trash (recoverable until you empty it).</p>` +
      items
        .slice(0, 12)
        .map((c) => `<div class="lo-row"><span>${esc(shortPath(c.path))}</span><span class="lo-size">${fmtDisk(c.bytes || 0)}</span></div>`)
        .join(''),
    'Move to Trash',
    async () => {
      const res = await window.sweeper.files.trash(paths);
      if (res.ok) toast(`Moved ${res.trashed} item${res.trashed !== 1 ? 's' : ''} to Trash.`);
      else toast(res.error || 'Could not move to Trash.', false);
      await loadFiles(filesData.path);
    }
  );
});

// ---------- Modal ----------
function showModal(title, bodyHtml, confirmText, onConfirm) {
  $('modal-title').innerHTML = title;
  $('modal-body').innerHTML = bodyHtml;
  const cbtn = $('modal-confirm');
  cbtn.textContent = confirmText;
  cbtn.style.display = onConfirm ? '' : 'none';
  cbtn.onclick = onConfirm
    ? async () => {
        hideModal();
        await onConfirm();
      }
    : null;
  $('modal').classList.remove('hidden');
}
function hideModal() {
  $('modal').classList.add('hidden');
}
$('modal-cancel').addEventListener('click', hideModal);
$('modal').addEventListener('click', (e) => {
  if (e.target.id === 'modal') hideModal();
});

// ---------- Init ----------
// Live tick from the main process — the SAME sample that drives the menu bar,
// so the widget and the tray always show identical RAM & disk numbers.
window.sweeper.onStatsTick(({ mem, disk }) => {
  if (mem) renderMemStats(mem);
  if (disk) renderDisk(disk);
});
window.sweeper.onShown(() => {
  // Refresh the tab you're looking at (Memory by default — keeps RAM live).
  loadTab(activeTabName());
  checkFDA();
  // First open → warm the rest so switching is instant.
  prewarmTabs();
});
// Memory is the default (first) tab.
loaded.memory = true;
loadMemory();
checkFDA();
// Fallback: if onShown hasn't fired (e.g. window already visible), still warm.
setTimeout(prewarmTabs, 2500);
