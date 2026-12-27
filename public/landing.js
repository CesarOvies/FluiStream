const REPO = 'CesarOvies/FluiStream';
const RELEASES_API = `https://api.github.com/repos/${REPO}/releases?per_page=100`;
const RELEASES_CACHE_KEY = 'fluistream:releases-cache:v1';
const RELEASES_CACHE_TTL_MS = 15 * 60 * 1000;
const MAX_RELEASE_PAGES = 10;

export function formatDownloadCount(total) {
  const safe = Math.max(0, Math.trunc(Number(total) || 0));
  return new Intl.NumberFormat('pt-BR').format(safe);
}

export function formatDownloadLabel(total) {
  return total === 1 ? 'download total' : 'downloads totais';
}

export function selectLatestRelease(releases) {
  if (!Array.isArray(releases)) return null;
  let firstNonDraft = null;
  for (const release of releases) {
    if (!release || release.draft) continue;
    if (!firstNonDraft) firstNonDraft = release;
    if (!release.prerelease) return release;
  }
  return firstNonDraft;
}

export function computeTotalDownloads(releases) {
  if (!Array.isArray(releases)) return 0;
  let total = 0;
  for (const release of releases) {
    if (!release || release.draft || !Array.isArray(release.assets)) continue;
    for (const asset of release.assets) {
      const count = Number(asset?.download_count);
      if (Number.isFinite(count) && count > 0) total += count;
    }
  }
  return total;
}

export function parseNextLink(linkHeader) {
  if (typeof linkHeader !== 'string') return null;
  const match = linkHeader.match(/<([^>]+)>;\s*rel="next"/i);
  if (!match) return null;
  const url = match[1];
  return url.startsWith('https://api.github.com/') ? url : null;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1).replace('.', ',')} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

function classifyAssetKey(name) {
  const lower = String(name || '').toLowerCase();
  if (lower === 'sha256sums.txt') return 'sha256';
  if (lower === 'sha512sums.txt') return 'sha512';
  if (lower.includes('win-x64') && lower.endsWith('.zip')) return 'win-x64-zip';
  if (lower.includes('macos') && lower.endsWith('.dmg')) return 'macos-dmg';
  if (lower.includes('macos') && lower.endsWith('.zip')) return 'macos-zip';
  if (lower.includes('osx-arm64') && lower.endsWith('.tar.gz')) return 'osx-arm64-targz';
  if (lower.includes('osx-arm64') && lower.endsWith('.zip')) return 'osx-arm64-zip';
  if (lower.includes('linux-x64') && lower.endsWith('.tar.gz')) return 'linux-x64-targz';
  if (lower.includes('linux-x64') && lower.endsWith('.zip')) return 'linux-x64-zip';
  if (lower.includes('linux-arm64') && lower.endsWith('.tar.gz')) return 'linux-arm64-targz';
  if (lower.includes('linux-arm64') && lower.endsWith('.zip')) return 'linux-arm64-zip';
  if (lower.includes('android') && lower.endsWith('.apk')) return 'android-apk';
  return null;
}

function detectOsCard() {
  const platform = (navigator.userAgentData?.platform || navigator.platform || '').toLowerCase();
  const ua = (navigator.userAgent || '').toLowerCase();
  if (/android/.test(ua)) return { os: 'android', label: 'Android / TV (.apk)', assetKey: 'android-apk' };
  if (/win/.test(platform) || /windows/.test(ua)) return { os: 'windows', label: 'Windows x64 (.zip)', assetKey: 'win-x64-zip' };
  if (/mac/.test(platform) || /macintosh/.test(ua)) return { os: 'macos', label: 'macOS (.dmg)', assetKey: 'macos-dmg' };
  if (/linux/.test(platform) || /linux/.test(ua)) {
    const isArm = /aarch64|arm64/.test(ua);
    return isArm
      ? { os: 'linux-arm64', label: 'Linux ARM64 (.tar.gz)', assetKey: 'linux-arm64-targz' }
      : { os: 'linux', label: 'Linux x64 (.tar.gz)', assetKey: 'linux-x64-targz' };
  }
  return null;
}

function highlightRecommendedOs() {
  const detected = detectOsCard();
  if (!detected) return;

  const card = document.querySelector(`.download-card[data-os="${detected.os}"]`);
  if (card) {
    card.dataset.recommended = 'true';
    card.querySelector('.badge-recommended')?.classList.remove('hidden');
  }

  const shortcut = document.getElementById('hero-os-shortcut');
  const assetLink = document.querySelector(`a[data-asset-key="${detected.assetKey}"]`);
  if (shortcut && assetLink) {
    shortcut.textContent = '';
    shortcut.append('Atalho direto para seu sistema: ');
    const a = document.createElement('a');
    a.href = assetLink.href;
    a.textContent = `Baixar ${detected.label}`;
    shortcut.append(a);
    shortcut.classList.remove('hidden');
    shortcut.dataset.assetMirror = detected.assetKey;
  }
}

export function buildReleaseSnapshot(releases, now = Date.now()) {
  const totalDownloads = computeTotalDownloads(releases);
  const rawLatest = selectLatestRelease(releases);
  let latest = null;
  if (rawLatest) {
    const assets = [];
    if (Array.isArray(rawLatest.assets)) {
      for (const asset of rawLatest.assets) {
        if (classifyAssetKey(asset?.name) && asset?.browser_download_url) {
          assets.push({
            name: asset.name,
            size: asset.size,
            browser_download_url: asset.browser_download_url
          });
        }
      }
    }
    latest = {
      tag_name: typeof rawLatest.tag_name === 'string' ? rawLatest.tag_name.trim() : '',
      html_url: typeof rawLatest.html_url === 'string' ? rawLatest.html_url : '',
      assets
    };
  }
  return { fetchedAt: now, totalDownloads, latest };
}

export async function fetchAllReleases(fetchImpl = fetch, signal) {
  const all = [];
  let nextUrl = RELEASES_API;
  for (let page = 0; page < MAX_RELEASE_PAGES && nextUrl; page++) {
    const res = await fetchImpl(nextUrl, {
      signal,
      headers: { Accept: 'application/vnd.github+json' }
    });
    if (!res.ok) {
      return page === 0 ? null : all;
    }
    const batch = await res.json();
    if (!Array.isArray(batch)) {
      return page === 0 ? null : all;
    }
    if (batch.length === 0) break;
    all.push(...batch);
    nextUrl = parseNextLink(res.headers?.get?.('link'));
  }
  return all;
}

function readCachedSnapshot() {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(RELEASES_CACHE_KEY);
    if (!raw) return null;
    const cached = JSON.parse(raw);
    if (
      typeof cached?.totalDownloads === 'number' &&
      Number.isFinite(cached.totalDownloads) &&
      cached.totalDownloads >= 0 &&
      typeof cached?.fetchedAt === 'number' &&
      Number.isFinite(cached.fetchedAt)
    ) {
      return cached;
    }
  } catch {
    // localStorage indisponível ou conteúdo inválido.
  }
  return null;
}

function writeCachedSnapshot(snapshot) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(RELEASES_CACHE_KEY, JSON.stringify(snapshot));
  } catch {
    // Ignora falha de quota ou ambiente sem storage.
  }
}

function applyReleaseSnapshot(snapshot) {
  const total = snapshot.totalDownloads;
  const formattedTotal = formatDownloadCount(total);
  const labelText = formatDownloadLabel(total);

  for (const el of document.querySelectorAll('[data-total-downloads]')) {
    el.textContent = formattedTotal;
  }
  for (const el of document.querySelectorAll('[data-downloads-label]')) {
    el.textContent = labelText;
  }
  for (const el of document.querySelectorAll('[data-downloads-counter]')) {
    el.classList.remove('hidden');
  }

  const release = snapshot.latest;
  if (!release) return;

  const tag = typeof release.tag_name === 'string' ? release.tag_name.trim() : '';
  if (tag) {
    for (const el of document.querySelectorAll('[data-version-tag]')) {
      el.textContent = tag;
    }
  }
  if (release.html_url) {
    const notesLink = document.querySelector('[data-release-notes-link]');
    if (notesLink) notesLink.href = release.html_url;
  }

  const byKey = new Map();
  if (Array.isArray(release.assets)) {
    for (const asset of release.assets) {
      const key = classifyAssetKey(asset?.name);
      if (key && asset?.browser_download_url) byKey.set(key, asset);
    }
  }

  for (const [key, asset] of byKey) {
    const anchor = document.querySelector(`a[data-asset-key="${key}"]`);
    if (anchor) anchor.href = asset.browser_download_url;

    const sizeEl = document.querySelector(`[data-size-for="${key}"]`);
    if (sizeEl) sizeEl.textContent = formatBytes(asset.size);

    if (key === 'android-apk' && asset.name) {
      const cmd = `adb install ${asset.name}`;
      const adbCode = document.getElementById('adb-command');
      const adbBtn = document.getElementById('btn-copy-adb');
      if (adbCode) adbCode.textContent = cmd;
      if (adbBtn) adbBtn.dataset.copy = cmd;
    }
  }

  const mirror = document.querySelector('#hero-os-shortcut[data-asset-mirror]');
  if (mirror) {
    const key = mirror.dataset.assetMirror;
    const asset = byKey.get(key);
    const a = mirror.querySelector('a');
    if (asset && a) a.href = asset.browser_download_url;
  }
}

export async function hydrateReleases({ fetchImpl = fetch, now = Date.now() } = {}) {
  const cached = readCachedSnapshot();
  if (cached) {
    applyReleaseSnapshot(cached);
    if (now - cached.fetchedAt < RELEASES_CACHE_TTL_MS) {
      return cached;
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const releases = await fetchAllReleases(fetchImpl, controller.signal);
    clearTimeout(timer);
    if (Array.isArray(releases) && releases.length > 0) {
      const snapshot = buildReleaseSnapshot(releases, now);
      writeCachedSnapshot(snapshot);
      applyReleaseSnapshot(snapshot);
      return snapshot;
    }
  } catch {
    clearTimeout(timer);
    // Fallback estático permanece válido se offline ou rate-limited.
  }

  if (!cached) {
    for (const el of document.querySelectorAll('[data-downloads-counter]')) {
      el.classList.add('hidden');
    }
  }
  return cached;
}

/* Top-layer exit fallback for browsers without overlay + discrete display transitions */
let supportsDisplayTransition;
function canTransitionDisplay() {
  if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
  if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
    return false;
  }
  const probe = document.createElement('div');
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = 'none';
  supportsDisplayTransition = getComputedStyle(probe).display === 'block';
  probe.remove();
  return supportsDisplayTransition;
}

function supportsTopLayerExit() {
  return Boolean(window.CSS?.supports?.('overlay', 'auto') && canTransitionDisplay());
}

async function closeTopLayer(dialog) {
  if (!dialog.open) return;
  if (!supportsTopLayerExit()) {
    dialog.setAttribute('data-closing', '');
    const animations = dialog.getAnimations({ subtree: true });
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, 400))
      ]);
    }
    if (!dialog.hasAttribute('data-closing')) return;
    dialog.removeAttribute('data-closing');
  }
  dialog.close();
}

function initLightbox() {
  const dialog = document.getElementById('lightbox');
  const sourceWebp = document.getElementById('lightbox-source-webp');
  const img = document.getElementById('lightbox-img');
  const title = document.getElementById('lightbox-title');
  const caption = document.getElementById('lightbox-caption');
  const closeBtn = document.getElementById('lightbox-close');
  if (!dialog || !img || !sourceWebp || !title || !caption) return;

  for (const trigger of document.querySelectorAll('.shot-trigger')) {
    trigger.addEventListener('click', () => {
      const fullWebp = trigger.dataset.fullWebp || '';
      const fullPng = trigger.dataset.fullPng || '';
      const alt = trigger.dataset.alt || '';
      const cap = trigger.dataset.caption || '';

      sourceWebp.srcset = fullWebp;
      img.src = fullPng;
      img.alt = alt;
      caption.textContent = cap;
      title.textContent = trigger.dataset.title || (cap.includes('—') ? cap.split('—')[0].trim() : 'FluiStream — Captura de tela');
      dialog.removeAttribute('data-closing');
      dialog.showModal();
    });
  }

  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    closeTopLayer(dialog);
  });

  dialog.addEventListener('close', () => {
    dialog.removeAttribute('data-closing');
    dialog.returnValue = '';
  });

  if (closeBtn) {
    closeBtn.addEventListener('click', (event) => {
      event.preventDefault();
      closeTopLayer(dialog);
    });
  }

  // Fallback for browsers without <dialog closedby="any"> (e.g., Safari)
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const isOutside = (e) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = isOutside(e);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && isOutside(e)) closeTopLayer(dialog);
    });
  }
}

function initCopyButtons() {
  const live = document.getElementById('live-status');
  for (const btn of document.querySelectorAll('button[data-copy]')) {
    const original = btn.textContent;
    let resetTimer = null;
    btn.addEventListener('click', async () => {
      const text = btn.dataset.copy || '';
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = 'Copiado!';
        if (live) live.textContent = `Comando copiado: ${text}`;
      } catch {
        btn.textContent = 'Não foi possível copiar';
        if (live) live.textContent = 'Não foi possível copiar automaticamente. Selecione o texto do comando.';
      }
      clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        btn.textContent = original;
      }, 2200);
    });
  }
}

if (typeof document !== 'undefined') {
  highlightRecommendedOs();
  initLightbox();
  initCopyButtons();
  hydrateReleases();
}
