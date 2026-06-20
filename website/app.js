// --- Live download count + direct asset links (GitHub Releases API) ---------
// No tracking — a single public, unauthenticated read of the releases endpoint.
(function () {
  const REPO = 'Reneuwumuhire/remac';
  fetch(`https://api.github.com/repos/${REPO}/releases`, { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
    .then((releases) => {
      if (!Array.isArray(releases)) return;
      // Total downloads across every asset of every release.
      const total = releases.reduce(
        (sum, rel) => sum + (rel.assets || []).reduce((s, a) => s + (a.download_count || 0), 0),
        0
      );
      const strip = document.getElementById('stat-downloads');
      if (strip) strip.textContent = total.toLocaleString();

      const note = (total > 0 ? `⬇ ${total.toLocaleString()} download${total === 1 ? '' : 's'} so far` : '');
      for (const id of ['dl-count', 'hero-count']) {
        const el = document.getElementById(id);
        if (el && note) { el.textContent = note; el.hidden = false; }
      }

      // Rewire buttons to the latest release's direct asset URLs (so a click
      // downloads the file rather than 404-ing if the version tag changes).
      const assets = (releases.find((r) => !r.prerelease && !r.draft) || releases[0] || {}).assets || [];
      const find = (rx) => { const a = assets.find((x) => rx.test(x.name)); return a && a.browser_download_url; };
      const uni = find(/universal\.dmg$/i);
      const arm = find(/(aarch64|arm64)\.dmg$/i);
      const setHref = (id, url) => { const el = document.getElementById(id); if (el && url) el.href = url; };
      setHref('dl-universal', uni || arm);
      setHref('hero-dl', uni || arm); // hero anchors to #download; keep as in-page jump if no asset
      if (document.getElementById('hero-dl') && (uni || arm)) document.getElementById('hero-dl').setAttribute('href', '#download');
      setHref('dl-arm-link', arm);
    })
    .catch(() => { /* offline / rate-limited — static links still work */ });
})();

// Tiny enhancements: scroll-reveal. No tracking, no deps.
(function () {
  const els = document.querySelectorAll('.card, .trust-card, .how-item, .strip-item, .show-text, .show-shot, .dl-card, .faq details');
  els.forEach((el) => el.classList.add('reveal'));
  if (!('IntersectionObserver' in window)) {
    els.forEach((el) => el.classList.add('in'));
    return;
  }
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) {
          e.target.classList.add('in');
          io.unobserve(e.target);
        }
      }
    },
    { threshold: 0.12 }
  );
  els.forEach((el) => io.observe(el));
})();
