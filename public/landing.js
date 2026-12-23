const REPO = 'CesarOvies/FluiStream';
const LATEST_API = `https://api.github.com/repos/${REPO}/releases/latest`;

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

async function hydrateLatestRelease() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(LATEST_API, {
      signal: controller.signal,
      headers: { Accept: 'application/vnd.github+json' }
    });
    clearTimeout(timer);
    if (!res.ok) return;

    const release = await res.json();
    const tag = typeof release?.tag_name === 'string' ? release.tag_name.trim() : '';
    if (tag) {
      for (const el of document.querySelectorAll('[data-version-tag]')) {
        el.textContent = tag;
      }
    }
    if (release?.html_url) {
      const notesLink = document.querySelector('[data-release-notes-link]');
      if (notesLink) notesLink.href = release.html_url;
    }

    const byKey = new Map();
    if (Array.isArray(release?.assets)) {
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
  } catch {
    clearTimeout(timer);
    // Fallback estático permanece válido se offline ou rate-limited.
  }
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

highlightRecommendedOs();
initLightbox();
initCopyButtons();
hydrateLatestRelease();
