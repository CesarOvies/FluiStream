/**
 * FluiStream — Catálogo de Avatares Embutidos para Perfis
 * Imagens locais WebP otimizadas (256x256, estilizadas e originais).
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
  { id: 'phantom-rogue', src: 'assets/avatars/avatar-phantom-rogue.webp', labelKey: 'avatarPhantomRogue' }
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
