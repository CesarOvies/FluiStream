/**
 * FluiStream — Service Worker (Offline UI Cache & Auto-Update)
 */

const CACHE_NAME = 'fluistream-v2.2.0';
const ASSETS_TO_CACHE = [
  './',
  './index.html',
  './css/style.css',
  './favicon.ico',
  './js/localization.js',
  './js/m3u-parser.js',
  './js/epg-parser.js',
  './js/xtream-api.js',
  './js/storage.js',
  './js/avatars.js',
  './js/player.js',
  './js/network.js',
  './js/version.js',
  './js/app.js',
  './assets/logo.svg',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/apple-touch-icon.png',
  './assets/avatars/avatar-flame-blade.webp',
  './assets/avatars/avatar-cursed-sorcerer.webp',
  './assets/avatars/avatar-tech-armor.webp',
  './assets/avatars/avatar-storm-titan.webp',
  './assets/avatars/avatar-shadow-shinobi.webp',
  './assets/avatars/avatar-star-sentinel.webp',
  './assets/avatars/avatar-crimson-valkyrie.webp',
  './assets/avatars/avatar-frost-kitsune.webp',
  './assets/avatars/avatar-solar-brawler.webp',
  './assets/avatars/avatar-mecha-pilot.webp',
  './assets/avatars/avatar-arcane-witch.webp',
  './assets/avatars/avatar-phantom-rogue.webp',
  './assets/avatars/avatar-golden-lion.webp',
  './assets/avatars/avatar-arctic-wolf.webp',
  './assets/avatars/avatar-crimson-fox.webp',
  './assets/avatars/avatar-bamboo-panda.webp',
  './assets/avatars/avatar-midnight-cat.webp',
  './assets/avatars/avatar-loyal-dog.webp',
  './assets/avatars/avatar-night-owl.webp',
  './assets/avatars/avatar-polar-penguin.webp',
  './assets/avatars/avatar-happy-dino.webp',
  './assets/avatars/avatar-magic-unicorn.webp',
  './assets/avatars/avatar-emerald-dragon.webp',
  './assets/avatars/avatar-friendly-ghost.webp',
  './assets/avatars/avatar-cosmic-astronaut.webp',
  './assets/avatars/avatar-retro-robot.webp',
  './assets/avatars/avatar-space-alien.webp',
  './assets/avatars/avatar-cinema-buff.webp',
  './assets/avatars/avatar-popcorn-night.webp',
  './assets/avatars/avatar-pro-gamer.webp',
  './assets/avatars/avatar-music-vibe.webp',
  './assets/avatars/avatar-soccer-star.webp',
  './assets/avatars/avatar-urban-maya.webp',
  './assets/avatars/avatar-studio-leo.webp',
  './assets/avatars/avatar-pixel-hero.webp',
  './assets/avatars/avatar-pixel-explorer.webp',
  './manifest.webmanifest'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS_TO_CACHE))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.map((k) => (k !== CACHE_NAME ? caches.delete(k) : null)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  // Apenas interceptar requisições GET locais
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);

  // Não interferir com fluxos HLS/VOD de streaming ou chamadas de API externa
  if (url.pathname.endsWith('.m3u8') || url.pathname.endsWith('.ts') || url.pathname.endsWith('.mp4') || url.search.includes('username=') || url.origin !== self.location.origin) {
    return;
  }

  // Estratégia Network-First com fallback para Cache Storage:
  // Garante que o usuário receba imediatamente as atualizações e correções de bugs mais recentes,
  // mantendo a operação offline transparente caso a rede esteja indisponível.
  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200 && networkResponse.type === 'basic') {
          const responseToCache = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseToCache);
          });
        }
        return networkResponse;
      })
      .catch(() => caches.match(event.request))
  );
});

