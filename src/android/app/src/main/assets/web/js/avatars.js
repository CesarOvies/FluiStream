/**
 * FluiStream — Catálogo de Avatares Embutidos para Perfis
 * Imagens locais WebP otimizadas (256x256, sem copyright: originais + Fluent Emoji 3D MIT + DiceBear CC0 1.0).
 */

export const PROFILE_AVATARS = [
  { id: 'flame-blade', src: 'assets/avatars/avatar-flame-blade.webp', labelKey: 'avatarFlameBlade' },
  { id: 'cursed-sorcerer', src: 'assets/avatars/avatar-cursed-sorcerer.webp', labelKey: 'avatarCursedSorcerer' },
  { id: 'tech-armor', src: 'assets/avatars/avatar-tech-armor.webp', labelKey: 'avatarTechArmor' },
  { id: 'storm-titan', src: 'assets/avatars/avatar-storm-titan.webp', labelKey: 'avatarStormTitan' },
  { id: 'shadow-shinobi', src: 'assets/avatars/avatar-shadow-shinobi.webp', labelKey: 'avatarShadowShinobi' },
  { id: 'star-sentinel', src: 'assets/avatars/avatar-star-sentinel.webp', labelKey: 'avatarStarSentinel' },
  { id: 'crimson-valkyrie', src: 'assets/avatars/avatar-crimson-valkyrie.webp', labelKey: 'avatarCrimsonValkyrie' },
  { id: 'frost-kitsune', src: 'assets/avatars/avatar-frost-kitsune.webp', labelKey: 'avatarFrostKitsune' },
  { id: 'solar-brawler', src: 'assets/avatars/avatar-solar-brawler.webp', labelKey: 'avatarSolarBrawler' },
  { id: 'mecha-pilot', src: 'assets/avatars/avatar-mecha-pilot.webp', labelKey: 'avatarMechaPilot' },
  { id: 'arcane-witch', src: 'assets/avatars/avatar-arcane-witch.webp', labelKey: 'avatarArcaneWitch' },
  { id: 'phantom-rogue', src: 'assets/avatars/avatar-phantom-rogue.webp', labelKey: 'avatarPhantomRogue' },
  { id: 'golden-lion', src: 'assets/avatars/avatar-golden-lion.webp', labelKey: 'avatarGoldenLion' },
  { id: 'arctic-wolf', src: 'assets/avatars/avatar-arctic-wolf.webp', labelKey: 'avatarArcticWolf' },
  { id: 'crimson-fox', src: 'assets/avatars/avatar-crimson-fox.webp', labelKey: 'avatarCrimsonFox' },
  { id: 'bamboo-panda', src: 'assets/avatars/avatar-bamboo-panda.webp', labelKey: 'avatarBambooPanda' },
  { id: 'midnight-cat', src: 'assets/avatars/avatar-midnight-cat.webp', labelKey: 'avatarMidnightCat' },
  { id: 'loyal-dog', src: 'assets/avatars/avatar-loyal-dog.webp', labelKey: 'avatarLoyalDog' },
  { id: 'night-owl', src: 'assets/avatars/avatar-night-owl.webp', labelKey: 'avatarNightOwl' },
  { id: 'polar-penguin', src: 'assets/avatars/avatar-polar-penguin.webp', labelKey: 'avatarPolarPenguin' },
  { id: 'happy-dino', src: 'assets/avatars/avatar-happy-dino.webp', labelKey: 'avatarHappyDino' },
  { id: 'magic-unicorn', src: 'assets/avatars/avatar-magic-unicorn.webp', labelKey: 'avatarMagicUnicorn' },
  { id: 'emerald-dragon', src: 'assets/avatars/avatar-emerald-dragon.webp', labelKey: 'avatarEmeraldDragon' },
  { id: 'friendly-ghost', src: 'assets/avatars/avatar-friendly-ghost.webp', labelKey: 'avatarFriendlyGhost' },
  { id: 'cosmic-astronaut', src: 'assets/avatars/avatar-cosmic-astronaut.webp', labelKey: 'avatarCosmicAstronaut' },
  { id: 'retro-robot', src: 'assets/avatars/avatar-retro-robot.webp', labelKey: 'avatarRetroRobot' },
  { id: 'space-alien', src: 'assets/avatars/avatar-space-alien.webp', labelKey: 'avatarSpaceAlien' },
  { id: 'cinema-buff', src: 'assets/avatars/avatar-cinema-buff.webp', labelKey: 'avatarCinemaBuff' },
  { id: 'popcorn-night', src: 'assets/avatars/avatar-popcorn-night.webp', labelKey: 'avatarPopcornNight' },
  { id: 'pro-gamer', src: 'assets/avatars/avatar-pro-gamer.webp', labelKey: 'avatarProGamer' },
  { id: 'music-vibe', src: 'assets/avatars/avatar-music-vibe.webp', labelKey: 'avatarMusicVibe' },
  { id: 'soccer-star', src: 'assets/avatars/avatar-soccer-star.webp', labelKey: 'avatarSoccerStar' },
  { id: 'urban-maya', src: 'assets/avatars/avatar-urban-maya.webp', labelKey: 'avatarUrbanMaya' },
  { id: 'studio-leo', src: 'assets/avatars/avatar-studio-leo.webp', labelKey: 'avatarStudioLeo' },
  { id: 'pixel-hero', src: 'assets/avatars/avatar-pixel-hero.webp', labelKey: 'avatarPixelHero' },
  { id: 'pixel-explorer', src: 'assets/avatars/avatar-pixel-explorer.webp', labelKey: 'avatarPixelExplorer' }
];

/**
 * Resolve um avatar pelo ID ('flame-blade') ou caminho relativo ('assets/avatars/avatar-flame-blade.webp').
 */
export function getProfileAvatarById(idOrPath) {
  if (!idOrPath || typeof idOrPath !== 'string') return null;
  const val = idOrPath.trim();
  if (!val) return null;
  return PROFILE_AVATARS.find(a => a.id === val || a.src === val) || null;
}

/**
 * Retorna o caminho relativo seguro de um avatar embutido, ou string vazia se padrão/legado.
 */
export function resolveProfileAvatarSrc(avatarValue) {
  const entry = getProfileAvatarById(avatarValue);
  return entry ? entry.src : '';
}
