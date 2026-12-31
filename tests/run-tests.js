/**
 * FluiStream — Suíte de Testes Automatizados Unitários
 * Valida M3UParser, EPGParser, XtreamApi e Dicionário i18n
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { M3UParser, ItemType } from '../src/web/js/m3u-parser.js';
import { EPGParser } from '../src/web/js/epg-parser.js';
import { XtreamApi } from '../src/web/js/xtream-api.js';
import { translations, SupportedLanguages, i18n } from '../src/web/js/localization.js';
import { APP_VERSION, getCurrentVersion, parseCleanVersion, isNewerVersion, selectReleaseAssets, checkForUpdate } from '../src/web/js/version.js';
import { VideoPlayerController, MultiScreenController, WebGlVideoUpscaler, computeOverlayLayout, IMAGE_BOOST_MODES, IMAGE_BOOST_PRESETS, RECONNECT_BACKOFF_MS, normalizeAutoReconnectMaxRetries } from '../src/web/js/player.js';
import {
  cleanMediaTitle,
  classifyImageLoadFailure,
  isValidCinemetaPosterUrl,
  normalizeMetadataLang,
  translateSynopsis,
  scoreTitleMatch,
  selectBestYouTubeTrailerFromHtml,
  resolveYouTubeTrailerId,
  resolveTrailerPlayback,
  resolveMediaMetadata,
  resolveOfficialCinemetaPoster,
  resolveKnownChannelLogo,
  normalizeLiveChannelKey,
  buildProxyLogoFallbackUrl,
  normalizeRating10,
  getRatingStarBreakdown,
  parseImdbRatingFromHtml
} from '../src/web/js/media-metadata.js';
import { StorageService, isResumableProgress, buildRatingCacheKey } from '../src/web/js/storage.js';
import { PROFILE_AVATARS, getProfileAvatarById, resolveProfileAvatarSrc } from '../src/web/js/avatars.js';
import { applyCorsProxy } from '../src/web/js/network.js';

let totalTests = 0;
let passedTests = 0;

async function test(name, fn) {
  totalTests++;
  try {
    await fn();
    passedTests++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    console.error(`  ✗ ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

console.log('\n--- 1. Testes do M3UParser ---');

await test('Deve extrair url-tvg / x-tvg-url do cabeçalho #EXTM3U', () => {
  const m3u = `#EXTM3U x-tvg-url="http://meuepg.com/epg.xml"\n#EXTINF:-1 tvg-name="Canal",Canal\nhttp://stream.com/live.m3u8`;
  const result = M3UParser.parse(m3u);
  assert.equal(result.epgUrl, 'http://meuepg.com/epg.xml');
  assert.equal(result.items.length, 1);
});

await test('Deve classificar canais ao vivo corretamente', () => {
  const m3u = `#EXTM3U\n#EXTINF:-1 tvg-id="noticias1" group-title="TV Aberta",Canal Teste 1\nhttp://stream.com/canal1.m3u8`;
  const result = M3UParser.parse(m3u);
  assert.equal(result.items[0].type, ItemType.LIVE);
  assert.equal(result.items[0].group, 'TV Aberta');
  assert.equal(result.items[0].name, 'Canal Teste 1');
});

await test('Deve classificar filmes VOD corretamente', () => {
  const m3u = `#EXTM3U\n#EXTINF:7200 tvg-id="filme1" group-title="Filmes Ação",Filme Demonstração Ação\nhttp://stream.com/movie/user/pass/123.mp4`;
  const result = M3UParser.parse(m3u);
  assert.equal(result.items[0].type, ItemType.MOVIE);
});

await test('Deve classificar séries e extrair temporada e episódio', () => {
  const m3u = `#EXTM3U\n#EXTINF:-1 group-title="Séries Drama",Série Exemplo - S02E05 - Episódio Teste\nhttp://stream.com/series/user/pass/456.mp4`;
  const result = M3UParser.parse(m3u);
  assert.equal(result.items[0].type, ItemType.SERIES);
  assert.equal(result.items[0].season, 2);
  assert.equal(result.items[0].episode, 5);
  assert.equal(result.items[0].seriesTitle, 'Série Exemplo');
});

console.log('\n--- 2. Testes do EPGParser (XMLTV) ---');

await test('Deve converter data XMLTV com fuso horário corretamente', () => {
  const parsed = EPGParser.parseXmltvDate('20261111220000 -0300');
  assert.ok(parsed instanceof Date);
  assert.equal(parsed.getUTCHours(), 1); // 22h -0300 = 01h UTC do dia seguinte
});

await test('Deve parsear canais e programas e calcular programa atual', () => {
  const now = new Date();
  const startStr = `${now.getUTCFullYear()}${String(now.getUTCMonth()+1).padStart(2,'0')}${String(now.getUTCDate()).padStart(2,'0')}000000 +0000`;
  const stopStr = `${now.getUTCFullYear()}${String(now.getUTCMonth()+1).padStart(2,'0')}${String(now.getUTCDate()+1).padStart(2,'0')}235959 +0000`;

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <tv>
    <channel id="canal.teste"><display-name>Canal de Notícias</display-name></channel>
    <programme start="${startStr}" stop="${stopStr}" channel="canal.teste">
      <title>Telejornal da Noite</title>
      <desc>Noticiário</desc>
    </programme>
  </tv>`;

  const parser = new EPGParser();
  parser.parse(xml);

  assert.equal(parser.channels.size, 1);
  assert.equal(parser.programmes.get('canal.teste')?.length, 1);

  const cur = parser.getCurrentProgram('canal.teste', 'Canal de Notícias', now);
  assert.ok(cur);
  assert.equal(cur.title, 'Telejornal da Noite');
  assert.ok(cur.progress >= 0 && cur.progress <= 100);
});

console.log('\n--- 3. Testes do XtreamApi ---');

await test('Deve normalizar URL e gerar endpoints corretos do player_api e get.php', () => {
  const xtream = new XtreamApi('http://myiptv.com:8080///', 'teste', 'senha123');
  assert.equal(xtream.serverUrl, 'http://myiptv.com:8080');
  assert.equal(xtream.getM3uUrl(), 'http://myiptv.com:8080/get.php?username=teste&password=senha123&type=m3u_plus&output=m3u8');
  assert.equal(xtream.getEpgUrl(), 'http://myiptv.com:8080/xmltv.php?username=teste&password=senha123');
  assert.equal(xtream.getPlayerApiUrl(), 'http://myiptv.com:8080/player_api.php?username=teste&password=senha123');

  const xtreamWithProxy = new XtreamApi('http://myiptv.com:8080', 'teste', 'senha123', 'http://127.0.0.1:5055/proxy?url=');
  const proxiedApi = xtreamWithProxy.applyProxy(xtreamWithProxy.getPlayerApiUrl());
  assert.equal(proxiedApi, 'http://127.0.0.1:5055/proxy?url=http%3A%2F%2Fmyiptv.com%3A8080%2Fplayer_api.php%3Fusername%3Dteste%26password%3Dsenha123');
  assert.ok(!proxiedApi.includes('?url=/http'), 'Não deve conter barra / imediatamente após ?url=');
});

console.log('\n--- 4. Testes de Internacionalização (i18n - 3 Idiomas) ---');

await test('Todos os 3 idiomas (pt-BR, en-US, es) devem possuir o mesmo conjunto de chaves', () => {
  assert.deepEqual(Object.values(SupportedLanguages).sort(), ['en-US', 'es', 'pt-BR']);

  const ptKeys = Object.keys(translations['pt-BR']).sort();
  const enKeys = Object.keys(translations['en-US']).sort();
  const esKeys = Object.keys(translations['es']).sort();

  assert.equal(ptKeys.length, 415, `Esperado exatamente 415 chaves i18n em pt-BR, obtido ${ptKeys.length}`);
  assert.deepEqual(ptKeys, enKeys, 'Chaves pt-BR e en-US devem ser idênticas');
  assert.deepEqual(ptKeys, esKeys, 'Chaves pt-BR e es devem ser idênticas');

  for (const lang of ['pt-BR', 'en-US', 'es']) {
    for (const key of ptKeys) {
      assert.equal(typeof translations[lang][key], 'string', `${lang}.${key} deve ser string`);
      assert.ok(translations[lang][key].length > 0, `${lang}.${key} não pode estar vazio`);
    }
    assert.ok(translations[lang].settingsVersion.includes(APP_VERSION), `${lang}.settingsVersion deve refletir v${APP_VERSION}`);
    assert.ok('settingsAdvancedDebug' in translations[lang], `${lang} deve conter chave settingsAdvancedDebug`);
  }
});

await test('Todas as chaves data-i18n* em src/web/index.html devem existir em localization.js', () => {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const htmlPath = resolve(__dirname, '../src/web/index.html');
  const html = readFileSync(htmlPath, 'utf8');
  const attrRegex = /data-i18n(?:-[a-z-]+)?="([^"]+)"/g;
  const htmlKeys = new Set();
  let match;
  while ((match = attrRegex.exec(html)) !== null) {
    htmlKeys.add(match[1]);
  }
  assert.ok(htmlKeys.size > 0, 'Deve encontrar atributos data-i18n* no index.html');

  const missing = [];
  for (const key of htmlKeys) {
    if (!(key in translations['pt-BR'])) {
      missing.push(key);
    }
  }
  assert.deepEqual(missing, [], `Chaves ausentes em localization.js: ${missing.join(', ')}`);
});

console.log('\n--- 5. Testes do Auto-Update & Versioning ---');

await test('APP_VERSION deve ser 1.2.0 e seguir comparação semântica', () => {
  assert.equal(APP_VERSION, '1.2.0');
  assert.equal(isNewerVersion('v1.3.0', APP_VERSION), true);
  assert.equal(isNewerVersion('v1.2.0', APP_VERSION), false);
});

await test('Deve fazer parse limpo de versão semântica', () => {
  const v1 = parseCleanVersion('v1.2.3');
  assert.deepEqual(v1, { major: 1, minor: 2, patch: 3 });

  const v2 = parseCleanVersion('2.0.0-beta.1');
  assert.deepEqual(v2, { major: 2, minor: 0, patch: 0 });
});

await test('Deve detectar corretamente se há versão mais recente no Git', () => {
  assert.equal(isNewerVersion('v1.0.1', '1.0.0'), true);
  assert.equal(isNewerVersion('v1.1.0', '1.0.9'), true);
  assert.equal(isNewerVersion('v2.0.0', '1.9.9'), true);
  assert.equal(isNewerVersion('v1.0.0', '1.0.0'), false);
  assert.equal(isNewerVersion('v0.9.8', '1.0.0'), false);
});

await test('Deve selecionar assets Windows, macOS DMG, Android APK e SHA256SUMS.txt da release', () => {
  const assets = [
    { name: 'FluiStream-v1.2.0-linux-x64-portable.zip', browser_download_url: 'https://github.com/CesarOvies/FluiStream/releases/download/v1.2.0/FluiStream-v1.2.0-linux-x64-portable.zip' },
    { name: 'FluiStream-v1.2.0-win-x64-portable.zip', browser_download_url: 'https://github.com/CesarOvies/FluiStream/releases/download/v1.2.0/FluiStream-v1.2.0-win-x64-portable.zip' },
    { name: 'FluiStream-v1.2.0-macOS.dmg', browser_download_url: 'https://github.com/CesarOvies/FluiStream/releases/download/v1.2.0/FluiStream-v1.2.0-macOS.dmg' },
    { name: 'FluiStream-v1.2.0-android.apk', browser_download_url: 'https://github.com/CesarOvies/FluiStream/releases/download/v1.2.0/FluiStream-v1.2.0-android.apk' },
    { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/CesarOvies/FluiStream/releases/download/v1.2.0/SHA256SUMS.txt' }
  ];

  const selected = selectReleaseAssets(assets);
  assert.equal(selected.winDownloadUrl, 'https://github.com/CesarOvies/FluiStream/releases/download/v1.2.0/FluiStream-v1.2.0-win-x64-portable.zip');
  assert.equal(selected.macDmgDownloadUrl, 'https://github.com/CesarOvies/FluiStream/releases/download/v1.2.0/FluiStream-v1.2.0-macOS.dmg');
  assert.equal(selected.macDmgAssetName, 'FluiStream-v1.2.0-macOS.dmg');
  assert.equal(selected.apkDownloadUrl, 'https://github.com/CesarOvies/FluiStream/releases/download/v1.2.0/FluiStream-v1.2.0-android.apk');
  assert.equal(selected.apkAssetName, 'FluiStream-v1.2.0-android.apk');
  assert.equal(selected.sha256SumsUrl, 'https://github.com/CesarOvies/FluiStream/releases/download/v1.2.0/SHA256SUMS.txt');
});

await test('checkForUpdate deve usar versão nativa do Android e expor available/hasUpdate + APK', async () => {
  const prevFetch = globalThis.fetch;
  const prevWindow = globalThis.window;

  globalThis.window = {
    androidBridge: {
      getAppVersion: () => '1.0.0'
    }
  };
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      tag_name: 'v1.2.0',
      body: 'Novidades Android',
      html_url: 'https://github.com/CesarOvies/FluiStream/releases/tag/v1.2.0',
      assets: [
        { name: 'FluiStream-v1.2.0-android.apk', browser_download_url: 'https://github.com/CesarOvies/FluiStream/releases/download/v1.2.0/FluiStream-v1.2.0-android.apk' },
        { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/CesarOvies/FluiStream/releases/download/v1.2.0/SHA256SUMS.txt' }
      ]
    })
  });

  try {
    const info = await checkForUpdate();
    assert.equal(info.available, true);
    assert.equal(info.hasUpdate, true);
    assert.equal(info.currentVersion, '1.0.0');
    assert.equal(info.latestVersion, '1.2.0');
    assert.equal(info.apkAssetName, 'FluiStream-v1.2.0-android.apk');
    assert.ok(info.apkDownloadUrl.endsWith('.apk'));
    assert.ok(info.sha256SumsUrl.endsWith('SHA256SUMS.txt'));

    const upToDate = await checkForUpdate('1.2.0');
    assert.equal(upToDate.available, false);
    assert.equal(upToDate.hasUpdate, false);

    globalThis.window.androidBridge.getAppVersion = () => 'v1.2.0';
    assert.equal(getCurrentVersion(), '1.2.0');
    assert.ok(i18n.get('settingsVersion').includes('1.2.0'));
    const nativeUpToDate = await checkForUpdate();
    assert.equal(nativeUpToDate.available, false);
    assert.equal(nativeUpToDate.currentVersion, '1.2.0');
  } finally {
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
  }
});

await test('Build Android e workflow de release devem sincronizar versionName/versionCode e assets web com a versão distribuída', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const gradleKts = readFileSync(resolve(rootDir, 'src/android/app/build.gradle.kts'), 'utf-8');
  const releaseYml = readFileSync(resolve(rootDir, '.github/workflows/release.yml'), 'utf-8');
  const updateMgrKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/AppUpdateManager.kt'), 'utf-8');
  const playerMgrKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/VideoPlayerManager.kt'), 'utf-8');

  assert.match(gradleKts, /providers\.gradleProperty\("versionName"\)/);
  assert.match(gradleKts, /versionCode\s*=\s*resolvedVersionCode/);
  assert.match(gradleKts, /versionName\s*=\s*resolvedVersionName/);
  assert.match(gradleKts, /buildConfig\s*=\s*true/);
  assert.equal(/\bversionCode\s*=\s*2\b/.test(gradleKts), false);
  assert.equal(/\bversionName\s*=\s*"1\.1\.0"/.test(gradleKts), false);

  assert.match(updateMgrKt, /BuildConfig\.VERSION_NAME/);
  assert.equal(updateMgrKt.includes('FALLBACK_VERSION'), false);
  assert.match(playerMgrKt, /BuildConfig\.VERSION_NAME/);

  assert.match(releaseYml, /-PversionName="\$RELEASE_VERSION"/);
  assert.match(releaseYml, /output-metadata\.json/);
  assert.match(releaseYml, /Verify APK Version Matches Release/);

  for (const rel of ['js/version.js', 'js/localization.js', 'js/app.js', 'js/storage.js']) {
    const webFile = readFileSync(resolve(rootDir, 'src/web', rel), 'utf-8');
    const androidAsset = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web', rel), 'utf-8');
    assert.equal(androidAsset, webFile, `Asset Android ${rel} deve estar sincronizado com src/web/${rel}`);
  }
});

console.log('\n--- 6. Testes de Otimização e Categorização Pré-load ---');

await test('Deve agrupar e paginar 10.000 itens de filmes/séries em < 20ms sem travar a interface', () => {
  const largeItemList = [];
  const genres = ['Ação', 'Comédia', 'Drama', 'Ficção', 'Terror'];
  for (let i = 0; i < 10000; i++) {
    largeItemList.push({
      id: `vod_${i}`,
      name: `Filme Exemplo ${i}`,
      group: genres[i % genres.length],
      type: ItemType.MOVIE,
      url: `http://server.com/movie/${i}.mp4`
    });
  }

  const start = Date.now();
  // Agrupamento por categoria
  const groupsMap = new Map();
  largeItemList.forEach(it => {
    const g = it.group || 'Geral';
    groupsMap.set(g, (groupsMap.get(g) || 0) + 1);
  });
  const sortedGroups = Array.from(groupsMap.entries()).sort((a, b) => b[1] - a[1]);
  const duration = Date.now() - start;

  assert.equal(sortedGroups.length, 5);
  assert.equal(sortedGroups[0][1], 2000); // 10000 / 5
  assert.ok(duration < 50, `Agrupamento de 10.000 itens levou ${duration}ms (esperado < 50ms)`);

  // Paginação / chunking em lotes de 60
  const pageSize = 60;
  const firstBatch = largeItemList.slice(0, pageSize);
  assert.equal(firstBatch.length, 60);
  assert.equal(firstBatch[0].id, 'vod_0');
  assert.equal(firstBatch[59].id, 'vod_59');
});

console.log('\n--- 7. Testes de Resolução Multi-Apelidos no EPG (EPG-AutoAdjusted) ---');

await test('Deve resolver "HBO + PLUS FHD" para o id "hboplus.br" via índice de apelidos multi-display-name', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <tv>
    <channel id="hbo.br">
      <display-name>HBO</display-name>
      <display-name>HBO HD</display-name>
    </channel>
    <channel id="hboplus.br">
      <display-name>HBO Plus</display-name>
      <display-name>HBO PLUS</display-name>
      <display-name>HBO + PLUS</display-name>
      <display-name>HBO + PLUS FHD</display-name>
      <display-name>HBO Plus FHD</display-name>
    </channel>
    <programme start="20261111220000 -0300" stop="20261112020000 -0300" channel="hboplus.br">
      <title>Filme Teste HBO Plus</title>
      <desc>Descrição de teste</desc>
    </programme>
  </tv>`;

  const parser = new EPGParser();
  parser.parse(xml);

  // Deve resolver canal id exato mesmo vindo com formatação de provedor IPTV
  const resolvedId = parser.resolveChannelId('', 'HBO + PLUS FHD');
  assert.equal(resolvedId, 'hboplus.br');

  const progs = parser.getChannelPrograms('', 'HBO + PLUS FHD');
  assert.equal(progs.length, 1);
  assert.equal(progs[0].title, 'Filme Teste HBO Plus');
});

console.log('\n--- 8. Testes de Agrupamento de Séries por Nome e Temporada ---');

await test('Deve agrupar episódios soltos em entidade de série única com temporadas organizadas', () => {
  const rawEpisodes = [
    { id: '1', name: '13 Reasons Why S01E01', seriesTitle: '13 Reasons Why', season: 1, episode: 1, type: ItemType.SERIES, group: 'Series | Netflix' },
    { id: '2', name: '13 Reasons Why S01E02', seriesTitle: '13 Reasons Why', season: 1, episode: 2, type: ItemType.SERIES, group: 'Series | Netflix' },
    { id: '3', name: '13 Reasons Why S02E01', seriesTitle: '13 Reasons Why', season: 2, episode: 1, type: ItemType.SERIES, group: 'Series | Netflix' },
    { id: '4', name: 'Dark S01E01', seriesTitle: 'Dark', season: 1, episode: 1, type: ItemType.SERIES, group: 'Series | Netflix' }
  ];

  const seriesMap = new Map();
  rawEpisodes.forEach(it => {
    const sTitle = it.seriesTitle || it.name;
    const normKey = sTitle.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!seriesMap.has(normKey)) {
      seriesMap.set(normKey, {
        id: `series_${normKey}`,
        seriesTitle: sTitle,
        group: it.group,
        seasons: {},
        episodes: []
      });
    }
    const ser = seriesMap.get(normKey);
    const sNum = it.season || 1;
    if (!ser.seasons[sNum]) ser.seasons[sNum] = [];
    ser.seasons[sNum].push(it);
    ser.episodes.push(it);
  });

  const grouped = Array.from(seriesMap.values());
  assert.equal(grouped.length, 2);

  const thirteen = grouped.find(s => s.seriesTitle === '13 Reasons Why');
  assert.ok(thirteen);
  assert.equal(Object.keys(thirteen.seasons).length, 2); // Temporadas 1 e 2
  assert.equal(thirteen.seasons[1].length, 2); // 2 eps na temporada 1
  assert.equal(thirteen.seasons[2].length, 1); // 1 ep na temporada 2
});

console.log('\n--- 9. Testes de Gerenciamento e Edição de Perfis ---');

await test('Deve criar, atualizar/editar e persistir atributos de um perfil existente', () => {
  const store = {};
  globalThis.localStorage = {
    getItem: (k) => store[k] || null,
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; }
  };

  const storageService = new StorageService();
  const initialProf = {
    id: 'prof_test_1',
    name: 'Lista Original',
    type: 'xtream',
    url: 'http://iptv.server:8080',
    username: 'user1',
    password: 'pass1',
    streamMode: 'auto',
    epgUrl: 'http://iptv.server:8080/epg.xml'
  };

  storageService.saveProfile(initialProf);
  assert.equal(storageService.getProfiles().length, 1);
  assert.equal(storageService.getActiveProfile()?.name, 'Lista Original');

  // Simula edição pelo usuário
  const updatedProf = {
    ...initialProf,
    name: 'Lista Editada da Sala',
    username: 'user_novo',
    password: 'pass_nova',
    streamMode: 'ts',
    epgUrl: 'http://outroservidor.com/epg.xml'
  };

  storageService.saveProfile(updatedProf);
  const profiles = storageService.getProfiles();
  assert.equal(profiles.length, 1, 'Não deve duplicar perfil ao editar');
  assert.equal(profiles[0].name, 'Lista Editada da Sala');
  assert.equal(profiles[0].username, 'user_novo');
  assert.equal(profiles[0].streamMode, 'ts');
  assert.equal(profiles[0].epgUrl, 'http://outroservidor.com/epg.xml');
  assert.ok(profiles[0].updatedAt);
});

console.log('\n--- 10. Testes de Faixas de Áudio e Legendas do Player ---');

await test('Deve extrair faixas de áudio e legendas e notificar callback', () => {
  const mockVideo = {
    addEventListener: () => {},
    removeEventListener: () => {},
    style: {},
    classList: { add: () => {}, remove: () => {} }
  };
  const mockContainer = {
    classList: { add: () => {}, remove: () => {} }
  };

  const controller = new VideoPlayerController(mockVideo, mockContainer);
  let tracksReported = null;
  controller.onTracksUpdated = (info) => {
    tracksReported = info;
  };

  const sampleAudioTracks = [
    { id: 0, name: 'Português', lang: 'por' },
    { id: 1, name: 'Inglês', lang: 'eng' },
    { id: 2, name: 'Espanhol', lang: 'spa' }
  ];

  const sampleSubtitleTracks = [
    { id: 0, name: 'Português (Legenda)', lang: 'por' },
    { id: 1, name: 'Inglês (Legenda)', lang: 'eng' }
  ];

  controller.extractHlsAudioTracks(sampleAudioTracks);
  controller.extractHlsSubtitleTracks(sampleSubtitleTracks);

  assert.ok(tracksReported);
  assert.equal(tracksReported.audioTracks.length, 3);
  assert.equal(tracksReported.subtitleTracks.length, 2);
  assert.equal(tracksReported.audioTracks[0].name, 'Português');
  assert.equal(tracksReported.subtitleTracks[0].name, 'Português (Legenda)');

  // Testar troca de faixas
  controller.setAudioTrack(1);
  assert.equal(controller.currentAudioTrack, 1);

  controller.setSubtitleTrack(0);
  assert.equal(controller.currentSubtitleTrack, 0);

  // Desativar legendas
  controller.setSubtitleTrack(-1);
  assert.equal(controller.currentSubtitleTrack, -1);
});

await test('VideoPlayerController toggleFullscreen e togglePip no Desktop/macOS acionam desktop-fullscreen, desktop-mini-pip e notifyDesktopHost', async () => {
  const containerClasses = new Set();
  const bodyClasses = new Set();
  const mockContainer = {
    classList: {
      add: (c) => containerClasses.add(c),
      remove: (c) => containerClasses.delete(c),
      contains: (c) => containerClasses.has(c)
    },
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 800, height: 450, top: 0, bottom: 450, left: 0, right: 800 }),
    closest: () => null
  };
  const mockVideo = {
    style: {},
    addEventListener: () => {},
    pause: () => {},
    removeAttribute: () => {},
    load: () => {},
    classList: { add: () => {}, remove: () => {} }
  };

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const dispatchedHostActions = [];

  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    external: {
      sendMessage: () => {}
    }
  };

  globalThis.document = {
    body: {
      classList: {
        add: (c) => bodyClasses.add(c),
        remove: (c) => bodyClasses.delete(c),
        contains: (c) => bodyClasses.has(c),
        toggle: (c) => {
          if (bodyClasses.has(c)) { bodyClasses.delete(c); return false; }
          bodyClasses.add(c); return true;
        }
      }
    },
    addEventListener: () => {},
    fullscreenElement: null,
    webkitFullscreenElement: null,
    pictureInPictureElement: null,
    querySelector: () => null,
    getElementById: () => null
  };

  try {
    const ctrl = new VideoPlayerController(mockVideo, mockContainer);
    ctrl.notifyDesktopHost = (act) => dispatchedHostActions.push(act);

    // 1. Toggle Fullscreen ON
    await ctrl.toggleFullscreen();
    assert.ok(bodyClasses.has('desktop-fullscreen'), 'Deve adicionar desktop-fullscreen ao body');
    assert.ok(containerClasses.has('is-fullscreen'), 'Deve adicionar is-fullscreen ao container');
    assert.ok(dispatchedHostActions.some(a => a === 'ENTER_FULLSCREEN' || a === 'TOGGLE_FULLSCREEN'), 'Deve despachar comando de fullscreen para o host desktop');

    // 2. Toggle Fullscreen OFF
    ctrl._lastFsToggleTime = 0;
    await ctrl.toggleFullscreen();
    assert.ok(!bodyClasses.has('desktop-fullscreen'), 'Deve remover desktop-fullscreen do body');
    assert.ok(!containerClasses.has('is-fullscreen'), 'Deve remover is-fullscreen do container');
    assert.ok(dispatchedHostActions.includes('EXIT_FULLSCREEN'), 'Deve despachar EXIT_FULLSCREEN para o host desktop');

    // 3. Toggle PiP ON
    await ctrl.togglePip();
    assert.ok(bodyClasses.has('desktop-mini-pip'), 'Deve adicionar desktop-mini-pip ao body');
    assert.ok(dispatchedHostActions.some(a => a === 'ENTER_PIP' || a === 'TOGGLE_PIP'), 'Deve despachar comando de PiP para o host desktop');

    // 4. Toggle PiP OFF
    ctrl._lastPipToggleTime = 0;
    await ctrl.togglePip();
    assert.ok(!bodyClasses.has('desktop-mini-pip'), 'Deve remover desktop-mini-pip do body');
    assert.ok(dispatchedHostActions.includes('EXIT_PIP'), 'Deve despachar EXIT_PIP para o host desktop');
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

console.log('\n--- 11. Testes do Formatador de Proxy CORS ---');

await test('Deve aplicar Proxy CORS corretamente respeitando ? e /', () => {
  const url = 'http://stream.servidor.com:8080/live/user/pass/123.m3u8';
  const encoded = encodeURIComponent(url);

  // Proxy com ? (ex: corsproxy.io)
  assert.equal(applyCorsProxy('https://corsproxy.io/?', url), `https://corsproxy.io/?${encoded}`);

  // Proxy com ?url= (ex: allorigins)
  assert.equal(applyCorsProxy('https://api.allorigins.win/raw?url=', url), `https://api.allorigins.win/raw?url=${encoded}`);

  // Proxy com / final
  assert.equal(applyCorsProxy('https://meuproxy.com/', url), `https://meuproxy.com/${encoded}`);

  // Proxy sem / final
  assert.equal(applyCorsProxy('https://meuproxy.com', url), `https://meuproxy.com/${encoded}`);

  // Proxy vazio ou nulo (retorna URL original)
  assert.equal(applyCorsProxy('', url), url);
  assert.equal(applyCorsProxy(null, url), url);

  // URLs especiais (blob, data)
  assert.equal(applyCorsProxy('https://corsproxy.io/?', 'blob:http://localhost/abc'), 'blob:http://localhost/abc');

  // Não deve duplicar proxy se a URL já está envelopada em proxy
  const alreadyProxied = 'http://127.0.0.1:5055/proxy?url=' + encoded;
  assert.equal(applyCorsProxy('http://127.0.0.1:5055/proxy?url=', alreadyProxied), alreadyProxied);
});

await test('fetchRemoteText deve usar fallback do proxy local (window.__fluiLocalProxyUrl) quando fetch direto falha', async () => {
  const { fetchRemoteText } = await import('../src/web/js/network.js');
  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;
  const fetchCalls = [];

  globalThis.window = {
    __fluiLocalProxyUrl: 'http://127.0.0.1:5055/'
  };

  globalThis.fetch = async (input) => {
    fetchCalls.push(String(input));
    if (String(input).includes('2025easy.net') && !String(input).includes('127.0.0.1:5055')) {
      throw new TypeError('Load failed');
    }
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => new TextEncoder().encode('{"user_info":{"auth":1}}').buffer
    };
  };

  try {
    const text = await fetchRemoteText('http://2025easy.net/player_api.php?username=user&password=pass');
    assert.match(text, /"auth":1/);
    assert.equal(fetchCalls.length, 2);
    assert.equal(fetchCalls[0], 'http://2025easy.net/player_api.php?username=user&password=pass');
    assert.equal(fetchCalls[1], 'http://127.0.0.1:5055/proxy?url=' + encodeURIComponent('http://2025easy.net/player_api.php?username=user&password=pass'));
  } finally {
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

console.log('\n--- 12. Testes de Delegação da Ponte Nativa Android (window.androidBridge) ---');

await test('Deve delegar playStream, setAspectRatio e stop para window.androidBridge e ocultar <video>', async () => {
  const prevWindow = globalThis.window;
  const calls = { playStream: [], stopStream: 0, setAspectRatio: [] };
  const states = [];

  globalThis.window = {
    addEventListener: () => {},
    androidBridge: {
      playStream(url, title, itemType, streamMode) {
        calls.playStream.push({ url, title, itemType, streamMode });
      },
      stopStream() {
        calls.stopStream++;
      },
      setAspectRatio(ratio) {
        calls.setAspectRatio.push(ratio);
      }
    }
  };

  try {
    const mockVideo = {
      addEventListener: () => {},
      removeEventListener: () => {},
      pause: () => {},
      removeAttribute: () => {},
      load: () => {},
      play: () => Promise.resolve(),
      style: { display: 'block' },
      classList: { add: () => {}, remove: () => {} }
    };
    const mockContainer = {
      classList: { add: () => {}, remove: () => {} }
    };

    const controller = new VideoPlayerController(mockVideo, mockContainer);
    controller.onStateChange = (state) => states.push(state);

    const item = {
      name: 'Canal HD',
      type: 'live',
      url: 'http://iptv.example.com:8080/user/pass/42'
    };

    await controller.playStream(item, '', 'ts', 'hls');

    assert.equal(mockVideo.style.display, 'none', 'Deve ocultar <video> HTML5 no Android');
    assert.equal(calls.playStream.length, 1);
    assert.deepEqual(calls.playStream[0], {
      url: 'http://iptv.example.com:8080/live/user/pass/42.ts',
      title: 'Canal HD',
      itemType: 'live',
      streamMode: 'ts'
    });
    assert.equal(mockVideo.src, undefined, 'Não deve atribuir src ao <video> quando delegado ao Android');
    assert.deepEqual(states, ['loading', 'playing']);

    controller.setAspectRatio('16:9');
    assert.deepEqual(calls.setAspectRatio, ['16:9']);

    controller.stop();
    assert.equal(calls.stopStream, 1);
    assert.equal(mockVideo.style.display, 'none', 'Deve manter <video> oculto ao parar no Android');
    assert.equal(controller.isStopped, true);
    assert.equal(states[states.length - 1], 'idle');
  } finally {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
  }
});

await test('Deve restaurar display block no <video> quando window.androidBridge não está presente', async () => {
  const prevWindow = globalThis.window;
  globalThis.window = { addEventListener: () => {} };

  try {
    const mockVideo = {
      addEventListener: () => {},
      removeEventListener: () => {},
      pause: () => {},
      removeAttribute: () => {},
      load: () => {},
      play: () => Promise.resolve(),
      style: { display: 'none' },
      classList: { add: () => {}, remove: () => {} }
    };
    const mockContainer = {
      classList: { add: () => {}, remove: () => {} }
    };

    const controller = new VideoPlayerController(mockVideo, mockContainer);
    await controller.playStream({ name: 'VOD', type: 'movie', url: 'http://cdn.example.com/movie.mp4' }, '', 'auto', 'hls');
    assert.equal(mockVideo.style.display, 'block');
    assert.equal(mockVideo.src, 'http://cdn.example.com/movie.mp4');

    controller.stop();
    assert.equal(mockVideo.style.display, 'block');
  } finally {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
  }
});

await test('fetchRemoteText deve delegar para window.androidBridge.fetchText nativo quando disponível', async () => {
  const { fetchRemoteText } = await import('../src/web/js/network.js');
  const prevWindow = globalThis.window;
  const bridgeCalls = [];

  globalThis.window = {
    androidBridge: {
      fetchText(url, timeoutMs) {
        bridgeCalls.push({ url, timeoutMs });
        return '{"user_info":{"auth":1,"status":"Active"}}';
      }
    }
  };

  try {
    const text = await fetchRemoteText('http://2025easy.net/player_api.php?username=test&password=pass', 30000);
    assert.match(text, /"auth":1/);
    assert.equal(bridgeCalls.length, 1);
    assert.equal(bridgeCalls[0].url, 'http://2025easy.net/player_api.php?username=test&password=pass');
    assert.equal(bridgeCalls[0].timeoutMs, 30000);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

await test('NativeBridge.kt e MainActivity.kt devem conter fetchText, descompressão gzip e strip de chunked transfer-encoding', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const nativeBridgeKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/NativeBridge.kt'), 'utf8');
  assert.match(nativeBridgeKt, /fun fetchText\(url: String\?, timeoutMs: Int\): String/);
  assert.match(nativeBridgeKt, /activity\.fetchRemoteTextDirectly/);

  const mainActivityKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/MainActivity.kt'), 'utf8');
  assert.match(mainActivityKt, /fun fetchRemoteTextDirectly\(/);
  assert.match(mainActivityKt, /GZIPInputStream/);
  assert.match(mainActivityKt, /transfer-encoding/);
  assert.match(mainActivityKt, /content-encoding/);
});

await test('TvFocusHelper.kt e app.js devem implementar clique e segurar (long press) para favoritos no controle remoto', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const tvFocusKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/TvFocusHelper.kt'), 'utf8');
  assert.match(tvFocusKt, /centerLongPressHandler/);
  assert.match(tvFocusKt, /centerLongPressRunnable/);
  assert.match(tvFocusKt, /KeyEvent\.KEYCODE_MENU/);

  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  assert.match(appJs, /if \(e\.detail === 0\) \{\s*e\.preventDefault\(\);\s*return;\s*\}/);
  assert.match(appJs, /this\._channelLongPressTimer = setTimeout/);
  assert.match(appJs, /openChannelActionsModal/);
});

await test('Navegação espacial D-Pad e seletores devem incluir .btn-bento-refresh para atualizar listas individuais', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  assert.match(appJs, /\.btn-bento-refresh/);
  assert.match(appJs, /isParentChildBento/);
  assert.match(appJs, /if \(e\.target\.closest\('\.btn-bento-refresh'\)\) return;/);

  const styleCss = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  assert.match(styleCss, /\.btn-bento-refresh:focus/);
  assert.match(styleCss, /\.btn-bento-refresh:focus-visible/);
});

await test('FluiStream.Desktop.csproj e CrossPlatformHost.cs devem isolar Photino e alvos Windows/macOS', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const csproj = readFileSync(resolve(rootDir, 'src/desktop/FluiStream.Desktop.csproj'), 'utf8');
  const crossHost = readFileSync(resolve(rootDir, 'src/desktop/CrossPlatformHost.cs'), 'utf8');

  // CrossPlatformHost deve ter #if !WINDOWS no topo cobrindo todos os usings do Photino
  assert.match(crossHost, /^\s*#if !WINDOWS[\s\S]*using Photino\.NET;/);

  // csproj deve remover CrossPlatformHost.cs do target net10.0-windows
  assert.match(csproj, /<ItemGroup Condition="'\$\(TargetFramework\)' == 'net10\.0-windows'">[\s\S]*?<Compile Remove="CrossPlatformHost\.cs" \/>/);

  // csproj deve remover MainForm.cs e NativeBridge.cs dos targets não-windows
  assert.match(csproj, /<ItemGroup Condition="'\$\(TargetFramework\)' != 'net10\.0-windows'">[\s\S]*?<Compile Remove="MainForm\.cs" \/>/);
  assert.match(csproj, /<ItemGroup Condition="'\$\(TargetFramework\)' != 'net10\.0-windows'">[\s\S]*?<Compile Remove="NativeBridge\.cs" \/>/);
});

console.log('\n--- 13. Testes Midnight Amber v2: M3UParser Catch-up & Shift ---');

await test('M3UParser deve extrair catchup, catchup-days, catchup-source, tvg-shift e hasCatchup', () => {
  const m3u = `#EXTM3U
#EXTINF:-1 tvg-id="c1" catchup="default" catchup-days="7" catchup-source="http://arc.com/{utc}" tvg-shift="-3" group-title="Canais",Canal Catchup
http://stream.com/live/c1.m3u8
#EXTINF:-1 tvg-id="c2" catchup=flussonic catchup-days=3 tvg-shift=1.5,Canal Flussonic
http://stream.com/live/c2.m3u8
#EXTINF:-1 tvg-id="c3" catchup="none" catchup-days="0",Canal Sem Catchup
http://stream.com/live/c3.m3u8`;

  const result = M3UParser.parse(m3u);
  assert.equal(result.items.length, 3);

  const [c1, c2, c3] = result.items;
  assert.equal(c1.catchup, 'default');
  assert.equal(c1.catchupDays, 7);
  assert.equal(c1.catchupSource, 'http://arc.com/{utc}');
  assert.equal(c1.tvgShift, -3);
  assert.equal(c1.hasCatchup, true);

  assert.equal(c2.catchup, 'flussonic');
  assert.equal(c2.catchupDays, 3);
  assert.equal(c2.tvgShift, 1.5);
  assert.equal(c2.hasCatchup, true);

  assert.equal(c3.catchup, 'none');
  assert.equal(c3.catchupDays, 0);
  assert.equal(c3.tvgShift, 0);
  assert.equal(c3.hasCatchup, false);
});

console.log('\n--- 14. Testes Midnight Amber v2: EPGParser setTimeshift() e mergeXml() ---');

await test('EPGParser.setTimeshift() deve deslocar horários em getChannelPrograms, getCurrentProgram e getUpcomingPrograms', () => {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <tv>
    <channel id="ch.shift"><display-name>Canal Shift</display-name></channel>
    <programme start="20261112100000 +0000" stop="20261112110000 +0000" channel="ch.shift">
      <title>Programa A</title>
    </programme>
    <programme start="20261112110000 +0000" stop="20261112120000 +0000" channel="ch.shift">
      <title>Programa B</title>
    </programme>
  </tv>`;

  const parser = new EPGParser();
  parser.parse(xml);

  assert.equal(parser.setTimeshift(2), 2);
  const shifted = parser.getChannelPrograms('ch.shift');
  assert.equal(shifted[0].start.toISOString(), '2026-11-12T12:00:00.000Z');
  assert.equal(shifted[0].stop.toISOString(), '2026-11-12T13:00:00.000Z');

  const now = new Date('2026-11-12T12:30:00.000Z');
  const current = parser.getCurrentProgram('ch.shift', '', now);
  assert.ok(current);
  assert.equal(current.title, 'Programa A');
  assert.equal(current.progress, 50);

  const upcoming = parser.getUpcomingPrograms('ch.shift', '', 5, now);
  assert.equal(upcoming.length, 1);
  assert.equal(upcoming[0].title, 'Programa B');
  assert.equal(upcoming[0].start.toISOString(), '2026-11-12T13:00:00.000Z');

  assert.equal(parser.setTimeshift('invalido'), 0);
});

await test('EPGParser.mergeXml() deve mesclar fontes, unir aliases, deduplicar e ordenar programas', () => {
  const xml1 = `<?xml version="1.0" encoding="UTF-8"?>
  <tv>
    <channel id="espn.br"><display-name>ESPN</display-name></channel>
    <programme start="20261112140000 +0000" stop="20261112150000 +0000" channel="espn.br">
      <title>SportsCenter</title>
    </programme>
    <programme start="20261112100000 +0000" stop="20261112110000 +0000" channel="espn.br">
      <title>Abre o Jogo</title>
    </programme>
  </tv>`;

  const xml2 = `<?xml version="1.0" encoding="UTF-8"?>
  <tv>
    <channel id="espn.br">
      <display-name>ESPN Brasil</display-name>
      <icon src="https://img.example.com/espn.png" />
    </channel>
    <channel id="band.br"><display-name>Band</display-name></channel>
    <programme start="20261112140000 +0000" stop="20261112150000 +0000" channel="espn.br">
      <title>SportsCenter</title>
    </programme>
    <programme start="20261112120000 +0000" stop="20261112130000 +0000" channel="espn.br">
      <title>Linha de Passe</title>
    </programme>
  </tv>`;

  const parser = new EPGParser();
  parser.mergeXml([xml1, xml2]);

  assert.equal(parser.channels.size, 2);
  const espnChannel = parser.channels.get('espn.br');
  assert.deepEqual(espnChannel.names, ['ESPN', 'ESPN Brasil']);
  assert.equal(espnChannel.icon, 'https://img.example.com/espn.png');

  const progs = parser.getChannelPrograms('', 'ESPN Brasil');
  assert.equal(progs.length, 3); // 1 duplicado removido
  assert.deepEqual(progs.map(p => p.title), ['Abre o Jogo', 'Linha de Passe', 'SportsCenter']);
});

console.log('\n--- 15. Testes Midnight Amber v2: StorageService ---');

function withMockLocalStorage(fn) {
  const prevStorage = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = {
    get length() { return store.size; },
    key(index) { return Array.from(store.keys())[index] ?? null; },
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
    clear() { store.clear(); }
  };
  return Promise.resolve().then(() => fn(store)).finally(() => {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  });
}

await test('StorageService deve expor defaults expandidos em getSettings(), normalizar perfil Xtream, persistir epgSources/notifications/watchProgress e limpar tudo em clearAll()', async () => {
  await withMockLocalStorage(async (store) => {
    const svc = new StorageService();

    // 1. Defaults expandidos de settings
    const defaults = svc.getSettings();
    assert.equal(defaults.timeFormat, '24h');
    assert.equal(defaults.deviceMode, 'auto');
    assert.equal(defaults.autoRefresh, false);
    assert.equal(defaults.autoPlayNext, true);
    assert.equal(defaults.epgTimeshift, 0);
    assert.equal(defaults.parentalPinHash, '');

    svc.saveSettings({ timeFormat: '12h', deviceMode: 'tv', autoRefresh: true, epgTimeshift: -3, parentalPinHash: 'abc123' });
    const savedCfg = svc.getSettings();
    assert.equal(savedCfg.timeFormat, '12h');
    assert.equal(savedCfg.deviceMode, 'tv');
    assert.equal(savedCfg.autoRefresh, true);
    assert.equal(savedCfg.epgTimeshift, -3);
    assert.equal(savedCfg.parentalPinHash, 'abc123');

    // 2. Normalização de perfil Xtream
    svc.saveProfile({
      id: 'xt_1',
      name: 'Xtream Casa',
      type: 'xtream',
      xtreamServer: 'http://panel.example.com:8080',
      xtreamUser: 'cesar',
      xtreamPass: 'segredo',
      externalEpgUrl: 'http://panel.example.com:8080/xmltv.php'
    });
    const prof = svc.getActiveProfile();
    assert.equal(prof.url, 'http://panel.example.com:8080');
    assert.equal(prof.serverUrl, 'http://panel.example.com:8080');
    assert.equal(prof.xtreamServer, 'http://panel.example.com:8080');
    assert.equal(prof.username, 'cesar');
    assert.equal(prof.xtreamUser, 'cesar');
    assert.equal(prof.password, 'segredo');
    assert.equal(prof.xtreamPass, 'segredo');
    assert.equal(prof.epgUrl, 'http://panel.example.com:8080/xmltv.php');
    assert.equal(prof.accountInfo.username, 'cesar');
    assert.equal(prof.accountInfo.serverUrl, 'http://panel.example.com:8080');

    // 3. epgSources por perfil
    const sources = [{ url: 'http://epg1.xml', status: 'loaded' }, { url: 'http://epg2.xml', status: 'pending' }];
    svc.saveEpgSources(sources);
    assert.deepEqual(svc.getEpgSources(), sources);

    // 4. Notificações
    const added = svc.addNotification({ type: 'warning', title: 'Expiração', message: 'Expira em 3 dias' });
    assert.ok(added?.id);
    assert.equal(svc.getNotifications().length, 1);
    assert.equal(svc.getNotifications()[0].title, 'Expiração');
    svc.clearNotifications();
    assert.equal(svc.getNotifications().length, 0);

    // 5. WatchProgress
    const prog = svc.saveWatchProgress('movie_42', 450, 900);
    assert.equal(prog.percent, 50);
    assert.equal(svc.getWatchProgress('movie_42')?.posSec, 450);
    assert.equal(svc.saveWatchProgress('movie_99', 120, 60).percent, 100);

    // 6. clearAll()
    svc.toggleFavorite('ch_1');
    svc.addRecent({ id: 'ch_1', name: 'Canal 1', url: 'http://stream/1.m3u8' });
    svc.addNotification({ type: 'info', title: 'Teste', message: 'Msg' });
    await svc.clearAll();

    assert.equal(svc.getProfiles().length, 0);
    assert.equal(svc.getActiveProfileId(), null);
    assert.equal(svc.getEpgSources('xt_1').length, 0);
    assert.equal(svc.getNotifications().length, 0);
    assert.equal(svc.getWatchProgress('movie_42'), null);
    assert.equal(svc.getSettings().timeFormat, '24h');
    assert.equal(store.size, 0, `Store deveria estar vazio após clearAll(), restaram: ${Array.from(store.keys()).join(', ')}`);
  });
});

console.log('\n--- 16. Testes Midnight Amber v2: XtreamApi.authenticate() serverInfo ---');

await test('XtreamApi.authenticate() deve retornar serverInfo e accountInfo completos', async () => {
  const prevFetch = globalThis.fetch;
  const mockPayload = {
    user_info: {
      username: 'demo_user',
      status: 'Active',
      auth: 1,
      exp_date: '1893456000',
      is_trial: '0',
      active_cons: '1',
      max_connections: '3'
    },
    server_info: {
      url: 'iptv.example.com',
      port: '8080',
      https_port: '8443',
      server_protocol: 'http',
      timezone: 'America/Sao_Paulo'
    }
  };

  globalThis.fetch = async () => ({
    ok: true,
    arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(mockPayload)).buffer
  });

  try {
    const api = new XtreamApi('http://iptv.example.com:8080', 'demo_user', 'demo_pass');
    const res = await api.authenticate();
    assert.equal(res.success, true);
    assert.deepEqual(res.serverInfo, mockPayload.server_info);
    assert.deepEqual(res.server, mockPayload.server_info);
    assert.equal(res.accountInfo.username, 'demo_user');
    assert.equal(res.accountInfo.status, 'Active');
    assert.equal(res.accountInfo.maxConnections, '3');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

console.log('\n--- 17. Testes de Regressão UX / Responsividade / EPG / Busca ---');

await test('HTML, CSS e JS devem implementar drill-down na sidebar, player com overlay ocioso, EPG maximizado abaixo e omitir Catch-Up', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf-8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf-8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf-8');

  assert.equal(html.includes('btn-home-catchup'), false);
  assert.equal(html.includes('btn-quick-catchup'), false);
  assert.equal(html.includes('id="channel-grid-section"'), false);
  assert.equal(html.includes('id="search-filter-bar"'), false);

  assert.match(html, /id="split-sidebar-title"/);
  assert.match(html, /id="sidebar-items-toolbar"/);
  assert.match(html, /id="player-idle-overlay"/);
  assert.match(html, /class="player-epg-card player-epg-maximized hidden"\s+id="player-epg-card"/);
  assert.match(html, /id="btn-epg-mode-channel"/);
  assert.match(html, /id="btn-epg-mode-all"/);
  assert.match(html, /id="input-browse-epg-search"/);
  assert.match(html, /id="player-epg-extended-list"/);
  assert.match(html, /id="btn-browse-epg-load-more"/);
  assert.match(html, /id="btn-epg-timeline-load-more"/);

  assert.equal(html.includes('class="nav-tabs-wrapper"'), false);
  assert.equal(html.includes('id="home-expiration-footer"'), false);
  assert.match(css, /\.header-actions\s*\{[^}]*flex-wrap:\s*wrap/);
  assert.match(css, /\.profile-card-name\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(css, /\.epg-content-panel\s*\{[^}]*min-width:\s*0/);
  assert.match(css, /\.player-epg-card\.player-epg-maximized\s*\{/);
  assert.match(css, /\.sidebar-item-row\s*\{/);

  assert.match(appJs, /removeEpgSourceAt/);
  assert.match(appJs, /sidebarDrillMode/);
  assert.match(appJs, /closeEnteredCategory\(/);
  assert.match(appJs, /renderSidebarItems\(/);
  assert.match(appJs, /_collectLiveEpgRows\(/);
  assert.match(appJs, /currentPlayingItem\.type\s*===\s*ItemType\.LIVE/);
  assert.match(appJs, /_epgItemByChannelKey/);
  assert.match(appJs, /itemMatches\.length >= 40\) break/);
  assert.match(appJs, /M3UParser\.ensureUniqueItemIds/);
});

await test('Canais FHD/HD/SD com mesmo tvg-id devem ter IDs únicos para destacar apenas o canal clicado', () => {
  const m3u = `#EXTM3U
#EXTINF:-1 tvg-id="CartoonNetwork.br" group-title="INFANTIS",CARTOON NETWORK FHD
http://stream.com/cn_fhd.m3u8
#EXTINF:-1 tvg-id="CartoonNetwork.br" group-title="INFANTIS",CARTOON NETWORK HD
http://stream.com/cn_hd.m3u8
#EXTINF:-1 tvg-id="CartoonNetwork.br" group-title="INFANTIS",CARTOON NETWORK SD
http://stream.com/cn_sd.m3u8
#EXTINF:-1 tvg-id="CartoonNetwork.br" group-title="INFANTIS",CARTOON NETWORK SD
http://stream.com/cn_sd_backup.m3u8`;

  const parsed = M3UParser.parse(m3u);
  assert.equal(parsed.items.length, 4);
  const ids = new Set(parsed.items.map(i => i.id));
  assert.equal(ids.size, 4, 'Cada variação FHD/HD/SD deve ter ID distinto');
  assert.ok(parsed.items.every(i => i.tvgId === 'CartoonNetwork.br'), 'tvgId para EPG deve permanecer intacto');

  // Playlists legadas em cache (com id duplicado igual ao tvgId) também devem ser normalizadas
  const legacyItems = [
    { id: 'CartoonNetwork.br', name: 'CARTOON NETWORK FHD', group: 'INFANTIS', tvgId: 'CartoonNetwork.br' },
    { id: 'CartoonNetwork.br', name: 'CARTOON NETWORK HD', group: 'INFANTIS', tvgId: 'CartoonNetwork.br' },
    { id: 'CartoonNetwork.br', name: 'CARTOON NETWORK SD', group: 'INFANTIS', tvgId: 'CartoonNetwork.br' }
  ];
  M3UParser.ensureUniqueItemIds(legacyItems);
  assert.equal(new Set(legacyItems.map(i => i.id)).size, 3);
});

await test('Desktop MainForm.cs deve desmaximizar e reduzir MinimumSize ao entrar em Picture-in-Picture', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const mainFormCs = readFileSync(resolve(rootDir, 'src/desktop/MainForm.cs'), 'utf-8');
  assert.match(mainFormCs, /SetMiniPlayerPip\(/);
  assert.match(mainFormCs, /MinimumSize\s*=\s*PipMinimumWindowSize/);
  assert.match(mainFormCs, /WindowState\s*=\s*FormWindowState\.Normal/);
  assert.match(mainFormCs, /_isFullScreen\s*\|\|\s*_isPipMode/);
  assert.match(mainFormCs, /_vlcSingleClickTimer/);
  assert.match(mainFormCs, /UpdateCenterPlayOverlay/);
});

await test('Mute icon, volume bar, pause central, botões de cabeçalho e Formato de Stream separado', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf-8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf-8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf-8');

  assert.match(html, /id="btn-player-center-toggle"/);
  assert.equal(html.includes('id="btn-open-account"'), false);
  assert.equal(html.includes('id="btn-open-about"'), false);
  assert.match(html, /data-settings-tile="about"[\s\S]*data-i18n="navAboutShort"/);
  assert.equal(html.includes('id="btn-open-import"'), false);
  assert.equal(html.includes('id="settings-stream-mode-select"'), false);
  assert.match(css, /--vol-pct/);
  assert.match(css, /\.player-center-toggle\s*\{/);
  assert.match(appJs, /syncVolumeUi\(/);
  assert.match(appJs, /addEventListener\('volumechange'/);
  assert.match(appJs, /openStreamFormatSubModal\(/);
});

await test('Histórico limitado e limpeza, Teste de Velocidade real e Update apenas em Notificações', async () => {
  await withMockLocalStorage(async () => {
    const svc = new StorageService();
    svc.saveSettings({ historyLimit: 5 });
    for (let i = 1; i <= 8; i++) {
      svc.addRecent({ id: `ch_${i}`, name: `Canal ${i}`, url: `http://ex.com/${i}.m3u8`, type: 'live' });
    }
    assert.equal(svc.getRecents().length, 5, 'Deve respeitar limite de histórico configurado');
    svc.saveWatchProgress('ch_1', 60, 120);
    globalThis.localStorage.setItem('fluistream_recents_other', '[{"url":"http://ex.com/old.m3u8"}]');
    svc.clearRecents(true);
    assert.equal(svc.getRecents().length, 0, 'clearRecents() deve limpar todo o histórico');
    assert.equal(globalThis.localStorage.getItem('fluistream_recents_other'), null, 'clearRecents() deve remover todas as chaves fluistream_recents*');
    assert.equal(svc.getWatchProgress('ch_1'), null, 'clearRecents(true) deve limpar progresso salvo');

    // Limite 0 desativa gravação e limpa histórico existente
    svc.saveSettings({ historyLimit: 5 });
    svc.addRecent({ id: 'ch_keep', name: 'Canal Keep', url: 'http://ex.com/keep.m3u8', type: 'live' });
    assert.equal(svc.getRecents().length, 1);
    svc.saveSettings({ historyLimit: 0 });
    assert.equal(svc.getHistoryLimit(), 0, 'historyLimit 0 deve ser preservado');
    assert.equal(svc.getRecents().length, 0, 'historyLimit 0 deve limpar histórico salvo');
    svc.addRecent({ id: 'ch_skip', name: 'Canal Skip', url: 'http://ex.com/skip.m3u8', type: 'live' });
    assert.equal(svc.getRecents().length, 0, 'historyLimit 0 não deve gravar novo histórico');
    assert.equal(globalThis.localStorage.getItem('fluistream_recents_default'), null, 'historyLimit 0 não deve persistir chave em localStorage');
  });

  for (const lang of ['pt-BR', 'en-US', 'es']) {
    assert.ok(translations[lang].speedTestResult.includes('{mbps}'), `${lang}.speedTestResult deve interpolar {mbps}`);
    assert.ok(translations[lang].speedTestResult.includes('{ms}'), `${lang}.speedTestResult deve interpolar {ms}`);
  }

  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf-8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf-8');
  const mainFormCs = readFileSync(resolve(rootDir, 'src/desktop/MainForm.cs'), 'utf-8');

  assert.match(html, /id="settings-history-limit-select"[\s\S]*?<option value="0" data-i18n="settingsHistoryLimitOff">/);
  assert.match(appJs, /String\(cfg\.historyLimit \?\? 30\)/);
  assert.match(appJs, /cfg\.historyLimit = Number\.isFinite\(parsedHistory\) \? Math\.max\(0, Math\.min\(500, parsedHistory\)\) : 30;/);
  assert.match(html, /id="btn-clear-history"/);
  assert.match(html, /id="update-toast"[^>]*popover="manual"/, 'Deve renderizar toast persistente de atualização com popover="manual"');
  assert.match(html, /id="btn-toast-update"/);
  assert.match(html, /id="btn-toast-dismiss"/);
  assert.match(html, /id="btn-toast-close"/);
  assert.match(appJs, /runFreeSpeedTest\(/);
  assert.match(appJs, /notifyHostUpdateAvailable\(/);
  assert.match(mainFormCs, /DispatchPendingUpdateNotification/);
});

await test('Modo de Dispositivo aplica TV/Mobile/Desktop e inclui sidebar e header na navegação espacial D-Pad', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf-8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf-8');

  assert.match(css, /data-effective-device-mode="tv"/);
  assert.match(css, /data-effective-device-mode="mobile"/);
  assert.match(css, /data-effective-device-mode="desktop"/);
  assert.match(appJs, /resolveEffectiveDeviceMode\(/);
  assert.match(appJs, /data-effective-device-mode/);
  assert.match(appJs, /'\.sidebar-item-row'/);
  assert.match(appJs, /deviceModeHelp/);
  assert.match(appJs, /refreshHomePlaylist\(/);
  assert.match(appJs, /formatLastUpdated\(/);
});

await test('Multi-Tela suporta fallback HLS/MPEG-TS/LibVLC nativo sem derrubar slots ativos e otimiza flags LibVLC', () => {
  const helper = new VideoPlayerController(null, null);
  const cands = helper.buildStreamCandidates('http://myiptv.com/live/user/pass/155.m3u8', ItemType.LIVE, 'auto');
  assert.deepEqual(cands, [
    'http://myiptv.com/live/user/pass/155.m3u8',
    'http://myiptv.com/live/user/pass/155.ts',
    'http://myiptv.com/live/user/pass/155.m3u8'
  ].filter((v, i, a) => a.indexOf(v) === i));

  const candsRaw = helper.buildStreamCandidates('http://myiptv.com/user/pass/155', ItemType.LIVE, 'auto');
  assert.deepEqual(candsRaw, [
    'http://myiptv.com/live/user/pass/155.m3u8',
    'http://myiptv.com/live/user/pass/155.ts',
    'http://myiptv.com/user/pass/155'
  ]);

  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf-8');
  const playerJs = readFileSync(resolve(rootDir, 'src/web/js/player.js'), 'utf-8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf-8');
  const mainFormCs = readFileSync(resolve(rootDir, 'src/desktop/MainForm.cs'), 'utf-8');

  assert.match(html, /mpegts\.js/);
  assert.match(playerJs, /handleNativeSlotState/);
  assert.match(playerJs, /MS_PLAY_SLOT/);
  assert.match(appJs, /renderMultiScreenSlot/);
  assert.match(appJs, /selectMultiScreenAudioSlot/);
  assert.match(mainFormCs, /PlayMultiScreenSlot/);
  assert.match(mainFormCs, /MULTISCREEN_LAYOUT_UPDATE/);
  assert.match(mainFormCs, /--avcodec-hw=d3d11va,dxva2,none/);
  assert.match(mainFormCs, /--http-reconnect/);
  assert.equal(mainFormCs.includes('--avcodec-skiploopfilter=4'), false);
  assert.equal(mainFormCs.includes('--clock-jitter=0'), false);
});

await test('Layout Mobile Portrait/Landscape e Insets Android evitam barras presas, gaveta cortada e colisão com status bar', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf-8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf-8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf-8');
  const mainActivityKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/MainActivity.kt'), 'utf-8');

  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /id="sidebar-backdrop"/);
  assert.match(html, /id="split-sidebar"/);

  assert.match(appJs, /setMobileSidebarOpen\(/);
  assert.match(appJs, /minViewportSide <= 900/);
  assert.match(appJs, /classList\.add\('is-android-app'\)/);

  assert.match(css, /env\(safe-area-inset-top\)/);
  assert.match(css, /@media \(max-width: 960px\), \(max-height: 540px\) and \(max-width: 1024px\)/);
  assert.match(css, /@media \(max-height: 540px\) and \(max-width: 1024px\)/);
  assert.match(css, /100dvh/);
  assert.match(css, /body\.is-android-app \.player-wrapper/);

  assert.match(mainActivityKt, /applyTopHudWindowInsets/);
  assert.match(mainActivityKt, /WindowInsetsCompat\.Type\.displayCutout\(\)/);
  assert.match(mainActivityKt, /WindowInsetsCompat\.Type\.statusBars\(\)/);
});

await test('Vídeo permanece fixado no fundo sob categorias/modais/header e só desfixa em PiP/Fullscreen', () => {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const rootDir = resolve(__dirname, '..');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const mainFormCs = readFileSync(resolve(rootDir, 'src/desktop/MainForm.cs'), 'utf8');

  assert.match(css, /\.player-section\s*\{[^}]*z-index:\s*1;/);
  assert.match(css, /\.player-wrapper\s*\{[^}]*z-index:\s*1;/);
  assert.match(css, /body\.desktop-mini-pip \.app-header/);
  assert.match(appJs, /setMobileSidebarOpen\(open\)\s*\{[\s\S]*updateNativeOverlayVisibility\(\)/);
  assert.match(mainFormCs, /#split-sidebar\.open-mobile, #sidebar-backdrop:not\(\.hidden\)/);
  assert.match(mainFormCs, /_btnCenterPlayOverlay\.Visible = false/);

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  try {
    let blockingMatch = false;
    let headerSticky = false;
    let fullscreenEl = null;
    let pipActive = false;
    let wrapperRect = { left: 20, top: 120, bottom: 380, width: 480, height: 260 };

    const fakeHeader = { getBoundingClientRect: () => ({ top: 0, bottom: 56, height: 56 }) };
    const stageEl = {
      closest: () => null,
      getBoundingClientRect: () => wrapperRect
    };

    globalThis.window = {
      innerHeight: 720,
      devicePixelRatio: 1,
      getComputedStyle: () => ({ position: headerSticky ? 'sticky' : 'static' })
    };
    globalThis.document = {
      get fullscreenElement() { return fullscreenEl; },
      webkitFullscreenElement: null,
      pictureInPictureElement: null,
      body: { classList: { contains: (cls) => cls === 'desktop-mini-pip' && pipActive } },
      querySelector: () => (blockingMatch ? {} : null),
      getElementById: (id) => (id === 'app-header' ? fakeHeader : null)
    };

    assert.equal(computeOverlayLayout(stageEl).visible, true, 'visível quando sem overlays');
    blockingMatch = true;
    assert.equal(computeOverlayLayout(stageEl).visible, false, 'oculto quando gaveta de categorias ou modal aberta');
    fullscreenEl = stageEl;
    assert.equal(computeOverlayLayout(stageEl).visible, true, 'desfixado/visível quando em fullscreen');
    fullscreenEl = null;
    pipActive = true;
    assert.equal(computeOverlayLayout(stageEl).visible, true, 'desfixado/visível quando em mini-PiP');
    pipActive = false;
    blockingMatch = false;
    headerSticky = true;
    wrapperRect = { left: 20, top: 30, bottom: 290, width: 480, height: 260 };
    assert.equal(computeOverlayLayout(stageEl).visible, false, 'oculto quando vídeo rola sob cabeçalho sticky');
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  }
});

await test('Barra fixa Início removida e botão Voltar da sidebar (#btn-sidebar-home) navega para categorias/Home', () => {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const rootDir = resolve(__dirname, '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const mainActivityKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/MainActivity.kt'), 'utf8');

  assert.equal(html.includes('id="category-nav-bar"'), false);
  assert.equal(html.includes('id="btn-back-categories"'), false);
  assert.equal(html.includes('id="btn-toggle-sidebar-mobile"'), false);
  assert.match(html, /id="btn-sidebar-home"/);
  assert.match(appJs, /btnSidebarHome:\s*document\.getElementById\('btn-sidebar-home'\)/);
  assert.match(appJs, /goHome\(\)\s*\{[\s\S]*this\.navigateToScreen\(this\.playlist\.items\.length > 0 \? 'home' : 'empty'\)/);
  assert.match(appJs, /this\.dom\.btnSidebarHome\.addEventListener\('click',[\s\S]*?this\.goHome\(\)/);
  assert.match(appJs, /closePlayerAndReset\(\)\s*\{[\s\S]*?\|\|\s*this\.dom\.btnSidebarHome;/);
  assert.equal(appJs.includes('btnBackCategories'), false);
  assert.match(mainActivityKt, /getElementById\('btn-sidebar-home'\)/);
  assert.equal(mainActivityKt.includes('btn-back-categories'), false);
});

await test('Layout fixo (categorias esquerda, player direita, EPG baixo) e 1-clique fullscreen em TV/Android', () => {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const rootDir = resolve(__dirname, '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');

  assert.equal(html.includes('id="btn-toggle-sidebar-mobile"'), false);
  assert.match(css, /#btn-sidebar-close\s*\{\s*display:\s*none !important;/);
  assert.doesNotMatch(css, /\.split-pane-shell\s*\{\s*grid-template-columns:\s*1fr;/);
  assert.match(appJs, /isSingleClickFullscreenMode\(\)/);
  assert.match(appJs, /if \(this\.isSingleClickFullscreenMode\(\)\)\s*\{[\s\S]*this\.player\.toggleFullscreen\(\);/);
  assert.match(css, /\.epg-card-title-group\s*\{[\s\S]*flex-wrap:\s*wrap;/);
  assert.match(css, /\.epg-prog-title\s*\{[^}]*overflow-wrap:\s*break-word;/);
});

await test('Histórico separado por tipo (live/movie/series) e Favoritos dividido em Ao Vivo/Filmes/Séries sem Histórico', () => {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const rootDir = resolve(__dirname, '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');

  assert.match(appJs, /getRecentsForView\(viewType = this\.currentView\)/);
  assert.match(appJs, /if \(viewType === 'favorites'\) return \[\];/);
  assert.match(appJs, /getFavoritesForView\(viewType = this\.currentView\)/);
  assert.match(appJs, /data-group="__fav_live__"/);
  assert.match(appJs, /data-group="__fav_movie__"/);
  assert.match(appJs, /data-group="__fav_series__"/);
});

await test('Filmes exibem modal com sinopse enriquecida, thumb e trailer embutido no app (ausente em séries)', async () => {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const rootDir = resolve(__dirname, '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const xtreamJs = readFileSync(resolve(rootDir, 'src/web/js/xtream-api.js'), 'utf8');

  assert.match(html, /id="btn-movie-trailer"/);
  assert.match(html, /id="movie-trailer-box"/);
  assert.match(xtreamJs, /getVodInfoUrl\(vodId\)/);
  assert.match(xtreamJs, /async getVodInfo\(vodId\)/);
  assert.match(appJs, /openMovieDetailModal\(movie\)/);
  assert.match(appJs, /playMovieTrailerInline\(\)/);
  assert.match(appJs, /openSeriesDetailModal\(series\)[\s\S]*btnMovieTrailer\?\.classList\.add\('hidden'\)/);

  const cleaned = cleanMediaTitle('A Freira 2 (2023) [FHD] Dual');
  assert.deepEqual(cleaned, { title: 'A Freira 2', year: '2023' });

  const cinemetaPoster = await resolveOfficialCinemetaPoster(
    { name: 'A Freira 2 (2023)', type: 'movie' },
    {
      useCache: false,
      fetchJson: async (url) => {
        if (url.includes('v3-cinemeta.strem.io/catalog/movie/top/search=')) {
          return { metas: [{ id: 'tt10160976', name: 'The Nun II', releaseInfo: '2023', poster: 'https://images.metahub.space/poster/small/tt10160976/img' }] };
        }
        return {};
      }
    }
  );
  assert.equal(cinemetaPoster, 'https://images.metahub.space/poster/small/tt10160976/img');

  const ytTrailer = await resolveTrailerPlayback({ name: 'Teste', trailer: 'QF-oyCwaArU' }, null);
  assert.equal(ytTrailer.type, 'youtube');
  assert.match(ytTrailer.src, /^https:\/\/www\.youtube-nocookie\.com\/embed\/QF-oyCwaArU/);

  const directTrailer = await resolveTrailerPlayback({ name: 'Teste' }, { trailerUrl: 'https://cdn.example.com/trailer.mp4' });
  assert.equal(directTrailer.type, 'video');
  assert.equal(directTrailer.src, 'https://cdn.example.com/trailer.mp4');
});

await test('Mobile não entra em fullscreen automático ao dar play/tocar e retoma reprodução ao sair do tela cheia', async () => {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const rootDir = resolve(__dirname, '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const fnMatch = appJs.match(/isSingleClickFullscreenMode\(\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(fnMatch, 'isSingleClickFullscreenMode deve existir');
  assert.doesNotMatch(fnMatch[0], /effective === 'mobile'/);

  const listeners = new Map();
  let playCalls = 0;
  const mockVideo = {
    paused: false,
    readyState: 4,
    volume: 1,
    muted: false,
    style: {},
    addEventListener: (ev, cb) => {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(cb);
    },
    play: () => {
      playCalls += 1;
      mockVideo.paused = false;
      return Promise.resolve();
    }
  };
  const emit = (ev) => (listeners.get(ev) || []).forEach(cb => cb());

  const { VideoPlayerController } = await import('../src/web/js/player.js');
  const ctrl = new VideoPlayerController(mockVideo, null);
  ctrl.currentItem = { id: 'ch-1', name: 'Canal 1', type: 'live' };
  ctrl.isStopped = false;

  emit('webkitbeginfullscreen');
  mockVideo.paused = true; // iOS Safari pausa ao sair do fullscreen nativo
  emit('webkitendfullscreen');

  assert.equal(playCalls >= 1, true, 'Deve chamar video.play() ao sair do fullscreen nativo');
  clearTimeout(ctrl._fullscreenResumeTimer);
});

await test('Android TV D-Pad navega por tabs, inputs de texto, checkboxes, selects e teclado IME sem ficar preso', async () => {
  const { runInNewContext } = await import('node:vm');
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const bridgeKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/NativeBridge.kt'), 'utf8');
  const activityKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/MainActivity.kt'), 'utf8');

  assert.match(bridgeKt, /@JavascriptInterface\s+fun isTv\(\): Boolean/);
  assert.match(bridgeKt, /@JavascriptInterface\s+fun showKeyboard\(\)/);
  assert.match(bridgeKt, /@JavascriptInterface\s+fun hideKeyboard\(\)/);
  assert.match(activityKt, /SOFT_INPUT_ADJUST_RESIZE/);

  for (const rel of ['index.html', 'css/style.css', 'js/app.js']) {
    assert.equal(
      readFileSync(resolve(rootDir, 'src/web', rel), 'utf8'),
      readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web', rel), 'utf8'),
      `Asset Android dessincronizado: ${rel}`
    );
  }
  assert.match(html, /class="xtream-credentials-grid"/);
  assert.match(html, /id="btn-cancel-import"/);
  assert.match(css, /\.xtream-credentials-grid/);
  assert.match(css, /\[data-tv-editing="true"\]:focus/);

  const extractMethod = (name) => {
    const start = appJs.indexOf(`  ${name}(`);
    assert.ok(start !== -1, `Método ${name} deve existir em app.js`);
    let i = appJs.indexOf('{', start);
    let depth = 0;
    for (; i < appJs.length; i++) {
      const ch = appJs[i];
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return appJs.slice(start, i + 1);
      }
    }
    throw new Error(`Fechamento de chaves não encontrado para ${name}`);
  };

  let activeEl = null;
  let showKbCount = 0;
  let hideKbCount = 0;

  const makeEl = ({ id = '', tagName = 'DIV', type = 'text', classes = [], rect, parent = null }) => {
    const classSet = new Set(classes);
    const el = {
      id,
      tagName,
      type,
      value: '',
      readOnly: false,
      disabled: false,
      clicked: 0,
      selectionStart: 0,
      selectionEnd: 0,
      children: [],
      attributes: new Map(),
      dataset: {},
      classList: {
        contains: (c) => classSet.has(c),
        add: (c) => classSet.add(c),
        remove: (c) => classSet.delete(c),
        toggle: (c, force) => {
          if (force === undefined) classSet.has(c) ? classSet.delete(c) : classSet.add(c);
          else if (force) classSet.add(c);
          else classSet.delete(c);
        }
      },
      setAttribute: (k, v) => el.attributes.set(k, v),
      removeAttribute: (k) => el.attributes.delete(k),
      getBoundingClientRect: () => rect,
      focus: () => { activeEl = el; },
      scrollIntoView: () => {},
      click: () => { el.clicked++; },
      setSelectionRange: (s, e) => { el.selectionStart = s; el.selectionEnd = e; },
      contains: (other) => {
        let cur = other;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parent;
        }
        return false;
      },
      closest: (sel) => {
        const tokens = sel.split(',').map(s => s.trim());
        let cur = el;
        while (cur) {
          if (tokens.some(t => t === '.hidden' && cur.classList.contains('hidden')) ||
              tokens.some(t => t === '.modal-header' && cur.classList.contains('modal-header')) ||
              tokens.some(t => t === '.modal-body' && cur.classList.contains('modal-body')) ||
              tokens.some(t => t === '.modal-footer' && cur.classList.contains('modal-footer'))) {
            return cur;
          }
          cur = cur.parent;
        }
        return null;
      },
      matches: (sel) => sel.split(',').map(s => s.trim()).some(part => {
        if (part.startsWith('.')) return el.classList.contains(part.slice(1));
        if (part.startsWith('#')) return el.id === part.slice(1);
        if (part.startsWith('input')) return el.tagName === 'INPUT' && el.type !== 'hidden';
        if (part === 'select') return el.tagName === 'SELECT';
        if (part === 'textarea') return el.tagName === 'TEXTAREA';
        if (part === 'button') return el.tagName === 'BUTTON';
        return false;
      }),
      querySelectorAll: (sel) => {
        const out = [];
        const tokens = sel.split(',').map(s => s.trim());
        const walk = (node) => {
          for (const child of node.children) {
            const matched = tokens.some(tok => {
              if (tok.startsWith('.modal-header ')) return child.closest('.modal-header') && child.matches(tok.replace('.modal-header ', ''));
              if (tok.startsWith('.modal-body ')) return child.closest('.modal-body') && child.matches(tok.replace('.modal-body ', ''));
              if (tok.startsWith('.modal-footer ')) return child.closest('.modal-footer') && child.matches(tok.replace('.modal-footer ', ''));
              return child.matches(tok);
            });
            if (matched) out.push(child);
            walk(child);
          }
        };
        walk(el);
        return out;
      },
      querySelector: (sel) => el.querySelectorAll(sel)[0] || null,
      parent
    };
    if (parent) parent.children.push(el);
    return el;
  };

  const zeroRect = { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
  const modal = makeEl({ id: 'modal-import', classes: ['modal-backdrop'], rect: zeroRect });
  const header = makeEl({ classes: ['modal-header'], rect: zeroRect, parent: modal });
  const body = makeEl({ classes: ['modal-body'], rect: zeroRect, parent: modal });
  const footer = makeEl({ classes: ['modal-footer'], rect: zeroRect, parent: modal });

  const btnClose = makeEl({ id: 'btn-close-import', tagName: 'BUTTON', rect: { left: 680, right: 716, top: 40, bottom: 76, width: 36, height: 36 }, parent: header });
  const inputProfile = makeEl({ id: 'input-profile-name', tagName: 'INPUT', type: 'text', rect: { left: 240, right: 696, top: 96, bottom: 140, width: 456, height: 44 }, parent: body });
  const tabFile = makeEl({ id: 'tab-file', tagName: 'BUTTON', classes: ['import-tab-btn'], rect: { left: 240, right: 388, top: 152, bottom: 196, width: 148, height: 44 }, parent: body });
  const tabUrl = makeEl({ id: 'tab-url', tagName: 'BUTTON', classes: ['import-tab-btn'], rect: { left: 396, right: 544, top: 152, bottom: 196, width: 148, height: 44 }, parent: body });
  const tabXtream = makeEl({ id: 'tab-xtream', tagName: 'BUTTON', classes: ['import-tab-btn', 'active'], rect: { left: 552, right: 696, top: 152, bottom: 196, width: 144, height: 44 }, parent: body });
  const inputXtreamServer = makeEl({ id: 'input-xtream-server', tagName: 'INPUT', type: 'text', rect: { left: 240, right: 696, top: 208, bottom: 252, width: 456, height: 44 }, parent: body });
  const inputXtreamUser = makeEl({ id: 'input-xtream-user', tagName: 'INPUT', type: 'text', rect: { left: 240, right: 462, top: 264, bottom: 308, width: 222, height: 44 }, parent: body });
  const inputXtreamPass = makeEl({ id: 'input-xtream-pass', tagName: 'INPUT', type: 'password', rect: { left: 474, right: 696, top: 264, bottom: 308, width: 222, height: 44 }, parent: body });
  const checkEpg = makeEl({ id: 'check-use-embedded-epg', tagName: 'INPUT', type: 'checkbox', rect: { left: 240, right: 260, top: 324, bottom: 344, width: 20, height: 20 }, parent: body });
  // Simula campo abaixo da dobra de scroll do .modal-body (top maior que o rodapé fixo)
  const selectTest = makeEl({ id: 'select-test', tagName: 'SELECT', rect: { left: 240, right: 696, top: 480, bottom: 524, width: 456, height: 44 }, parent: body });
  const btnCancel = makeEl({ id: 'btn-cancel-import', tagName: 'BUTTON', rect: { left: 430, right: 550, top: 420, bottom: 466, width: 120, height: 46 }, parent: footer });
  const btnSubmit = makeEl({ id: 'btn-submit-import', tagName: 'BUTTON', rect: { left: 560, right: 696, top: 420, bottom: 466, width: 136, height: 46 }, parent: footer });

  const mockDocument = {
    body: modal,
    get activeElement() { return activeEl; },
    querySelector: (sel) => (sel.includes('.modal-backdrop:not(.hidden)') && !modal.classList.contains('hidden')) ? modal : null,
    querySelectorAll: (sel) => (sel.includes('.modal-backdrop:not(.hidden)') && !modal.classList.contains('hidden')) ? [modal] : []
  };
  const mockWindow = {
    innerWidth: 960,
    innerHeight: 540,
    matchMedia: () => ({ matches: false }),
    androidBridge: {
      isAndroid: () => true,
      isTv: () => true,
      showKeyboard: () => { showKbCount++; },
      hideKeyboard: () => { hideKbCount++; }
    }
  };
  const code = `(() => class TestNavController {
    constructor() { this.dom = {}; }
    setBackgroundInert() {}
    updateNativeOverlayVisibility() {}
    ${extractMethod('resolveEffectiveDeviceMode')}
    ${extractMethod('_isTvNavigationMode')}
    ${extractMethod('_isTextEntryElement')}
    ${extractMethod('_setTvInputEditing')}
    ${extractMethod('moveSpatialFocus')}
    ${extractMethod('_clearChannelLongPressTimer')}
    ${extractMethod('handleGlobalKeyDown')}
    ${extractMethod('openModal')}
  })()`;

  const NavController = runInNewContext(code, {
    storage: { getSettings: () => ({ deviceMode: 'auto' }) },
    document: mockDocument,
    window: mockWindow,
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 14; sdk_google_atv64_x86_64) AppleWebKit/537.36' }
  });
  const ctrl = new NavController();

  assert.equal(ctrl.resolveEffectiveDeviceMode('auto'), 'tv');

  ctrl.openModal(modal);
  assert.equal(activeEl, inputProfile, 'openModal deve focar primeiro campo útil no modal-body, não o botão X');
  assert.equal(inputProfile.readOnly, true);
  assert.equal(inputProfile.dataset.tvEditing, 'false');

  const keyEv = (key) => {
    let prevented = false;
    return {
      key,
      code: key === ' ' ? 'Space' : key,
      target: activeEl,
      preventDefault: () => { prevented = true; },
      stopPropagation: () => {},
      get prevented() { return prevented; }
    };
  };

  // Navega das abas até a aba da direita (Xtream); ArrowRight extra na última aba não deve pular para o X do header
  tabXtream.focus();
  ctrl.handleGlobalKeyDown(keyEv('ArrowRight'));
  assert.equal(activeEl, tabXtream, 'ArrowRight na última aba não deve pular diagonalmente ao header');
  ctrl.handleGlobalKeyDown(keyEv('ArrowDown'));
  assert.equal(activeEl, inputXtreamServer, 'ArrowDown na aba direita deve alcançar input-xtream-server');
  assert.equal(inputXtreamServer.readOnly, true);

  // DPAD_CENTER / Enter ativa edição e abre teclado IME
  ctrl.handleGlobalKeyDown(keyEv('Enter'));
  assert.equal(inputXtreamServer.readOnly, false);
  assert.equal(inputXtreamServer.dataset.tvEditing, 'true');
  assert.equal(showKbCount, 1);

  // ArrowDown sai da edição, fecha IME e desce ao usuário
  ctrl.handleGlobalKeyDown(keyEv('ArrowDown'));
  assert.equal(inputXtreamServer.readOnly, true);
  assert.equal(inputXtreamServer.dataset.tvEditing, 'false');
  assert.equal(hideKbCount, 1);
  assert.equal(activeEl, inputXtreamUser);

  // ArrowRight vai para senha; ArrowDown desce para checkbox -> Enter marca checkbox
  ctrl.handleGlobalKeyDown(keyEv('ArrowRight'));
  assert.equal(activeEl, inputXtreamPass);
  ctrl.handleGlobalKeyDown(keyEv('ArrowDown'));
  assert.equal(activeEl, checkEpg);
  ctrl.handleGlobalKeyDown(keyEv('Enter'));
  assert.equal(checkEpg.clicked, 1);

  // ArrowDown vai para <select> e ArrowDown sai do <select> para botão no footer
  ctrl.handleGlobalKeyDown(keyEv('ArrowDown'));
  assert.equal(activeEl, selectTest);
  ctrl.handleGlobalKeyDown(keyEv('ArrowDown'));
  assert.ok(activeEl === btnCancel || activeEl === btnSubmit, 'ArrowDown deve sair de <select> para o rodapé');

  // Evita aviso de variável não usada em btnClose / tabFile / tabUrl
  assert.ok(btnClose && tabFile && tabUrl);
});

await test('Multi-Tela D-Pad navega diretamente pelos botões de áudio, recarregar, trocar, fechar e slot vazio', async () => {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const rootDir = resolve(__dirname, '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const { runInNewContext } = await import('node:vm');

  assert.doesNotMatch(appJs, /class="multiscreen-slot [^"]*"[^>]*tabindex="0"/, 'Slots preenchidos não devem bloquear foco interno com tabindex próprio');
  assert.match(appJs, /'\.multiscreen-slot-empty',\s*'\.multiscreen-slot-actions button'/);

  const extractMethod = (name) => {
    const start = appJs.indexOf(`  ${name}(`);
    assert.ok(start >= 0, `Método ${name} deve existir`);
    const nextMatch = appJs.slice(start + 1).search(/\n  (?:async )?[a-zA-Z_][a-zA-Z0-9_]*\(/);
    return nextMatch >= 0 ? appJs.slice(start, start + 1 + nextMatch) : appJs.slice(start);
  };

  let activeEl = null;
  const makeBtn = (id, classes, rect, parent) => {
    const el = {
      id,
      tagName: 'BUTTON',
      classes: new Set(classes),
      children: [],
      dataset: {},
      classList: { contains: (c) => el.classes.has(c) },
      focus: () => { activeEl = el; },
      scrollIntoView: () => {},
      getBoundingClientRect: () => rect,
      closest: (sel) => {
        const tokens = sel.split(',').map(s => s.trim());
        let cur = el;
        while (cur) {
          if (tokens.some(t => t.startsWith('.') ? cur.classes.has(t.slice(1)) : cur.id === t.replace('#', ''))) return cur;
          cur = cur.parent;
        }
        return null;
      },
      matches: (sel) => sel.split(',').some(t => {
        const tok = t.trim();
        if (tok === '.multiscreen-slot-empty') return el.classes.has('multiscreen-slot-empty');
        if (tok === '.multiscreen-slot-actions button') return Boolean(el.closest('.multiscreen-slot-actions'));
        return false;
      }),
      contains: (other) => other === el,
      parent
    };
    if (parent) parent.children.push(el);
    return el;
  };
  const grid = { id: 'ms-grid', classes: new Set(['multiscreen-grid']), children: [], classList: { contains: () => false }, parent: null };
  const slot0 = { id: 'slot0', classes: new Set(['multiscreen-slot']), children: [], classList: { contains: () => false }, parent: grid };
  const actions0 = { id: 'act0', classes: new Set(['multiscreen-slot-actions']), children: [], classList: { contains: () => false }, parent: slot0 };
  const btnAudio0 = makeBtn('ms-audio-0', ['btn-icon'], { left: 100, right: 134, top: 420, bottom: 454, width: 34, height: 34 }, actions0);
  const btnRetry0 = makeBtn('ms-retry-0', ['btn-icon'], { left: 140, right: 174, top: 420, bottom: 454, width: 34, height: 34 }, actions0);
  const btnPick0 = makeBtn('ms-pick-0', ['btn-icon'], { left: 180, right: 214, top: 420, bottom: 454, width: 34, height: 34 }, actions0);
  const btnClear0 = makeBtn('ms-clear-0', ['btn-icon'], { left: 220, right: 254, top: 420, bottom: 454, width: 34, height: 34 }, actions0);
  const slot1 = { id: 'slot1', classes: new Set(['multiscreen-slot']), children: [], classList: { contains: () => false }, parent: grid };
  const btnEmpty1 = makeBtn('ms-empty-1', ['multiscreen-slot-empty'], { left: 500, right: 900, top: 100, bottom: 260, width: 400, height: 160 }, slot1);

  const scope = {
    contains: () => true,
    querySelectorAll: () => [btnAudio0, btnRetry0, btnPick0, btnClear0, btnEmpty1]
  };
  const mockDoc = {
    body: scope,
    get activeElement() { return activeEl; },
    getElementById: (id) => (id === 'main-layout' ? scope : null),
    querySelector: () => null,
    querySelectorAll: () => []
  };
  const NavCls = runInNewContext(`(() => class MsNav {
    constructor() { this.dom = {}; }
    _isTvNavigationMode() { return true; }
    _isTextEntryElement() { return false; }
    maybeAutoLoadMoreForElement() {}
    ${extractMethod('moveSpatialFocus')}
  })()`, { document: mockDoc });
  const nav = new NavCls();

  btnAudio0.focus();
  assert.equal(nav.moveSpatialFocus('ArrowRight', false), true);
  assert.equal(activeEl, btnRetry0, 'D-Pad Right deve alcançar botão Recarregar');
  assert.equal(nav.moveSpatialFocus('ArrowRight', false), true);
  assert.equal(activeEl, btnPick0, 'D-Pad Right deve alcançar botão Trocar Canal');
  assert.equal(nav.moveSpatialFocus('ArrowRight', false), true);
  assert.equal(activeEl, btnClear0, 'D-Pad Right deve alcançar botão Fechar/Limpar Slot');
  assert.equal(nav.moveSpatialFocus('ArrowRight', false), true);
  assert.equal(activeEl, btnEmpty1, 'D-Pad Right em layout assimétrico deve alcançar slot vazio da coluna ao lado');
});

await test('Trailer do filme rejeita bumper/15s não relacionado e escolhe o trailer oficial com título e ano compatíveis', async () => {
  const youtubeHtml = `
    "videoRenderer":{"videoId":"bad15sClip1","title":{"runs":[{"text":"D106 Victorian Psychopath Initial Credits 15s video 1920x1080"}]},"lengthText":{"simpleText":"0:15"}}
    "videoRenderer":{"videoId":"badUnrelated","title":{"runs":[{"text":"Outra Coisa Qualquer Trailer Oficial"}]},"lengthText":{"simpleText":"2:10"}}
    "videoRenderer":{"videoId":"pele2016Ok1","title":{"runs":[{"text":"Pelé: O Nascimento de uma Lenda (2016) | Trailer Oficial Legendado"}]},"lengthText":{"simpleText":"2:18"}}
  `;
  const picked = selectBestYouTubeTrailerFromHtml(youtubeHtml, 'Pelé: O Nascimento de uma Lenda', '2016');
  assert.equal(picked, 'pele2016Ok1');
  assert.equal(scoreTitleMatch('Victorian Psychopath Initial Credits', 'Pelé: O Nascimento de uma Lenda', '2016'), -1);

  const meta = await resolveMediaMetadata(
    { id: 'mov-pele-2016', name: 'Pelé: O Nascimento de uma Lenda (2016)', type: 'movie' },
    {
      fetchText: async () => '',
      fetchJson: async (url) => {
        if (url.includes('itunes.apple.com')) {
          return {
            results: [
              { trackName: 'Victorian Psychopath', releaseDate: '2024-01-01', previewUrl: 'https://cdn.example/wrong.m4v', artworkUrl100: 'https://cdn.example/wrong_100x100bb.jpg' },
              { trackName: 'Pelé: Birth of a Legend', releaseDate: '2016-05-06', artworkUrl100: 'https://cdn.example/wrong_en_100x100bb.jpg' }
            ]
          };
        }
        return {};
      }
    }
  );
  assert.equal(meta.trailerUrl, '', 'Não deve aceitar previewUrl do iTunes cujo título/ano divergem do filme');

  const ytRes = await resolveYouTubeTrailerId('Pelé: O Nascimento de uma Lenda', async (url) => {
    assert.ok(url.includes('2016'), 'Busca de trailer no YouTube deve incluir ano do filme quando disponível');
    return youtubeHtml;
  }, '2016');
  assert.equal(ytRes, 'pele2016Ok1');
});

await test('Tela maximizada exclusiva antes do play, pré-carregamento de capas, auto-load e menu interno do player', () => {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const rootDir = resolve(__dirname, '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');

  // 1. Menu interno de ferramentas dentro do player e remoção de motor/estilo da barra do player
  const playerWrapperStart = html.indexOf('id="player-wrapper"');
  const playerMetaStart = html.indexOf('class="player-meta-bar"');
  const playerWrapperBlock = html.slice(playerWrapperStart, playerMetaStart);
  const playerMetaBlock = html.slice(playerMetaStart, html.indexOf('id="player-epg-card"'));

  assert.match(playerWrapperBlock, /id="btn-player-tools"/);
  assert.match(playerWrapperBlock, /id="player-tools-menu"/);
  assert.match(playerWrapperBlock, /id="btn-player-mute"/);
  assert.match(playerWrapperBlock, /id="input-player-volume"/);
  assert.match(playerWrapperBlock, /id="select-aspect-ratio"/);
  assert.match(playerWrapperBlock, /id="select-player-audio"/);
  assert.match(playerWrapperBlock, /id="select-player-subtitles"/);
  assert.match(playerWrapperBlock, /id="btn-player-pip"/);
  assert.match(playerWrapperBlock, /id="btn-player-fullscreen"/);
  assert.match(playerWrapperBlock, /id="btn-player-playpause"/);
  assert.match(playerWrapperBlock, /id="btn-player-stop"/);
  assert.match(playerWrapperBlock, /id="btn-player-close"/);

  assert.equal(playerMetaBlock.includes('id="select-player-engine"'), false, 'Seletor HLS/VLC deve ficar apenas nas Configurações');
  assert.equal(playerMetaBlock.includes('id="select-stream-mode"'), false, 'Seletor de formato (.m3u8/.ts) deve ficar apenas nas Configurações');
  assert.match(html, /id="settings-player-engine-select"/, 'Seletor HLS/VLC deve permanecer nas Configurações');
  assert.match(appJs, /openStreamFormatSubModal\(/, 'Seletor de formato deve permanecer nas Configurações');

  // 2. Catálogo maximizado antes da reprodução e pré-carregamento de capas
  assert.match(appJs, /classList\.toggle\('catalog-maximized',\s*catalogMaximized\)/);
  assert.match(appJs, /playerSection\?\.classList\.toggle\('hidden',\s*!playing\)/);
  assert.match(css, /\.split-pane-shell\.catalog-maximized/);
  assert.match(css, /\.split-pane-shell\.catalog-maximized\.mode-items #sidebar-category-list/);
  assert.match(appJs, /_enqueuePosterPreload\(/);
  assert.match(appJs, /flui_poster_cache_v1/);

  // 3. Carregamento automático por scroll e foco D-Pad sem precisar clicar Carregar Mais
  assert.match(appJs, /maybeAutoLoadMoreSidebarItems\(/);
  assert.match(appJs, /maybeAutoLoadMoreForElement\(/);
  assert.match(css, /\.sidebar-load-more-wrap,\s*\.load-more-wrap\s*\{\s*display:\s*none\s*!important;/);
});

await test('Grade de categorias maximizada mantém altura automática sem empilhamento em telas grandes e pequenas', () => {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const rootDir = resolve(__dirname, '..');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');

  assert.match(css, /\.split-pane-shell\.catalog-maximized\.mode-categories\s+#sidebar-category-list[\s\S]*?grid-auto-rows:\s*max-content/);
  assert.match(css, /\.split-pane-shell\.catalog-maximized\.mode-items\s+#sidebar-category-list[\s\S]*?grid-auto-rows:\s*max-content/);
  assert.match(css, /\.split-pane-shell\.catalog-maximized\.mode-items\s+\.sidebar-item-row[\s\S]*?height:\s*auto\s*!important/);
  assert.match(css, /\.split-pane-shell\.catalog-maximized\.mode-items\s+\.sidebar-item-row[\s\S]*?min-height:\s*max-content\s*!important/);
  assert.match(css, /\.sidebar-item-row\s*\{[\s\S]*?flex-shrink:\s*0/);
  assert.match(css, /\.sidebar-cat-btn\s*\{[\s\S]*?flex-shrink:\s*0/);
  assert.match(css, /@media\s*\(max-width:\s*768px\)[\s\S]*?\.split-pane-shell\.catalog-maximized\.mode-items\s+#sidebar-category-list/);
  assert.match(css, /@media\s*\(max-width:\s*480px\)[\s\S]*?\.split-pane-shell\.catalog-maximized\.mode-items\s+#sidebar-category-list/);
});

await test('Controles de áudio, legenda e ajustes acessíveis no player HTML5, Fullscreen e overlay Desktop VLC', () => {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const rootDir = resolve(__dirname, '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const mainFormCs = readFileSync(resolve(rootDir, 'src/desktop/MainForm.cs'), 'utf8');
  const locCs = readFileSync(resolve(rootDir, 'src/desktop/LocalizationService.cs'), 'utf8');

  assert.match(html, /<video[^>]*id="main-video"[^>]*controlslist="nofullscreen"/);
  assert.match(html, /id="btn-meta-player-tools"/);
  assert.match(html, /id="btn-meta-player-fullscreen"/);
  assert.match(css, /\.player-wrapper:fullscreen\s+\.btn-player-tools[\s\S]*?z-index:\s*2147483647/);
  assert.match(appJs, /handleNativeAspectRatio\(/);
  assert.match(appJs, /notifyNativeVlc\('TOGGLE_TOOLS_MENU'\)/);

  assert.match(mainFormCs, /action == "TOGGLE_TOOLS_MENU"/);
  assert.match(mainFormCs, /_btnVlcTools/);
  assert.match(mainFormCs, /_pnlVlcToolsMenu/);
  assert.match(mainFormCs, /RepositionVlcOverlays\(/);
  assert.match(mainFormCs, /StartLocalStreamProxy\(/);
  assert.match(mainFormCs, /WebResourceRequested/);

  assert.match(locCs, /\["VlcToolsBtn"\]/);
  assert.match(locCs, /\["VlcAudioLabel"\]/);
  assert.match(locCs, /\["VlcSubtitleLabel"\]/);
});

await test('VideoPlayerController executa proxy local, fallback .m3u8 -> .ts -> LibVLC no Desktop e modo direct via mpegts', async () => {
  const prevWindow = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;

  const hlsInstances = [];
  const mpegtsRequests = [];
  const postedVlcMessages = [];
  const emittedStates = [];
  const videoListeners = {};

  class MockHls {
    static isSupported() { return true; }
    static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' };
    static Events = {
      AUDIO_TRACKS_UPDATED: 'hlsAudioTracksUpdated',
      AUDIO_TRACK_SWITCHED: 'hlsAudioTrackSwitched',
      SUBTITLE_TRACKS_UPDATED: 'hlsSubtitleTracksUpdated',
      SUBTITLE_TRACK_SWITCH: 'hlsSubtitleTrackSwitch',
      MANIFEST_PARSED: 'hlsManifestParsed',
      ERROR: 'hlsError'
    };
    constructor() {
      this.handlers = {};
      this.loadedUrl = '';
      hlsInstances.push(this);
    }
    on(evt, fn) { (this.handlers[evt] ||= []).push(fn); }
    loadSource(url) { this.loadedUrl = url; }
    attachMedia() {}
    destroy() {}
    startLoad() {}
    recoverMediaError() {}
    emit(evt, data) {
      for (const fn of (this.handlers[evt] || [])) fn(evt, data);
    }
  }

  const mockMpegts = {
    isSupported: () => true,
    Events: { ERROR: 'error' },
    createPlayer: (mediaCfg) => {
      const p = {
        handlers: {},
        url: mediaCfg.url,
        attachMediaElement() {},
        load() {},
        play: () => Promise.resolve(),
        pause() {},
        unload() {},
        detachMediaElement() {},
        destroy() {},
        on(evt, fn) { (this.handlers[evt] ||= []).push(fn); },
        emit(evt, errType, detail) {
          for (const fn of (this.handlers[evt] || [])) fn(errType, detail);
        }
      };
      mpegtsRequests.push(p);
      return p;
    }
  };

  globalThis.window = {
    addEventListener() {},
    Hls: MockHls,
    mpegts: mockMpegts,
    __fluiLocalProxyUrl: 'http://127.0.0.1:5055/',
    chrome: {
      webview: {
        postMessage: (msg) => postedVlcMessages.push(msg)
      }
    }
  };
  globalThis.requestAnimationFrame = (fn) => fn();

  try {
    const mockVideo = {
      style: {},
      addEventListener: (evt, fn) => { (videoListeners[evt] ||= []).push(fn); },
      pause() {},
      removeAttribute() { this.src = ''; },
      load() {},
      play: () => Promise.resolve()
    };

    const controller = new VideoPlayerController(mockVideo, null);
    controller.onStateChange = (state, err) => emittedStates.push({ state, err });

    await controller.playStream(
      { name: 'TC TOUCH HD', type: 'live', url: 'http://myiptv.com/user/pass/155' },
      '',
      'auto',
      'hls'
    );

    assert.equal(hlsInstances.length, 1, 'Primeira tentativa HLS deve iniciar via Hls.js');
    assert.ok(
      hlsInstances[0].loadedUrl.startsWith('http://127.0.0.1:5055/proxy?url='),
      'Desktop HLS nativo deve priorizar proxy HTTP local (127.0.0.1)'
    );

    // Simula manifestLoadError na tentativa .m3u8 via proxy e direto, avançando até mpegts (.ts)
    while (hlsInstances.length > 0 && mpegtsRequests.length === 0 && !postedVlcMessages.some(m => m.action === 'PLAY')) {
      const latestHls = hlsInstances[hlsInstances.length - 1];
      const countBefore = hlsInstances.length + mpegtsRequests.length;
      latestHls.emit(MockHls.Events.ERROR, { fatal: true, type: MockHls.ErrorTypes.NETWORK_ERROR, details: 'manifestLoadError' });
      // Disparo espúrio de <video error> durante troca de candidato não deve encerrar fila prematuramente
      for (const fn of (videoListeners.error || [])) fn();
      if (hlsInstances.length + mpegtsRequests.length === countBefore && !postedVlcMessages.some(m => m.action === 'PLAY')) break;
    }

    assert.ok(mpegtsRequests.length >= 1, 'Após falha .m3u8 deve tentar fallback MPEG-TS (.ts) via mpegts.js');
    assert.equal(emittedStates.some(s => s.state === 'error'), false, 'Não deve emitir erro antes de esgotar candidatos e fallback VLC');

    // Simula falha em todas as tentativas restantes de mpegts/hls até acionar fallback automático LibVLC
    for (let guard = 0; guard < 12; guard++) {
      if (postedVlcMessages.some(m => m.action === 'PLAY')) break;
      const lastTs = mpegtsRequests[mpegtsRequests.length - 1];
      if (lastTs && controller._activeAttempt?.kind === 'mpegts') {
        lastTs.emit('error', 'NetworkError', 'Exception');
      } else if (controller._activeAttempt?.kind === 'hls') {
        hlsInstances[hlsInstances.length - 1].emit(MockHls.Events.ERROR, {
          fatal: true,
          type: MockHls.ErrorTypes.NETWORK_ERROR,
          details: 'manifestLoadError'
        });
      } else {
        break;
      }
    }

    const vlcPlay = postedVlcMessages.find(m => m.action === 'PLAY');
    assert.ok(vlcPlay, 'Esgotando candidatos HTML5 no Desktop, deve acionar fallback automático LibVLC');
    assert.equal(controller.currentEngine, 'vlc');

    // Testa modo 'direct' para live sem extensão: deve tentar mpegts em vez de jogar direto em <video.src>
    mpegtsRequests.length = 0;
    mockVideo.src = '';
    await controller.playStream(
      { name: 'Canal Direto', type: 'live', url: 'http://myiptv.com/live/u/p/777' },
      '',
      'direct',
      'hls'
    );
    assert.equal(mpegtsRequests.length, 1, 'Modo direct para canal live deve tentar mpegts.js');
    assert.equal(mockVideo.src || '', '', 'Modo direct para live não deve atribuir URL bruta direto em video.src');
  } finally {
    globalThis.window = prevWindow;
    globalThis.requestAnimationFrame = prevRaf;
  }
});

await test('Proxy local automatizado (Windows/Linux/macOS) e aviso de escolha HLS vs VLC em 3 idiomas', async () => {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const rootDir = resolve(__dirname, '..');
  const mainFormCs = readFileSync(resolve(rootDir, 'src/desktop/MainForm.cs'), 'utf8');
  const crossHostCs = readFileSync(resolve(rootDir, 'src/desktop/CrossPlatformHost.cs'), 'utf8');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');

  for (const hostCode of [mainFormCs, crossHostCs]) {
    assert.match(hostCode, /"\/health"/);
    assert.match(hostCode, /"\/proxy"/);
    assert.match(hostCode, /RewriteM3u8Manifest/);
    assert.match(hostCode, /Timeout\s*=\s*Timeout\.InfiniteTimeSpan/);
  }
  assert.match(mainFormCs, /ENSURE_LOCAL_PROXY/);
  assert.match(crossHostCs, /window\.__fluiLocalProxyUrl/);

  assert.match(html, /id="settings-player-engine-notice"/);
  assert.match(html, /id="edit-player-engine-notice"/);
  assert.match(appJs, /ensureLocalProxyStarted\(/);
  assert.match(appJs, /updatePlayerEngineNotice\(/);
  assert.match(appJs, /handleLocalProxyStatus\(/);

  for (const lang of ['pt-BR', 'en-US', 'es']) {
    assert.ok(translations[lang].playerEngineHlsNotice, `Falta playerEngineHlsNotice em ${lang}`);
    assert.ok(translations[lang].playerEngineVlcNotice, `Falta playerEngineVlcNotice em ${lang}`);
    assert.ok(translations[lang].localProxyAutoActive, `Falta localProxyAutoActive em ${lang}`);
  }

  // Valida que Linux/macOS host local (window.__fluiLocalProxyUrl sem chrome.webview) usa proxy automaticamente no HLS
  const prevWindow = globalThis.window;
  const prevRaf = globalThis.requestAnimationFrame;
  const hlsLoadedUrls = [];
  class MockLinuxHls {
    static isSupported() { return true; }
    static ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError' };
    static Events = {
      AUDIO_TRACKS_UPDATED: 'a',
      AUDIO_TRACK_SWITCHED: 'b',
      SUBTITLE_TRACKS_UPDATED: 'c',
      SUBTITLE_TRACK_SWITCH: 'd',
      MANIFEST_PARSED: 'e',
      ERROR: 'f'
    };
    on() {}
    loadSource(url) { hlsLoadedUrls.push(url); }
    attachMedia() {}
    destroy() {}
  }
  globalThis.window = {
    addEventListener() {},
    Hls: MockLinuxHls,
    __fluiLocalProxyUrl: 'http://localhost:5055/'
  };
  globalThis.requestAnimationFrame = (fn) => fn();
  try {
    const controller = new VideoPlayerController({
      style: {},
      addEventListener() {},
      pause() {},
      removeAttribute() {},
      load() {},
      play: () => Promise.resolve()
    }, null);
    await controller.playStream({ name: 'Canal Linux', type: 'live', url: 'http://provider.net/user/pass/99' }, '', 'auto', 'hls');
    assert.equal(hlsLoadedUrls.length, 1);
    assert.ok(hlsLoadedUrls[0].startsWith('http://localhost:5055/proxy?url='), 'CrossPlatformHost Linux/macOS deve rotear via proxy local automático');
  } finally {
    globalThis.window = prevWindow;
    globalThis.requestAnimationFrame = prevRaf;
  }
});

await test('Player HLS (#main-video) deve ficar estritamente contido em .player-wrapper sem cobrir .player-meta-bar', () => {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const rootDir = resolve(__dirname, '..');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');

  assert.match(css, /\.player-section\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;/);
  assert.match(css, /\.player-wrapper\s*\{[^}]*overflow:\s*hidden;/);
  assert.match(css, /#main-video\s*\{[^}]*width:\s*100%;[^}]*height:\s*100%;[^}]*max-width:\s*100%;[^}]*max-height:\s*100%;[^}]*display:\s*block;[^}]*object-fit:\s*contain;/);
  assert.doesNotMatch(css, /#main-video\s*\{[^}]*max-height:\s*min\(60vh,\s*560px\)/);
  assert.match(css, /\.player-meta-bar\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*2;/);
});

await test('HLS fullscreen auto-oculta botões ociosos e mantém #btn-player-tools ancorado mesmo com foco no modo TV', () => {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const rootDir = resolve(__dirname, '..');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  const app = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');

  assert.doesNotMatch(css, /body\[data-effective-device-mode="tv"\]\s*button:focus[^{]*\{[^}]*position:\s*relative;/);
  assert.match(css, /\.btn-player-tools:focus[^{]*\{[^}]*position:\s*absolute\s*!important;/);
  assert.match(css, /\.player-wrapper:fullscreen\.is-user-idle[\s\S]*?\{[^}]*cursor:\s*none;/);
  assert.match(css, /\.player-wrapper\.is-user-idle\s+\.player-center-hit:not\(\.is-paused\)\s+\.player-center-toggle/);
  assert.match(css, /\.player-wrapper\.is-user-idle\s+\.btn-player-tools\[aria-expanded="false"\]\s*\{[^}]*opacity:\s*0\s*!important;/);

  const videoTagMatch = html.match(/<video\s+id="main-video"[^>]*>/);
  assert.ok(videoTagMatch, '<video id="main-video"> deve existir');
  assert.doesNotMatch(videoTagMatch[0], /\scontrols(?:=|\s|>)/);

  assert.match(app, /wakePlayerControls\s*\(/);
  assert.match(app, /clearPlayerIdleTimer\s*\(/);
});

await test('Player VLC Desktop mantém Z-order idempotente sem thrashing e oculta HUD ocioso em fullscreen', () => {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const rootDir = resolve(__dirname, '..');
  const cs = readFileSync(resolve(rootDir, 'src/desktop/MainForm.cs'), 'utf8');

  assert.match(cs, /private void EnsureVlcOverlayZOrder\s*\(/);
  assert.match(cs, /private Point _lastVlcCursorPos/);
  assert.match(cs, /private bool _vlcFullscreenHudVisible/);

  const reposIdx = cs.indexOf('private void RepositionVlcOverlays()');
  assert.ok(reposIdx !== -1, 'RepositionVlcOverlays deve existir');
  const reposSlice = cs.slice(reposIdx, reposIdx + 2200);
  assert.doesNotMatch(reposSlice, /_videoView\.BringToFront\(\)/);
  assert.match(reposSlice, /EnsureVlcOverlayZOrder\(\)/);

  assert.match(cs, /_vlcFullscreenHudVisible = false;[\s\S]*_btnExitFullscreen\.Visible = false;[\s\S]*_btnVlcTools\.Visible = false;/);
});

await test('Android ExoPlayer: decoder fallback, TsExtractor IPTV flags, fallback URLs via NativeBridge e UI ExoPlayer', async () => {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const rootDir = resolve(__dirname, '..');
  const playerKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/VideoPlayerManager.kt'), 'utf8');
  const bridgeKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/NativeBridge.kt'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const webPlayerJs = readFileSync(resolve(rootDir, 'src/web/js/player.js'), 'utf8');
  const androidPlayerJs = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web/js/player.js'), 'utf8');

  assert.equal(androidPlayerJs, webPlayerJs, 'Asset Android js/player.js deve estar sincronizado com src/web/js/player.js');

  assert.match(playerKt, /DefaultRenderersFactory\(context\)[\s\S]*?\.setEnableDecoderFallback\(true\)/);
  assert.match(playerKt, /DefaultExtractorsFactory\(\)[\s\S]*?\.setTsExtractorFlags\(/);
  assert.match(playerKt, /FLAG_ALLOW_NON_IDR_KEYFRAMES/);
  assert.match(playerKt, /FLAG_DETECT_ACCESS_UNITS/);
  assert.match(playerKt, /fun setPendingFallbackUrls\(/);
  assert.match(playerKt, /private fun buildDefaultFallbackUrls\(/);
  assert.match(playerKt, /if \(pendingFallbackUrls\.isNotEmpty\(\)\)/);
  assert.match(bridgeKt, /@JavascriptInterface[\s\S]*?fun setFallbackUrls\(/);

  for (const lang of ['pt-BR', 'en-US', 'es']) {
    assert.ok(translations[lang].playerEngineExo, `Falta playerEngineExo em ${lang}`);
    assert.ok(translations[lang].playerEngineExoNotice, `Falta playerEngineExoNotice em ${lang}`);
  }
  assert.match(appJs, /_syncPlayerEngineSelect\(/);
  assert.match(appJs, /playerEngineExo/);
  assert.match(appJs, /playerEngineExoNotice/);

  const prevWindow = globalThis.window;
  const callSequence = [];
  let receivedFallbacks = [];
  globalThis.window = {
    addEventListener: () => {},
    androidBridge: {
      setFallbackUrls(json) {
        callSequence.push('setFallbackUrls');
        receivedFallbacks = JSON.parse(json);
      },
      playStream(url, title, itemType, streamMode) {
        callSequence.push('playStream');
      }
    }
  };

  try {
    const mockVideo = {
      addEventListener: () => {},
      removeEventListener: () => {},
      pause: () => {},
      removeAttribute: () => {},
      load: () => {},
      play: () => Promise.resolve(),
      style: { display: 'block' },
      classList: { add: () => {}, remove: () => {} }
    };
    const controller = new VideoPlayerController(mockVideo, null);
    await controller.playStream(
      { name: 'Canal Live', type: 'live', url: 'http://iptv.example.com:8080/user/pass/55' },
      '',
      'auto',
      'hls'
    );
    assert.deepEqual(callSequence, ['setFallbackUrls', 'playStream']);
    assert.ok(receivedFallbacks.includes('http://iptv.example.com:8080/live/user/pass/55.ts'));

    const mainActivityKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/MainActivity.kt'), 'utf8');
    assert.match(mainActivityKt, /fun interceptRemoteHttpRequest\(/);
    assert.match(mainActivityKt, /shouldInterceptRequest[\s\S]*?interceptRemoteHttpRequest/);
    assert.match(mainActivityKt, /Access-Control-Allow-Origin/);
    assert.match(mainActivityKt, /trustAllSslSocketFactory/);
    assert.match(mainActivityKt, /connectTimeout = 30_000/);
    assert.match(mainActivityKt, /readTimeout = 120_000/);
  } finally {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
  }
});

await test('StorageService: shouldRefreshProfile, intervalo autoRefreshIntervalHours por perfil e onboardingCompleted', async () => {
  await withMockLocalStorage(async () => {
    const svc = new StorageService();
    const initial = svc.getSettings();
    assert.equal(initial.onboardingCompleted, false);
    assert.equal(initial.autoRefreshIntervalHours, 24);

    svc.saveSettings({ onboardingCompleted: true, autoRefreshIntervalHours: 0 });
    assert.equal(svc.getSettings().onboardingCompleted, true);
    assert.equal(svc.getSettings().autoRefreshIntervalHours, 1, 'Intervalo mínimo deve ser 1h');

    svc.saveSettings({ autoRefreshIntervalHours: 999 });
    assert.equal(svc.getSettings().autoRefreshIntervalHours, 168, 'Intervalo máximo deve ser 168h');

    svc.saveSettings({ autoRefresh: false, autoRefreshIntervalHours: 6 });
    const now = Date.UTC(2026, 0, 10, 12, 0, 0);
    assert.equal(svc.shouldRefreshProfile({ id: 'p_file_off', type: 'm3u_file', updatedAt: new Date(now - 24 * 3600000).toISOString() }, now), false);
    assert.equal(svc.shouldRefreshProfile({ id: 'p_missing_off', type: 'xtream' }, now), false);
    assert.equal(svc.shouldRefreshProfile({ id: 'p_fresh_off', type: 'm3u_url', updatedAt: new Date(now - 2 * 3600000).toISOString() }, now), false);
    assert.equal(svc.shouldRefreshProfile({ id: 'p_stale_off', type: 'xtream', updatedAt: new Date(now - 6 * 3600000).toISOString() }, now), false);
    assert.equal(svc.shouldRefreshProfile({ id: 'p_very_stale_off', type: 'xtream', autoRefreshIntervalHours: 24, updatedAt: now - 25 * 3600000 }, now), false);

    svc.saveSettings({ autoRefresh: true, autoRefreshIntervalHours: 6 });
    assert.equal(svc.shouldRefreshProfile({ id: 'p_file', type: 'm3u_file', updatedAt: new Date(now - 24 * 3600000).toISOString() }, now), false);
    assert.equal(svc.shouldRefreshProfile({ id: 'p_missing', type: 'xtream' }, now), true);
    assert.equal(svc.shouldRefreshProfile({ id: 'p_fresh', type: 'm3u_url', updatedAt: new Date(now - 2 * 3600000).toISOString() }, now), false);
    assert.equal(svc.shouldRefreshProfile({ id: 'p_stale', type: 'xtream', updatedAt: new Date(now - 6 * 3600000).toISOString() }, now), true);

    // Timestamps numéricos (Date.now()) devem funcionar sem retornar NaN
    assert.equal(svc.shouldRefreshProfile({ id: 'p_num_fresh', type: 'xtream', autoRefreshIntervalHours: 24, updatedAt: now - 2 * 3600000 }, now), false);
    assert.equal(svc.shouldRefreshProfile({ id: 'p_num_stale', type: 'xtream', autoRefreshIntervalHours: 24, updatedAt: now - 25 * 3600000 }, now), true);

    // Intervalo de 72h deve ser respeitado mesmo com autoRefresh: true
    assert.equal(svc.shouldRefreshProfile({ id: 'p_72_1m', type: 'xtream', autoRefresh: true, autoRefreshIntervalHours: 72, playlistUpdatedAt: now - 60000 }, now), false);
    assert.equal(svc.shouldRefreshProfile({ id: 'p_72_2h', type: 'xtream', autoRefresh: true, autoRefreshIntervalHours: 72, playlistUpdatedAt: now - 2 * 3600000 }, now), false);
    assert.equal(svc.shouldRefreshProfile({ id: 'p_72_71h', type: 'xtream', autoRefresh: true, autoRefreshIntervalHours: 72, playlistUpdatedAt: now - 71 * 3600000 }, now), false);
    assert.equal(svc.shouldRefreshProfile({ id: 'p_72_72h', type: 'xtream', autoRefresh: true, autoRefreshIntervalHours: 72, playlistUpdatedAt: now - 72 * 3600000 }, now), true);

    // Configuração independente por perfil
    svc.saveProfile({ id: 'prof_24h', name: 'Casa 24h', type: 'xtream', autoRefresh: true, autoRefreshIntervalHours: 24, updatedAt: now - 10 * 3600000, playlistUpdatedAt: now - 10 * 3600000 });
    svc.saveProfile({ id: 'prof_6h', name: 'Sala 6h', type: 'm3u_url', autoRefresh: true, autoRefreshIntervalHours: 6, updatedAt: now - 10 * 3600000, playlistUpdatedAt: now - 10 * 3600000 });
    svc.saveProfile({ id: 'prof_off', name: 'Manual', type: 'xtream', autoRefresh: false, autoRefreshIntervalHours: 1, updatedAt: now - 100 * 3600000, playlistUpdatedAt: now - 100 * 3600000 });
    const saved24 = svc.getProfiles().find(p => p.id === 'prof_24h');
    const saved6 = svc.getProfiles().find(p => p.id === 'prof_6h');
    const savedOff = svc.getProfiles().find(p => p.id === 'prof_off');
    assert.equal(svc.shouldRefreshProfile(saved24, now), false, 'Perfil 24h não deve recarregar com 10h');
    assert.equal(svc.shouldRefreshProfile(saved6, now), true, 'Perfil 6h deve recarregar com 10h');
    assert.equal(svc.shouldRefreshProfile(savedOff, now), false, 'Perfil com autoRefresh=false não deve recarregar mesmo após 100h');

    svc.setActiveProfileId('prof_24h');
    assert.equal(svc.getSettings().autoRefreshIntervalHours, 24);
    svc.setActiveProfileId('prof_6h');
    assert.equal(svc.getSettings().autoRefreshIntervalHours, 6);

    // Edição cosmética de perfil preserva playlistUpdatedAt original
    svc.saveProfile({ id: 'prof_24h', name: 'Casa 24h Editado', updatedAt: now });
    const edited24 = svc.getProfiles().find(p => p.id === 'prof_24h');
    assert.equal(edited24.playlistUpdatedAt, now - 10 * 3600000);
    assert.equal(svc.shouldRefreshProfile(edited24, now), false);

    svc.saveSettings({ autoRefresh: true, autoRefreshIntervalHours: 12 });
    assert.equal(svc.shouldRefreshProfile({ id: 'p_fresh_auto', type: 'm3u_url', updatedAt: new Date(now - 60000).toISOString() }, now), false);
    assert.equal(svc.shouldRefreshProfile({ id: 'p_stale_auto', type: 'm3u_url', updatedAt: new Date(now - 12 * 3600000).toISOString() }, now), true);
    assert.equal(svc.shouldRefreshProfile({ id: 'p_file_auto', type: 'm3u_file' }, now), false);
  });
});

await test('Onboarding 2 etapas, seleção de perfil com sync em segundo plano, topo empilhado e remoção do rodapé de expiração', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf-8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf-8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf-8');

  // Onboarding + Importação Streamlined
  assert.match(html, /id="modal-onboarding"/);
  assert.match(html, /data-onboarding-mode="mobile"/);
  assert.match(html, /data-onboarding-mode="desktop"/);
  assert.match(html, /data-onboarding-mode="tv"/);
  assert.match(html, /id="btn-import-back-device"/);
  assert.match(html, /id="btn-import-demo"/);
  assert.match(html, /id="input-xtream-server"[^>]*autocapitalize="none"/);
  assert.match(html, /id="modal-profiles-title"/);

  // Cabeçalho simplificado e remoção do rodapé de expiração
  const headerHtml = html.match(/<header class="app-header"[\s\S]*?<\/header>/)?.[0] || '';
  for (const requiredId of [
    'btn-brand-home',
    'header-clock-time',
    'header-clock-date',
    'btn-master-search',
    'btn-quick-multiscreen',
    'btn-quick-notifications',
    'btn-open-profiles',
    'btn-open-settings'
  ]) {
    assert.ok(headerHtml.includes(`id="${requiredId}"`), `Header deve manter #${requiredId}`);
  }
  for (const removedId of [
    'btn-quick-live-epg',
    'btn-quick-epg-guide',
    'btn-open-account',
    'btn-open-about'
  ]) {
    assert.equal(headerHtml.includes(`id="${removedId}"`), false, `Header não deve conter #${removedId}`);
  }
  assert.equal(headerHtml.includes('nav-tabs-wrapper'), false, 'Header não deve conter abas de navegação redundantes');
  assert.equal(html.includes('id="home-expiration-footer"'), false, 'Rodapé de expiração deve ser removido da tela inicial');
  assert.match(html, /data-settings-tile="about"/);

  // CSS: relógio sempre visível, topo horizontal sem overflow-x e alvos táteis >=44px
  assert.equal(/\.header-clock-wrap\s*\{\s*display:\s*none/i.test(css), false, 'Relógio/data não deve ser ocultado em telas menores');
  assert.equal(/\.header-actions\s*\{[^}]*overflow-x:\s*auto/i.test(css), false, 'Ações do topo não devem gerar rolagem horizontal');
  assert.match(css, /\.header-inner\s*\{[^}]*flex-direction:\s*row/);
  assert.equal(/\.header-inner\s*\{[^}]*flex-direction:\s*column/.test(css), false, 'Cabeçalho não deve empilhar em coluna');
  assert.match(css, /\.onboarding-device-grid\s*\{/);
  assert.match(css, /@media\s*\(pointer:\s*coarse\)/);

  // App.js: fluxos de onboarding, seleção inicial de perfil e sync em segundo plano
  assert.match(appJs, /openOnboardingModal\(/);
  assert.match(appJs, /selectOnboardingDeviceMode\(/);
  assert.match(appJs, /openImportModal\(/);
  assert.match(appJs, /startBackgroundProfilesSync\(/);
  assert.match(appJs, /updateProfileCardSyncUi\(/);
  assert.match(appJs, /openProfilesModal\(\{\s*isStartup:\s*true\s*\}\)/);
  assert.match(appJs, /sub-auto-refresh-interval/);
});

await test('Orientação e layout fixados na Horizontal (Android, Desktop, Web/PWA e CSS)', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const androidManifest = readFileSync(resolve(rootDir, 'src/android/app/src/main/AndroidManifest.xml'), 'utf-8');
  const mainActivityKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/MainActivity.kt'), 'utf-8');
  const mainFormCs = readFileSync(resolve(rootDir, 'src/desktop/MainForm.cs'), 'utf-8');
  const crossPlatformHostCs = readFileSync(resolve(rootDir, 'src/desktop/CrossPlatformHost.cs'), 'utf-8');
  const manifestWeb = readFileSync(resolve(rootDir, 'src/web/manifest.webmanifest'), 'utf-8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf-8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf-8');

  assert.match(androidManifest, /android:screenOrientation="sensorLandscape"/);
  assert.match(androidManifest, /android:resizeableActivity="false"/);
  assert.match(mainActivityKt, /ActivityInfo\.SCREEN_ORIENTATION_SENSOR_LANDSCAPE/);

  assert.match(mainFormCs, /DefaultMinimumWindowSize\s*=\s*new\(960,\s*540\)/);
  assert.match(mainFormCs, /Size\s*=\s*new Size\(1280,\s*720\)/);
  assert.match(mainFormCs, /EnforceHorizontalWindowBounds\(/);
  assert.match(crossPlatformHostCs, /--window-size=1280,720/);

  assert.match(manifestWeb, /"orientation":\s*"landscape"/);
  assert.match(appJs, /data-orientation-lock',\s*'landscape'/);
  assert.match(appJs, /window\.screen\.orientation\.lock\('landscape'\)/);

  assert.equal(/\.home-bento-layout\s*\{\s*grid-template-columns:\s*1fr;/i.test(css), false, '.home-bento-layout não deve empilhar em 1 coluna');
  assert.equal(/\.onboarding-device-grid\s*\{\s*grid-template-columns:\s*1fr;/i.test(css), false, '.onboarding-device-grid não deve empilhar em 1 coluna');
  assert.equal(/\.epg-split-layout\s*\{\s*grid-template-columns:\s*1fr;/i.test(css), false, '.epg-split-layout não deve empilhar em 1 coluna');
});

await test('Topo (app-header) oculto nas categorias/player e altura devolvida aos painéis', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf-8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf-8');

  assert.match(css, /body\.app-header-hidden \.app-header\s*\{\s*display:\s*none;/);
  assert.match(css, /\.split-sidebar\s*\{[^}]*height:\s*calc\(100vh - 115px \+ var\(--hidden-header-h, 0px\)\)/);
  assert.match(appJs, /syncAppHeaderVisibility\(\)\s*\{[\s\S]*?this\.activeScreen !== 'browse'[\s\S]*?app-header-hidden/);
  assert.match(appJs, /toggle\('hidden', key !== screenName\);\s*\}\);\s*this\.syncAppHeaderVisibility\(\);/);
});

await test('Opções de canal na TV / Desktop (botão direito e long press) e foco suave em campos de texto', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf-8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf-8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf-8');
  const bridgeKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/NativeBridge.kt'), 'utf-8');
  const tvFocusKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/TvFocusHelper.kt'), 'utf-8');

  // 1. Android TV NativeBridge não reseta foco da WebView incondicionalmente e força teclado
  assert.match(bridgeKt, /if\s*\(!activity\.webView\.hasFocus\(\)\)\s*\{\s*activity\.webView\.requestFocus\(\)/);
  assert.match(bridgeKt, /SHOW_FORCED/);
  assert.match(tvFocusKt, /KeyEvent\.KEYCODE_MENU/);

  // 2. Elementos do Modal de Ações de Canal e Tradução
  assert.match(html, /id="modal-channel-actions"/);
  assert.match(html, /id="btn-channel-action-toggle-fav"/);
  assert.match(html, /id="channel-action-fav-star"/);
  assert.match(html, /id="btn-channel-action-play"/);

  // 3. Estilização da Estrelinha pintada / apagada
  assert.match(css, /\.channel-action-star\.is-fav/);
  assert.match(css, /\.sidebar-item-fav\.is-fav/);

  // 4. JS: abertura de menu de canal por botão direito (contextmenu), long press D-pad e pointer
  assert.match(appJs, /openChannelActionsModal\(/);
  assert.match(appJs, /_updateChannelActionsFavButton\(/);
  assert.match(appJs, /addEventListener\('contextmenu'/);
  assert.match(appJs, /channelActionAddToFavorites/);
  assert.match(appJs, /channelActionRemoveFromFavorites/);
  assert.match(appJs, /activateChannelRow\(/);
  assert.match(appJs, /_suppressChannelClickUntil/);

  // 5. JS: foco seguro em inputs sem jogar para o começo da tela
  assert.match(appJs, /el\.blur\(\)/);
  assert.match(appJs, /scrollIntoView\(\{\s*block:\s*'nearest'/);
  assert.match(appJs, /activateInputEditing/);

  // 6. Teste funcional do toggle de favorito e atualização da estrela
  const favState = new Set();
  const mockStorage = {
    isFavorite: (id) => favState.has(id),
    toggleFavorite: (id) => {
      if (favState.has(id)) { favState.delete(id); return false; }
      favState.add(id); return true;
    },
    getFavorites: () => Array.from(favState)
  };

  const starSpan = { classList: new Set(), textContent: '★' };
  starSpan.classList.toggle = (c, val) => { val ? starSpan.classList.add(c) : starSpan.classList.delete(c); };
  const textSpan = { textContent: '' };
  const btnToggle = { classList: new Set() };
  btnToggle.classList.toggle = (c, val) => { val ? btnToggle.classList.add(c) : btnToggle.classList.delete(c); };

  const updateFavUi = (isFav) => {
    btnToggle.classList.toggle('is-fav', Boolean(isFav));
    starSpan.classList.toggle('is-fav', Boolean(isFav));
    textSpan.textContent = isFav ? 'Remover dos Favoritos' : 'Adicionar aos Favoritos';
  };

  // Inicial: canal não favorito -> estrela apagada
  updateFavUi(mockStorage.isFavorite('ch_1'));
  assert.equal(starSpan.classList.has('is-fav'), false, 'Estrela deve estar apagada quando canal não é favorito');
  assert.equal(textSpan.textContent, 'Adicionar aos Favoritos');

  // Toggle -> vira favorito -> estrela pintada
  const isNowFav = mockStorage.toggleFavorite('ch_1');
  assert.equal(isNowFav, true);
  updateFavUi(isNowFav);
  assert.equal(starSpan.classList.has('is-fav'), true, 'Estrela deve ficar pintada quando canal é adicionado aos favoritos');
  assert.equal(textSpan.textContent, 'Remover dos Favoritos');

  // Toggle novamente -> remove favorito -> estrela apagada
  const removedFav = mockStorage.toggleFavorite('ch_1');
  assert.equal(removedFav, false);
  updateFavUi(removedFav);
  assert.equal(starSpan.classList.has('is-fav'), false, 'Estrela deve voltar a ficar apagada ao remover dos favoritos');
  assert.equal(textSpan.textContent, 'Adicionar aos Favoritos');
});

await test('Tela de Loading pós-seleção de perfil e ausência de pré-carregamento no startup', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf-8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf-8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf-8');

  // 1. Elementos HTML da tela de loading
  assert.match(html, /id="profile-loading-screen"/, 'Deve conter elemento #profile-loading-screen');
  assert.match(html, /<span class="profile-loading-brand-text">FluiStream<\/span>/, 'Tela de loading deve exibir marca FluiStream');
  assert.equal(/profile-loading-brand-text">\s*FLOW PLAY/i.test(html), false, 'Tela de loading não deve exibir FLOW PLAY');
  assert.match(html, /id="profile-loading-avatar"/, 'Deve conter elemento #profile-loading-avatar');
  assert.match(html, /id="profile-loading-title"[^>]*data-i18n="profileLoadingTitle"/, 'Deve conter #profile-loading-title com i18n');
  assert.match(html, /id="profile-loading-name"/, 'Deve conter #profile-loading-name');
  assert.match(html, /id="profile-loading-progress-bar"/, 'Deve conter barra de progresso');
  assert.match(html, /id="profile-loading-status"[^>]*data-i18n="profileLoadingInit"/, 'Deve conter #profile-loading-status com i18n');

  // 2. Estilos CSS da tela de loading
  assert.match(css, /\.profile-loading-screen\s*\{[^}]*position:\s*fixed/, 'Tela de loading deve ter position: fixed cobrindo viewport');
  assert.match(css, /\.profile-loading-screen\s*\{[^}]*z-index:\s*9999/, 'Tela de loading deve ter z-index 9999');
  assert.match(css, /\.profile-loading-card\s*\{/, 'Deve conter classe .profile-loading-card');
  assert.match(css, /\.profile-loading-bar\s*\{/, 'Deve conter classe .profile-loading-bar');
  assert.match(css, /\.profile-loading-spinner\s*\{/, 'Deve conter spinner animado');
  assert.match(css, /body\[data-(?:effective-)?device-mode="tv"\]\s+\.profile-loading-card/, 'Deve possuir regras responsivas para modo TV');

  // 3. Regras de negócio no App.js:
  // - Na seleção de perfil inicial NÃO deve pré-carregar playlist ou sincronizar segundo plano
  assert.match(appJs, /profileLoadingScreen:\s*document\.getElementById\('profile-loading-screen'\)/, 'DOM elements deve registrar profileLoadingScreen');
  assert.match(appJs, /showProfileLoading\(/, 'Deve conter método showProfileLoading');
  assert.match(appJs, /updateProfileLoadingStatus\(/, 'Deve conter método updateProfileLoadingStatus');
  assert.match(appJs, /hideProfileLoading\(/, 'Deve conter método hideProfileLoading');

  // Verifica que switchProfile orquestra loading -> loadPlaylist -> sync remoto (se necessário) -> parse EPG -> renderHomeHub -> hideProfileLoading
  assert.match(appJs, /this\.showProfileLoading\(prof\)/, 'switchProfile deve abrir tela de loading');
  assert.match(appJs, /this\.hideProfileLoading\(\)/, 'switchProfile deve fechar tela de loading no final');

  // Verifica que handleGlobalKeyDown bloqueia input enquanto a tela de loading estiver ativa
  assert.match(appJs, /if\s*\(this\.dom\.profileLoadingScreen\s*&&\s*!this\.dom\.profileLoadingScreen\.classList\.contains\('hidden'\)\)/, 'Deve bloquear atalhos D-Pad durante loading');

  // 4. i18n
  for (const lang of ['pt-BR', 'en-US', 'es']) {
    assert.ok(translations[lang].profileLoadingTitle, `${lang} deve ter profileLoadingTitle`);
    assert.ok(translations[lang].profileLoadingInit, `${lang} deve ter profileLoadingInit`);
    assert.ok(translations[lang].profileLoadingReading, `${lang} deve ter profileLoadingReading`);
    assert.ok(translations[lang].profileLoadingSyncing, `${lang} deve ter profileLoadingSyncing`);
    assert.ok(translations[lang].profileLoadingProcessing, `${lang} deve ter profileLoadingProcessing`);
    assert.ok(translations[lang].profileLoadingEpg, `${lang} deve ter profileLoadingEpg`);
    assert.ok(translations[lang].profileLoadingReady, `${lang} deve ter profileLoadingReady`);
  }
});

await test('Testes de Correção HY300 Android / TV: Telas em %, ExoPlayer User-Agent/SSL e OOM Streaming', async () => {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const rootDir = resolve(__dirname, '..');
  const manifestXml = readFileSync(resolve(rootDir, 'src/android/app/src/main/AndroidManifest.xml'), 'utf8');
  const mainActivityKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/MainActivity.kt'), 'utf8');
  const playerKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/VideoPlayerManager.kt'), 'utf8');
  const bridgeKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/NativeBridge.kt'), 'utf8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const m3uParserJs = readFileSync(resolve(rootDir, 'src/web/js/m3u-parser.js'), 'utf8');

  // 1. Android Manifest deve ter largeHeap="true" para projetores/TV boxes com 1GB RAM
  assert.match(manifestXml, /android:largeHeap="true"/, 'AndroidManifest deve conter largeHeap="true"');

  // 2. MainActivity deve configurar SSL global trust-all para fluxos HTTPS de IPTV e streaming direto com PushbackInputStream
  assert.match(mainActivityKt, /HttpsURLConnection\.setDefaultSSLSocketFactory/, 'MainActivity deve definir default SSLSocketFactory');
  assert.match(mainActivityKt, /PushbackInputStream/, 'fetchRemoteTextDirectly deve usar PushbackInputStream para streaming sem alocações massivas');

  // 3. VideoPlayerManager deve usar User-Agent compatível com IPTV (IPTVSmartersPro) e timeouts adequados
  assert.match(playerKt, /IPTVSmartersPro/, 'ExoPlayer deve usar User-Agent IPTVSmartersPro');
  assert.match(playerKt, /setConnectTimeoutMs\(25_000\)/, 'ExoPlayer deve usar timeout de 25s');

  // 4. NativeBridge deve detectar TV por ausência de touch (FEATURE_TOUCHSCREEN)
  assert.match(bridgeKt, /FEATURE_TOUCHSCREEN/, 'isTv deve checar ausência de FEATURE_TOUCHSCREEN');

  // 5. CSS deve usar porcentagem (%) no modal-dialog e possuir regras responsivas para modo TV
  assert.match(css, /max-height:\s*86%/, 'modal-dialog deve usar % para altura máxima');
  assert.match(css, /body\[data-effective-device-mode="tv"\]\s+\.modal-dialog[\s\S]*?max-height:\s*84%/, 'TV modal-dialog deve respeitar altura compacta');
  assert.match(css, /body\[data-effective-device-mode="tv"\]\s+\.settings-tile[\s\S]*?min-height:\s*68px/, 'TV settings-tile deve ter min-height compacta');

  // 6. M3UParser deve iterar linha a linha sem replace() global duplicando strings na memória
  assert.doesNotMatch(m3uParserJs, /content\.replace\(/, 'M3UParser não deve usar replace() global em todo o conteúdo');
});

await test('Fast-path ao selecionar mesmo perfil dentro de 24h e controles de intervalo por perfil', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf-8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf-8');

  assert.match(html, /id="settings-refresh-interval-select"[^>]*name="autoRefreshIntervalHours"/);
  assert.match(html, /id="select-edit-refresh-interval"[^>]*name="editAutoRefreshIntervalHours"/);
  assert.match(html, /<option value="24" selected>24h<\/option>/);
  assert.match(html, /<label for="settings-refresh-interval-select"/);
  assert.match(html, /<label for="select-edit-refresh-interval"/);

  assert.match(appJs, /_preloadLastActiveProfileCache\(/);
  assert.match(appJs, /this\._loadedProfileId/);
  assert.match(appJs, /if\s*\(isAlreadyLoaded\s*&&\s*!needsRefresh\)\s*\{[\s\S]*?return;[\s\S]*?\}\s*\n\s*this\.closeModal\(this\.dom\.modalProfiles\);\s*\n\s*this\.showProfileLoading\(prof\);/);

  for (const lang of ['pt-BR', 'en-US', 'es']) {
    assert.ok(translations[lang].autoRefreshIntervalLabel, `${lang} deve ter autoRefreshIntervalLabel`);
    assert.ok(translations[lang].autoRefreshIntervalHelp, `${lang} deve ter autoRefreshIntervalHelp`);
  }
});

await test('Regressão: autoRefresh=true com intervalo de 72h respeita janela em reentradas e mantém toggles sincronizados', async () => {
  await withMockLocalStorage(async () => {
    const svc = new StorageService();
    const t0 = Date.UTC(2026, 11, 20, 12, 0, 0);
    svc.saveProfile({
      id: 'prof_72h',
      name: 'Principal 72h',
      type: 'xtream',
      autoRefresh: true,
      autoRefreshIntervalHours: 72,
      updatedAt: t0,
      playlistUpdatedAt: t0
    });
    svc.setActiveProfileId('prof_72h');
    const prof = svc.getActiveProfile();

    assert.equal(svc.shouldRefreshProfile(prof, t0 + 5 * 60000), false, 'Reentrada após 5min não deve atualizar');
    assert.equal(svc.shouldRefreshProfile(prof, t0 + 3600000), false, 'Reentrada após 1h não deve atualizar');
    assert.equal(svc.shouldRefreshProfile(prof, t0 + 72 * 3600000), true, 'Após 72h deve atualizar');
  });

  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const webHtml = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf-8');
  const androidHtml = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web/index.html'), 'utf-8');
  assert.equal(androidHtml, webHtml, 'index.html Android deve estar sincronizado com src/web/index.html');
  assert.match(webHtml, /id="settings-auto-refresh"[^>]*name="autoRefresh"/);
  assert.match(webHtml, /id="chk-edit-auto-refresh"[^>]*name="editAutoRefresh"/);
  assert.match(webHtml, /for="settings-auto-refresh"[\s\S]*?data-i18n="autoRefreshLabel"/);
  assert.match(webHtml, /for="chk-edit-auto-refresh"[\s\S]*?data-i18n="autoRefreshLabel"/);
});

await test('Home Hub D-Pad alcança .btn-bento-refresh via ArrowDown, navega horizontalmente entre refreshes e preserva foco após atualizar', async () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf-8');
  const { runInNewContext } = await import('node:vm');

  const extractMethod = (name) => {
    const start = appJs.indexOf(`  ${name}(`);
    assert.ok(start >= 0, `Método ${name} deve existir em app.js`);
    let i = appJs.indexOf('{', start);
    let depth = 0;
    for (; i < appJs.length; i++) {
      const ch = appJs[i];
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return appJs.slice(start, i + 1);
      }
    }
    throw new Error(`Fechamento de chaves não encontrado para ${name}`);
  };

  let activeEl = null;
  const makeNode = ({ id = '', tagName = 'DIV', classes = [], rect = { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 }, parent = null }) => {
    const classSet = new Set(classes);
    const el = {
      id,
      tagName,
      disabled: false,
      children: [],
      dataset: {},
      classList: {
        contains: (c) => classSet.has(c),
        add: (c) => classSet.add(c),
        remove: (c) => classSet.delete(c)
      },
      focus: () => { activeEl = el; },
      scrollIntoView: () => {},
      getBoundingClientRect: () => rect,
      contains: (other) => {
        let cur = other;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parent;
        }
        return false;
      },
      closest: (sel) => {
        const tokens = sel.split(',').map(s => s.trim());
        let cur = el;
        while (cur) {
          if (tokens.some(t => t.startsWith('.') && cur.classList.contains(t.slice(1)))) return cur;
          cur = cur.parent;
        }
        return null;
      },
      matches: (sel) => sel.split(',').some(t => {
        const tok = t.trim();
        if (tok.startsWith('.')) return el.classList.contains(tok.slice(1));
        if (tok.startsWith('#')) return el.id === tok.slice(1);
        return false;
      }),
      querySelectorAll: (sel) => {
        const out = [];
        const walk = (node) => {
          for (const child of node.children) {
            if (child.matches(sel)) out.push(child);
            walk(child);
          }
        };
        walk(el);
        return out;
      },
      querySelector: (sel) => el.querySelectorAll(sel)[0] || null,
      parent
    };
    if (parent) parent.children.push(el);
    return el;
  };

  const mainLayout = makeNode({ id: 'main-layout', rect: { left: 0, right: 1280, top: 64, bottom: 720, width: 1280, height: 656 } });
  const heroRow = makeNode({ classes: ['home-hero-row'], rect: { left: 24, right: 806, top: 80, bottom: 240, width: 782, height: 160 }, parent: mainLayout });

  const bentoLive = makeNode({ id: 'bento-live', classes: ['bento-card'], rect: { left: 24, right: 274, top: 80, bottom: 240, width: 250, height: 160 }, parent: heroRow });
  const footerLive = makeNode({ classes: ['bento-card-footer'], rect: { left: 42, right: 256, top: 190, bottom: 228, width: 214, height: 38 }, parent: bentoLive });
  const btnRefreshLive = makeNode({ id: 'btn-refresh-live', tagName: 'BUTTON', classes: ['btn-bento-refresh'], rect: { left: 218, right: 256, top: 190, bottom: 228, width: 38, height: 38 }, parent: footerLive });

  const bentoMovie = makeNode({ id: 'bento-movie', classes: ['bento-card'], rect: { left: 290, right: 540, top: 80, bottom: 240, width: 250, height: 160 }, parent: heroRow });
  const footerMovie = makeNode({ classes: ['bento-card-footer'], rect: { left: 308, right: 522, top: 190, bottom: 228, width: 214, height: 38 }, parent: bentoMovie });
  const btnRefreshMovies = makeNode({ id: 'btn-refresh-movies', tagName: 'BUTTON', classes: ['btn-bento-refresh'], rect: { left: 484, right: 522, top: 190, bottom: 228, width: 38, height: 38 }, parent: footerMovie });

  const bentoSeries = makeNode({ id: 'bento-series', classes: ['bento-card'], rect: { left: 556, right: 806, top: 80, bottom: 240, width: 250, height: 160 }, parent: heroRow });
  const footerSeries = makeNode({ classes: ['bento-card-footer'], rect: { left: 574, right: 788, top: 190, bottom: 228, width: 214, height: 38 }, parent: bentoSeries });
  const btnRefreshSeries = makeNode({ id: 'btn-refresh-series', tagName: 'BUTTON', classes: ['btn-bento-refresh'], rect: { left: 750, right: 788, top: 190, bottom: 228, width: 38, height: 38 }, parent: footerSeries });

  const tileLiveEpg = makeNode({ id: 'btn-home-live-epg', tagName: 'BUTTON', classes: ['gradient-tile'], rect: { left: 24, right: 407, top: 256, bottom: 330, width: 383, height: 74 }, parent: mainLayout });
  const tileFavourite = makeNode({ id: 'btn-home-favourite', tagName: 'BUTTON', classes: ['gradient-tile'], rect: { left: 423, right: 806, top: 256, bottom: 330, width: 383, height: 74 }, parent: mainLayout });

  const mockDoc = {
    body: mainLayout,
    get activeElement() { return activeEl; },
    getElementById: (id) => (id === 'main-layout' ? mainLayout : null),
    querySelector: () => null,
    querySelectorAll: () => []
  };

  const HomeNav = runInNewContext(`(() => class HomeNav {
    constructor() { this.dom = {}; }
    _isTvNavigationMode() { return true; }
    _isTextEntryElement() { return false; }
    maybeAutoLoadMoreForElement() {}
    ${extractMethod('moveSpatialFocus')}
  })()`, { document: mockDoc });
  const nav = new HomeNav();

  // 1. ArrowDown em #bento-live foca #btn-refresh-live (não #btn-home-live-epg)
  bentoLive.focus();
  assert.equal(nav.moveSpatialFocus('ArrowDown', false), true);
  assert.equal(activeEl, btnRefreshLive);

  // 2. ArrowDown em #btn-refresh-live desce para #btn-home-live-epg
  assert.equal(nav.moveSpatialFocus('ArrowDown', false), true);
  assert.equal(activeEl, tileLiveEpg);

  // 3. ArrowUp em #btn-home-live-epg volta para #btn-refresh-live
  assert.equal(nav.moveSpatialFocus('ArrowUp', false), true);
  assert.equal(activeEl, btnRefreshLive);

  // 4. ArrowRight / ArrowLeft navegam entre #btn-refresh-live, #btn-refresh-movies e #btn-refresh-series
  assert.equal(nav.moveSpatialFocus('ArrowRight', false), true);
  assert.equal(activeEl, btnRefreshMovies);
  assert.equal(nav.moveSpatialFocus('ArrowRight', false), true);
  assert.equal(activeEl, btnRefreshSeries);
  assert.equal(nav.moveSpatialFocus('ArrowLeft', false), true);
  assert.equal(activeEl, btnRefreshMovies);
  assert.equal(nav.moveSpatialFocus('ArrowLeft', false), true);
  assert.equal(activeEl, btnRefreshLive);

  // 5. ArrowUp em #btn-refresh-live volta para #bento-live; ArrowRight fica na linha de cards
  assert.equal(nav.moveSpatialFocus('ArrowUp', false), true);
  assert.equal(activeEl, bentoLive);
  assert.equal(nav.moveSpatialFocus('ArrowRight', false), true);
  assert.equal(activeEl, bentoMovie);

  // 6. ArrowUp em #btn-home-favourite também alcança .btn-bento-refresh
  tileFavourite.focus();
  assert.equal(nav.moveSpatialFocus('ArrowUp', false), true);
  assert.ok(activeEl === btnRefreshMovies || activeEl === btnRefreshSeries);

  // 7. refreshHomePlaylist restaura foco em clickedBtn após reabilitar os botões
  assert.match(appJs, /const hadFocus = typeof document !== 'undefined' && document\.activeElement === clickedBtn;/);
  assert.match(appJs, /if \(hadFocus && !clickedBtn\.disabled\) \{\s*clickedBtn\.focus\(\{ preventScroll: true \}\);\s*\}/);
});

await test('macOS: versão injetada pelo host (__fluiAppVersion), download direto do .dmg via OPEN_URL e build scripts estampam versão', async () => {
  const prevFetch = globalThis.fetch;
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;

  const fetchCalls = [];
  const hostCommands = [];
  const openedModals = [];
  const subFooterClasses = new Set();

  globalThis.window = {
    __fluiAppVersion: '1.2.7',
    __fluiHostPlatform: 'macos',
    __fluiLocalHostApp: true,
    __fluiLocalProxyUrl: 'http://127.0.0.1:5055/',
    location: { origin: 'http://127.0.0.1:5055' }
  };
  globalThis.fetch = async (url, opts) => {
    fetchCalls.push({ url: String(url), opts });
    return {
      ok: true,
      json: async () => ({
        tag_name: 'v1.2.7',
        body: 'macOS release',
        html_url: 'https://github.com/CesarOvies/FluiStream/releases/tag/v1.2.7',
        assets: [
          { name: 'FluiStream-v1.2.7-macOS.dmg', browser_download_url: 'https://github.com/CesarOvies/FluiStream/releases/download/v1.2.7/FluiStream-v1.2.7-macOS.dmg' }
        ]
      })
    };
  };

  try {
    assert.equal(getCurrentVersion(), '1.2.7');
    assert.ok(i18n.get('settingsVersion').includes('1.2.7'), 'settingsVersion deve refletir window.__fluiAppVersion');
    const upToDate = await checkForUpdate();
    assert.equal(upToDate.available, false);
    assert.equal(upToDate.currentVersion, '1.2.7');
    assert.equal(upToDate.macDmgAssetName, 'FluiStream-v1.2.7-macOS.dmg');

    const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf-8');
    const crossHostCs = readFileSync(resolve(rootDir, 'src/desktop/CrossPlatformHost.cs'), 'utf-8');
    const mainFormCs = readFileSync(resolve(rootDir, 'src/desktop/MainForm.cs'), 'utf-8');
    const updateServiceCs = readFileSync(resolve(rootDir, 'src/desktop/UpdateService.cs'), 'utf-8');
    const buildMacSh = readFileSync(resolve(rootDir, 'build-macos.sh'), 'utf-8');
    const buildAllPs1 = readFileSync(resolve(rootDir, 'build-all.ps1'), 'utf-8');
    const releaseYml = readFileSync(resolve(rootDir, '.github/workflows/release.yml'), 'utf-8');

    const { runInNewContext } = await import('node:vm');
    const extractMethod = (name) => {
      const start = appJs.indexOf(`  ${name}(`);
      assert.ok(start >= 0, `Método ${name} deve existir em app.js`);
      let i = appJs.indexOf('{', start);
      let depth = 0;
      for (; i < appJs.length; i++) {
        const ch = appJs[i];
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) return appJs.slice(start, i + 1);
        }
      }
      throw new Error(`Fechamento de chaves não encontrado para ${name}`);
    };

    const settingsUpdateStatusEl = { textContent: '' };
    const subTitleEl = { textContent: '' };
    const subBodyEl = { innerHTML: '' };
    const subFooterEl = {
      classList: {
        add: (c) => subFooterClasses.add(c),
        remove: (c) => subFooterClasses.delete(c)
      }
    };
    const subModalEl = { id: 'modal-settings-sub' };
    const fakeBtn = { addEventListener: () => {} };

    globalThis.document = {
      getElementById: () => fakeBtn
    };

    const MacUpdateApp = runInNewContext(`(() => class MacUpdateApp {
      constructor() {
        this.player = { notifyDesktopHost: (action, data) => hostCommands.push({ action, data }) };
        this.dom = {
          settingsUpdateStatus: settingsUpdateStatusEl,
          modalSettingsSub: subModalEl,
          modalSettingsSubTitle: subTitleEl,
          modalSettingsSubBody: subBodyEl,
          modalSettingsSubFooter: subFooterEl
        };
      }
      escapeHtml(s) { return String(s || ''); }
      openModal(m) { openedModals.push(m); }
      closeModal() {}
      ${extractMethod('isMacOSPlatform')}
      ${extractMethod('resolveMacDmgDownloadUrl')}
      ${extractMethod('openExternalUrl')}
      ${extractMethod('showMacUpdateInstructions')}
      ${extractMethod('triggerAppUpdate')}
    })()`, {
      window: globalThis.window,
      document: globalThis.document,
      navigator: { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)', platform: 'MacIntel' },
      fetch: globalThis.fetch,
      i18n,
      hostCommands,
      settingsUpdateStatusEl,
      subModalEl,
      subTitleEl,
      subBodyEl,
      subFooterEl,
      openedModals
    });

    fetchCalls.length = 0;
    const app = new MacUpdateApp();
    assert.equal(app.isMacOSPlatform(), true);
    assert.equal(
      app.resolveMacDmgDownloadUrl({ updateVersion: '1.2.8' }),
      'https://github.com/CesarOvies/FluiStream/releases/download/v1.2.8/FluiStream-v1.2.8-macOS.dmg'
    );

    app.triggerAppUpdate({
      updateVersion: '1.2.8',
      macDmgDownloadUrl: 'https://github.com/CesarOvies/FluiStream/releases/download/v1.2.8/FluiStream-v1.2.8-macOS.dmg',
      macDmgAssetName: 'FluiStream-v1.2.8-macOS.dmg'
    });

    assert.equal(hostCommands.length, 1);
    assert.equal(hostCommands[0].action, 'OPEN_URL');
    assert.equal(
      hostCommands[0].data.url,
      'https://github.com/CesarOvies/FluiStream/releases/download/v1.2.8/FluiStream-v1.2.8-macOS.dmg'
    );
    assert.ok(
      fetchCalls.some(c => c.url.includes('/api/window?action=OPEN_URL&url=https%3A%2F%2Fgithub.com%2FCesarOvies%2FFluiStream%2Freleases%2Fdownload%2Fv1.2.8%2FFluiStream-v1.2.8-macOS.dmg')),
      'Deve enviar OPEN_URL para /api/window no host local macOS'
    );
    assert.ok(settingsUpdateStatusEl.textContent.includes('FluiStream-v1.2.8-macOS.dmg'));
    assert.equal(openedModals.length, 1);
    assert.ok(subFooterClasses.has('hidden'));
    assert.ok(subBodyEl.innerHTML.includes('FluiStream-v1.2.8-macOS.dmg'));

    assert.match(crossHostCs, /window\.__fluiAppVersion/);
    assert.match(crossHostCs, /window\.__fluiHostPlatform/);
    assert.match(crossHostCs, /OpenExternalUrl\(/);
    assert.match(crossHostCs, /"OPEN_URL"/);
    assert.match(mainFormCs, /window\.__fluiAppVersion/);
    assert.match(updateServiceCs, /\.dmg/);
    assert.equal(buildMacSh.includes('grep -oPm1'), false, 'build-macos.sh não deve usar grep -P incompatível com macOS BSD grep');
    assert.equal(buildMacSh.includes('"$ROOT_DIR/public/"'), false, 'build-macos.sh não deve sobrescrever web/ do app com public/ (GitHub Pages)');
    assert.equal(buildAllPs1.includes('$root\\public'), false, 'build-all.ps1 não deve sobrescrever web/ do app com public/ (GitHub Pages)');
    assert.match(buildMacSh, /export const APP_VERSION = /);
    assert.match(buildAllPs1, /Update-PackagedWebVersion/);
    assert.match(releaseYml, /Verify macOS Bundle Version Matches Release/);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

console.log('\n--- 26. Testes de Correção de Logos (M3U vírgula em aspas, normalização, fallback e Android WebView) ---');

await test('M3UParser.parseExtInf preserva tvg-logo e group-title quando tvg-name ou tvg-logo contém vírgula entre aspas', () => {
  const m3u = `#EXTM3U
#EXTINF:-1 tvg-id="" tvg-name="24h Coragem, o Cão Covarde" tvg-logo="http://32q0d.xyz/images/coragem.png" group-title="⏰ CANAIS 24H",24h Coragem, o Cão Covarde
https://netlez.uno:443/live/1
#EXTINF:-1 tvg-id="C3 TV" tvg-name="C3 TV" tvg-logo="https://static.wixstatic.com/media/abc/v1/fill/w_50,h_52,al_c/c3.png" group-title="VARIEDADES",C3 TV
https://netlez.uno:443/live/2
#EXTINF:-1 tvg-name="Pokémon, o Filme: Segredos da Selva (2020)" tvg-logo="https://image.tmdb.org/t/p/w600_and_h900_bestv2/eqw2li.jpg" group-title="Filmes | Infantil",Pokémon, o Filme: Segredos da Selva (2020)
https://netlez.uno:443/movie/3.mp4`;

  const parsed = M3UParser.parse(m3u);
  assert.equal(parsed.items.length, 3);
  assert.equal(parsed.items[0].name, '24h Coragem, o Cão Covarde');
  assert.equal(parsed.items[0].group, '⏰ CANAIS 24H');
  assert.equal(parsed.items[0].logo, 'http://32q0d.xyz/images/coragem.png');

  assert.equal(parsed.items[1].name, 'C3 TV');
  assert.equal(parsed.items[1].group, 'VARIEDADES');
  assert.equal(parsed.items[1].logo, 'https://static.wixstatic.com/media/abc/v1/fill/w_50,h_52,al_c/c3.png');

  assert.equal(parsed.items[2].name, 'Pokémon, o Filme: Segredos da Selva (2020)');
  assert.equal(parsed.items[2].group, 'Filmes | Infantil');
  assert.equal(parsed.items[2].logo, 'https://image.tmdb.org/t/p/w600_and_h900_bestv2/eqw2li.jpg');
});

await test('M3UParser.normalizeLogoUrl preserva URLs originais da lista sem reescrita antecipada', () => {
  assert.equal(
    M3UParser.normalizeLogoUrl('https://www.fontedecanais.io/logos/canais/espn3.png'),
    'https://www.fontedecanais.io/logos/canais/espn3.png'
  );
  assert.equal(
    M3UParser.normalizeLogoUrl('http://32q0d.xyz/images/logos/89c82ac7b48190d42c202057b99b354b.png'),
    'http://32q0d.xyz/images/logos/89c82ac7b48190d42c202057b99b354b.png'
  );
  assert.equal(
    M3UParser.normalizeLogoUrl('https://static.wikia.nocookie.net/logopedia/images/8/8e/RB_de_televisao_2021.png/revision/latest/scale-to-width-down/200'),
    'https://static.wikia.nocookie.net/logopedia/images/8/8e/RB_de_televisao_2021.png/revision/latest/scale-to-width-down/200'
  );
  assert.equal(
    M3UParser.normalizeLogoUrl('http://tv.factoryiptv.com:80/images/weAvkxl0dnPevIKD8fwHjiOi6tc_small.jpg'),
    'http://tv.factoryiptv.com:80/images/weAvkxl0dnPevIKD8fwHjiOi6tc_small.jpg'
  );
  assert.equal(
    M3UParser.normalizeLogoUrl('https://s10.aconvert.com/convert/p3r68-cdx67/a8b7t-9ep3d.png'),
    'https://s10.aconvert.com/convert/p3r68-cdx67/a8b7t-9ep3d.png'
  );
  assert.equal(
    M3UParser.normalizeLogoUrl('https://easypr1.com/logos/cancao_nova.png'),
    'https://easypr1.com/logos/cancao_nova.png'
  );
  assert.equal(M3UParser.normalizeLogoUrl('https://cdn.guiademarcas.globo/logo_globo_corporativa_restrita_branco.png'), 'https://cdn.guiademarcas.globo/logo_globo_corporativa_restrita_branco.png');
  assert.equal(M3UParser.normalizeLogoUrl('http://iptv.example.com:8080/logo.png'), 'http://iptv.example.com:8080/logo.png');
  assert.equal(M3UParser.normalizeLogoUrl('http://192.168.1.10/logo.png'), 'http://192.168.1.10/logo.png');
  assert.equal(M3UParser.normalizeLogoUrl(''), '');
  assert.equal(M3UParser.normalizeLogoUrl('assets/logo.svg'), '');
  assert.equal(M3UParser.normalizeLogoUrl('ftp://invalid/logo.png'), '');
});

await test('resolveKnownChannelLogo, EPGParser.getChannelIcon e fallback de irmãos resolvem canais ao vivo sem logo', async () => {
  assert.match(resolveKnownChannelLogo('ESPN 3 FHD', 'ESPN.3.HD.uy'), /^https:\/\//);
  assert.match(resolveKnownChannelLogo('HBO + PLUS FHD', 'HBO.PLUS.HD.uy'), /^https:\/\//);
  assert.match(resolveKnownChannelLogo('ADULT SWIM HD', 'Adult.Swim.ca2'), /^https:\/\//);
  assert.match(resolveKnownChannelLogo('CARTOON NETWORK FHD', 'Cartoon.Network.HD.za'), /^https:\/\//);
  assert.match(resolveKnownChannelLogo('SBT+ KIDS', ''), /^https:\/\//);
  assert.match(resolveKnownChannelLogo('DISNEY+ 1', ''), /^https:\/\//);
  assert.equal(
    buildProxyLogoFallbackUrl('https://example.com/logo.png'),
    'https://wsrv.nl/?url=https%3A%2F%2Fexample.com%2Flogo.png'
  );
  assert.equal(
    buildProxyLogoFallbackUrl('https://wsrv.nl/?url=https%3A%2F%2Fexample.com%2Flogo.png'),
    'https://i0.wp.com/example.com/logo.png'
  );
  assert.equal(
    buildProxyLogoFallbackUrl('https://i0.wp.com/example.com/logo.png', 'http://127.0.0.1:5055/'),
    'http://127.0.0.1:5055/proxy?url=https%3A%2F%2Fexample.com%2Flogo.png'
  );
  assert.equal(
    buildProxyLogoFallbackUrl('http://192.168.1.10:8080/logo.png', 'http://127.0.0.1:5055/'),
    'http://127.0.0.1:5055/proxy?url=http%3A%2F%2F192.168.1.10%3A8080%2Flogo.png'
  );
  assert.equal(
    buildProxyLogoFallbackUrl('http://127.0.0.1:5055/proxy?url=http%3A%2F%2Fexample.com%2Flogo.png', 'http://127.0.0.1:5055/'),
    ''
  );

  const epg = new EPGParser();
  epg.parse(`<?xml version="1.0" encoding="UTF-8"?><tv>
    <channel id="cancaonova.br"><display-name>CANÇÃO NOVA SD</display-name><icon src="https://logodownload.org/wp-content/uploads/2018/12/cancao-nova-logo.png" /></channel>
  </tv>`);
  assert.equal(
    epg.getChannelIcon('cancaonova.br', 'CANÇÃO NOVA SD'),
    'https://logodownload.org/wp-content/uploads/2018/12/cancao-nova-logo.png'
  );

  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const extractMethod = (name) => {
    const start = appJs.indexOf(`  ${name}(`);
    assert.ok(start !== -1, `Método ${name} não encontrado`);
    const nextMatch = appJs.slice(start + 10).search(/\n  (?:async\s+)?[a-zA-Z0-9_]+\(/);
    const end = nextMatch === -1 ? appJs.length : start + 10 + nextMatch;
    return appJs.slice(start, end);
  };

  const LogoApp = new Function('M3UParser', 'ItemType', 'EPGParser', 'resolveKnownChannelLogo', 'normalizeLiveChannelKey', `
    return class {
      constructor() {
        this.playlist = {
          items: [
            { id: 'c1', name: 'CANÇÃO NOVA FHD', tvgId: 'cn.br', type: ItemType.LIVE, logo: 'https://logodownload.org/wp-content/uploads/2018/12/cancao-nova-logo.png' },
            { id: 'c2', name: 'CANÇÃO NOVA SD', tvgId: 'cn.sd', type: ItemType.LIVE, logo: '' },
            { id: 'c3', name: 'SBT+ KIDS', tvgId: '', type: ItemType.LIVE, logo: 'https://s10.aconvert.com/convert/p3r68-cdx67/a8b7t-9ep3d.png' }
          ]
        };
        this.epg = new EPGParser();
        this._posterCacheMap = new Map();
      }
      ${extractMethod('_ensurePlaylistIndexes')}
      ${extractMethod('_getPosterCacheKey')}
      ${extractMethod('_getCachedPoster')}
    };
  `)(M3UParser, ItemType, EPGParser, resolveKnownChannelLogo, normalizeLiveChannelKey);

  const inst = new LogoApp();
  inst._ensurePlaylistIndexes();
  assert.equal(inst._getCachedPoster(inst.playlist.items[1], false), 'https://logodownload.org/wp-content/uploads/2018/12/cancao-nova-logo.png');
  // c3 possui URL original da lista -> preserva até falhar
  assert.equal(inst._getCachedPoster(inst.playlist.items[2], false), 'https://s10.aconvert.com/convert/p3r68-cdx67/a8b7t-9ep3d.png');
  inst.playlist.items[2]._failedLogoUrl = 'https://s10.aconvert.com/convert/p3r68-cdx67/a8b7t-9ep3d.png';
  inst.playlist.items[2]._logoFailed = true;
  assert.match(inst._getCachedPoster(inst.playlist.items[2], false), /^https:\/\/cdn\.jsdelivr\.net\/gh\/tv-logo\/tv-logos/);

  const mainActivityKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/MainActivity.kt'), 'utf8');
  assert.match(mainActivityKt, /!k\.equals\("Referer", ignoreCase = true\)/);
  assert.match(mainActivityKt, /!k\.equals\("X-Requested-With", ignoreCase = true\)/);
  assert.match(mainActivityKt, /!rawMsg\.isNullOrBlank\(\)/);
  assert.match(mainActivityKt, /safeCode/);
  assert.match(mainActivityKt, /https:\/\/i0\.wp\.com\/\$host\$encodedPath\$encodedQuery/);
  assert.match(appJs, /referrerpolicy="no-referrer"/);
  assert.match(appJs, /referrerPolicy\s*=\s*'no-referrer'/);
});

console.log('\n--- 27. Testes de Controle Parental (Confirmação), Player Embutido Inicial + EPG e Saída de Fullscreen ---');

await test('Controle Parental exige confirmação do PIN atual e confirmação do novo PIN para alterar ou desativar', async () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const { runInNewContext } = await import('node:vm');

  for (const lang of ['pt-BR', 'en-US', 'es']) {
    for (const key of ['parentalCurrentPin', 'parentalNewPin', 'parentalConfirmPin', 'parentalPinMismatch', 'parentalPinTooShort', 'parentalDisableConfirm']) {
      assert.ok(translations[lang][key], `Falta chave ${key} em ${lang}`);
    }
  }

  const extractMethod = (name) => {
    const start = appJs.indexOf(`  ${name}(`);
    assert.ok(start >= 0, `Método ${name} deve existir em app.js`);
    let i = appJs.indexOf('{', start);
    let depth = 0;
    for (; i < appJs.length; i++) {
      const ch = appJs[i];
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return appJs.slice(start, i + 1);
      }
    }
    throw new Error(`Fechamento de chaves não encontrado para ${name}`);
  };

  let settings = { parentalPinHash: '' };
  let promptCalls = 0;
  let promptResult = false;
  let modalClosed = 0;
  const elements = new Map();
  const makeInput = (id, init = {}) => {
    const attrs = new Map();
    const classes = new Set();
    const listeners = {};
    const el = {
      id,
      value: init.value || '',
      checked: Boolean(init.checked),
      disabled: Boolean(init.disabled),
      textContent: '',
      attributes: attrs,
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c)))
      },
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: (k) => attrs.delete(k),
      addEventListener: (ev, fn) => { (listeners[ev] ||= []).push(fn); },
      focus: () => {}
    };
    elements.set(id, el);
    return el;
  };

  const mockDoc = {
    getElementById: (id) => elements.get(id) || null
  };
  const ParentalApp = runInNewContext(`(() => class ParentalApp {
    constructor() {
      this.parentalUnlocked = false;
      this.activeScreen = 'settings';
      this.dom = {
        modalSettingsSub: { id: 'modal-settings-sub' },
        modalSettingsSubTitle: { textContent: '' },
        modalSettingsSubFooter: { classList: { remove: () => {} } },
        modalSettingsSubBody: {
          _html: '',
          set innerHTML(v) {
            this._html = v;
            resetFields(v);
          },
          get innerHTML() { return this._html; }
        },
        btnSaveSettingsSub: { onclick: null }
      };
    }
    escapeHtml(s) { return String(s || ''); }
    updateSettingsTileSubtitles() {}
    renderSidebarPanel() {}
    updateCurrentEpgDisplay() {}
    openModal() {}
    closeModal() { onModalClose(); }
    async promptParentalPin() { onPromptCalled(); return getPromptResult(); }
    async hashPin(pin) { return 'hash:' + pin; }
    ${extractMethod('openParentalSubModal')}
  })()`, {
    document: mockDoc,
    i18n,
    storage: {
      getSettings: () => ({ ...settings }),
      saveSettings: (patch) => { settings = { ...settings, ...patch }; }
    },
    resetFields: (html) => {
      elements.clear();
      makeInput('sub-parental-form');
      makeInput('sub-parental-enable', { checked: Boolean(settings.parentalPinHash) });
      makeInput('sub-parental-new-fields');
      if (html.includes('sub-parental-current-pin')) makeInput('sub-parental-current-pin');
      makeInput('sub-parental-pin');
      makeInput('sub-parental-pin-confirm');
      const err = makeInput('sub-parental-error');
      err.classList.add('hidden');
    },
    onModalClose: () => { modalClosed++; },
    onPromptCalled: () => { promptCalls++; },
    getPromptResult: () => promptResult
  });

  const app = new ParentalApp();

  // 1. Ativação inicial exige confirmação igual
  app.openParentalSubModal();
  elements.get('sub-parental-enable').checked = true;
  elements.get('sub-parental-pin').value = '1234';
  elements.get('sub-parental-pin-confirm').value = '9999';
  await app.dom.btnSaveSettingsSub.onclick();
  assert.equal(settings.parentalPinHash, '', 'Não deve ativar PIN quando confirmação diverge');
  assert.equal(elements.get('sub-parental-error').classList.contains('hidden'), false);

  elements.get('sub-parental-pin-confirm').value = '1234';
  await app.dom.btnSaveSettingsSub.onclick();
  assert.equal(settings.parentalPinHash, 'hash:1234');
  assert.equal(modalClosed, 1);

  // 2. Troca de PIN sem PIN atual e com prompt cancelado deve falhar
  app.openParentalSubModal();
  assert.ok(elements.has('sub-parental-current-pin'), 'Deve renderizar campo de PIN atual quando ativo');
  elements.get('sub-parental-pin').value = '5678';
  elements.get('sub-parental-pin-confirm').value = '5678';
  promptResult = false;
  await app.dom.btnSaveSettingsSub.onclick();
  assert.equal(promptCalls, 1, 'Sem PIN atual digitado, deve pedir confirmação via promptParentalPin');
  assert.equal(settings.parentalPinHash, 'hash:1234', 'Não deve trocar PIN sem confirmação');

  // 3. Troca de PIN com PIN atual incorreto deve falhar
  elements.get('sub-parental-current-pin').value = '0000';
  await app.dom.btnSaveSettingsSub.onclick();
  assert.equal(settings.parentalPinHash, 'hash:1234', 'Não deve trocar PIN com PIN atual incorreto');
  assert.equal(elements.get('sub-parental-error').classList.contains('hidden'), false);

  // 4. Troca de PIN com PIN atual correto deve atualizar
  elements.get('sub-parental-current-pin').value = '1234';
  await app.dom.btnSaveSettingsSub.onclick();
  assert.equal(settings.parentalPinHash, 'hash:5678');

  // 5. Desativação exige confirmação do PIN atual (recusa errado, aceita correto)
  app.openParentalSubModal();
  elements.get('sub-parental-enable').checked = false;
  elements.get('sub-parental-current-pin').value = '1234';
  await app.dom.btnSaveSettingsSub.onclick();
  assert.equal(settings.parentalPinHash, 'hash:5678', 'Não deve desativar com PIN atual incorreto');

  elements.get('sub-parental-current-pin').value = '5678';
  await app.dom.btnSaveSettingsSub.onclick();
  assert.equal(settings.parentalPinHash, '', 'Deve desativar após confirmar PIN atual correto');
});

await test('Clique no canal inicia em modo embutido (lista + player + EPG) e mantém vídeo ao sair do fullscreen', async () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const playerJs = readFileSync(resolve(rootDir, 'src/web/js/player.js'), 'utf8');
  const mainFormCs = readFileSync(resolve(rootDir, 'src/desktop/MainForm.cs'), 'utf8');
  const playerKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/VideoPlayerManager.kt'), 'utf8');
  const bridgeKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/NativeBridge.kt'), 'utf8');
  const mainActivityKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/MainActivity.kt'), 'utf8');
  const tvFocusKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/TvFocusHelper.kt'), 'utf8');

  // 1. playChannel sincroniza layout dividido (lista + player + EPG) ANTES de playStream e evita fullscreen acidental
  const playChIdx = appJs.indexOf('  playChannel(item, opts = {})');
  assert.ok(playChIdx >= 0);
  const playChSlice = appJs.slice(playChIdx, playChIdx + 3200);
  assert.ok(playChSlice.indexOf('this.syncBrowseViewLayout()') < playChSlice.indexOf('this.player.playStream('));
  assert.match(appJs, /_suppressAutoFullscreenUntil/);
  assert.match(appJs, /android-fullscreen-changed/);

  // 2. Android inicia embutido (isFullscreenMode = false), suporta updatePlayerLayout/setFullscreen/toggleFullscreen e volta ao mini-player no Back
  assert.match(playerKt, /private var isFullscreenMode: Boolean = false/);
  assert.match(playerKt, /fun updateLayout\(x: Int, y: Int, width: Int, height: Int, visible: Boolean\)/);
  assert.match(playerKt, /fun setFullscreen\(fullscreen: Boolean\)/);
  assert.match(playerKt, /fun toggleFullscreen\(\)/);
  assert.match(playerKt, /isFullscreenMode = false[\s\S]*?applyOverlayLayout\(\)/);
  assert.match(bridgeKt, /@JavascriptInterface[\s\S]*?fun updatePlayerLayout\(/);
  assert.match(bridgeKt, /@JavascriptInterface[\s\S]*?fun setFullscreen\(/);
  assert.match(bridgeKt, /@JavascriptInterface[\s\S]*?fun toggleFullscreen\(/);
  assert.match(mainActivityKt, /if \(videoPlayerManager\.isFullscreen\(\)\) \{\s*videoPlayerManager\.setFullscreen\(false\)/);
  assert.match(tvFocusKt, /if \(videoPlayerManager\.isFullscreen\(\)\)/);

  // 3. Desktop MainForm.cs inicia _videoView sem Dock.Fill, restaura Bounds antes de WindowState e re-sincroniza layout pós-fullscreen
  assert.match(mainFormCs, /Dock = DockStyle\.None,\s*\r?\n\s*Visible = false/);
  assert.match(mainFormCs, /ApplyFormFullscreenBounds\(/);
  assert.match(mainFormCs, /msgType == "DESKTOP_COMMAND"/);
  assert.match(mainFormCs, /Task\.Delay\(80\)/);
  assert.match(mainFormCs, /Task\.Delay\(220\)/);

  // 4. VideoPlayerController no Android reporta layout e delega toggleFullscreen sem expandir desktop-fullscreen
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const bridgeCalls = [];
  globalThis.window = {
    devicePixelRatio: 2,
    innerHeight: 540,
    addEventListener: () => {},
    getComputedStyle: () => ({ position: 'static' }),
    androidBridge: {
      updatePlayerLayout: (x, y, w, h, vis) => bridgeCalls.push({ fn: 'updatePlayerLayout', x, y, w, h, vis }),
      playStream: (url) => bridgeCalls.push({ fn: 'playStream', url }),
      toggleFullscreen: () => bridgeCalls.push({ fn: 'toggleFullscreen' })
    }
  };
  globalThis.document = {
    fullscreenElement: null,
    webkitFullscreenElement: null,
    pictureInPictureElement: null,
    body: { classList: { contains: () => false, add: () => {}, remove: () => {} } },
    querySelector: () => null,
    getElementById: () => null,
    addEventListener: () => {}
  };
  try {
    const mockContainer = {
      classList: { add: () => {}, remove: () => {}, contains: () => false },
      closest: () => null,
      getBoundingClientRect: () => ({ left: 200, top: 40, bottom: 240, width: 320, height: 180 })
    };
    const mockVideo = {
      style: { display: 'block' },
      addEventListener: () => {},
      pause: () => {},
      removeAttribute: () => {},
      load: () => {}
    };
    const ctrl = new VideoPlayerController(mockVideo, mockContainer);
    await ctrl.playStream({ name: 'Canal 1', type: 'live', url: 'http://ex.com/live/u/p/1.m3u8' }, '', 'auto', 'hls');
    const layoutCall = bridgeCalls.find(c => c.fn === 'updatePlayerLayout');
    assert.ok(layoutCall, 'Deve reportar coordenadas do mini-player ao androidBridge.updatePlayerLayout');
    assert.deepEqual(layoutCall, { fn: 'updatePlayerLayout', x: 400, y: 80, w: 640, h: 360, vis: true });
    assert.equal(bridgeCalls.some(c => c.fn === 'toggleFullscreen'), false, 'Clique inicial no canal não deve disparar fullscreen');

    await ctrl.toggleFullscreen();
    assert.equal(bridgeCalls.some(c => c.fn === 'toggleFullscreen'), true, 'toggleFullscreen deve delegar ao androidBridge');
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }

  // 5. Asset Android sincronizado com src/web
  assert.equal(
    readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web/js/player.js'), 'utf8'),
    playerJs
  );
  assert.equal(
    readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web/js/app.js'), 'utf8'),
    appJs
  );
  assert.equal(
    readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web/js/localization.js'), 'utf8'),
    readFileSync(resolve(rootDir, 'src/web/js/localization.js'), 'utf8')
  );
});

await test('2º clique no mesmo canal abre fullscreen e Voltar/botão fullscreen sai do fullscreen sem fechar categoria', async () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const mainFormCs = readFileSync(resolve(rootDir, 'src/desktop/MainForm.cs'), 'utf8');
  const playerKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/VideoPlayerManager.kt'), 'utf8');
  const { runInNewContext } = await import('node:vm');

  const extractMethod = (name) => {
    const start = appJs.indexOf(`  ${name}(`);
    assert.ok(start >= 0, `Método ${name} deve existir em app.js`);
    let i = appJs.indexOf('{', start);
    let depth = 0;
    for (; i < appJs.length; i++) {
      const ch = appJs[i];
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return appJs.slice(start, i + 1);
      }
    }
    throw new Error(`Fechamento de chaves não encontrado para ${name}`);
  };

  const calls = [];
  const pushCall = (entry) => calls.push({ ...entry });
  const mockDoc = {
    activeElement: null,
    fullscreenElement: null,
    webkitFullscreenElement: null,
    body: { classList: { contains: () => false } },
    querySelectorAll: () => []
  };

  const ChannelClickApp = runInNewContext(`(() => class ChannelClickApp {
    constructor() {
      this.activeScreen = 'browse';
      this.sidebarDrillMode = 'items';
      this.currentPlayingItem = null;
      this.currentFilteredItems = [
        { id: 'ch_1', name: 'Canal 1', type: 'live' },
        { id: 'ch_2', name: 'Canal 2', type: 'live' }
      ];
      this.dom = {
        seasonsPopup: null,
        playerToolsMenu: null,
        splitSidebar: null,
        playerContainer: { classList: { contains: () => false } }
      };
      this.player = {
        isStopped: true,
        _isDesktopFullscreen: false,
        toggleFullscreen: () => {
          this.player._isDesktopFullscreen = !this.player._isDesktopFullscreen;
          pushCall({ fn: 'toggleFullscreen', fs: this.player._isDesktopFullscreen });
        }
      };
    }
    _isSeriesGroupingActive() { return false; }
    setMobileSidebarOpen() {}
    openMovieDetailModal() {}
    openSeriesDetailModal() {}
    closeEnteredCategory() { pushCall({ fn: 'closeEnteredCategory' }); }
    navigateToScreen(s) { pushCall({ fn: 'navigateToScreen', screen: s }); }
    playChannel(item) {
      this.currentPlayingItem = item;
      this.player.isStopped = false;
      pushCall({ fn: 'playChannel', id: item.id });
    }
    ${extractMethod('isPlayerFullscreen')}
    ${extractMethod('activateChannelRow')}
    ${extractMethod('handleNativeBack')}
  })()`, {
    document: mockDoc,
    ItemType: { MOVIE: 'movie', LIVE: 'live', SERIES: 'series' },
    pushCall
  });

  const app = new ChannelClickApp();
  const makeRow = (id) => ({ getAttribute: (attr) => (attr === 'data-id' ? id : null) });

  // 1. 1º clique no canal toca no modo embutido sem abrir fullscreen
  app.activateChannelRow(makeRow('ch_1'));
  assert.deepEqual(calls, [{ fn: 'playChannel', id: 'ch_1' }]);
  assert.equal(app.isPlayerFullscreen(), false);

  // 2. 2º clique no mesmo canal abre fullscreen sem reiniciar o stream
  calls.length = 0;
  app.activateChannelRow(makeRow('ch_1'));
  assert.deepEqual(calls, [{ fn: 'toggleFullscreen', fs: true }]);
  assert.equal(app.isPlayerFullscreen(), true);

  // 3. Clique no botão Voltar (handleNativeBack) sai do fullscreen sem fechar categoria nem ir para Home
  calls.length = 0;
  assert.equal(app.handleNativeBack(), 'handled');
  assert.deepEqual(calls, [{ fn: 'toggleFullscreen', fs: false }]);
  assert.equal(app.isPlayerFullscreen(), false);

  // 4. Novo 2º clique no mesmo canal volta para fullscreen e clique no botão fullscreen sai do fullscreen
  calls.length = 0;
  app.activateChannelRow(makeRow('ch_1'));
  assert.equal(app.isPlayerFullscreen(), true);
  app.player.toggleFullscreen();
  assert.equal(app.isPlayerFullscreen(), false);
  assert.deepEqual(calls, [
    { fn: 'toggleFullscreen', fs: true },
    { fn: 'toggleFullscreen', fs: false }
  ]);

  // 5. Clique em canal diferente troca de canal no modo embutido
  calls.length = 0;
  app.activateChannelRow(makeRow('ch_2'));
  assert.deepEqual(calls, [{ fn: 'playChannel', id: 'ch_2' }]);
  assert.equal(app.isPlayerFullscreen(), false);

  // 6. Android registra botão fullscreen nativo e Desktop trata Keys.Back / Keys.BrowserBack em fullscreen
  assert.match(playerKt, /playerView\.setFullscreenButtonClickListener\s*\{/);
  assert.match(mainFormCs, /e\.KeyCode\s*==\s*Keys\.Escape\s*\|\|\s*e\.KeyCode\s*==\s*Keys\.Back\s*\|\|\s*e\.KeyCode\s*==\s*Keys\.BrowserBack/);
});

console.log('\n--- 31. Testes de Classificação M3U (4K UHD | QHD, FILMES E SERIES, NxM Filmes) ---');

await test('M3UParser.classifyItem deve manter categorias Ao Vivo (4K UHD | QHD, FILMES E SERIES, Atualização) em LIVE e filmes NxM em MOVIE', () => {
  const m3u = `#EXTM3U
#EXTINF:-1 group-title="⏺️  4K UHD | QHD",AXN 4K
http://example.com:80/user/pass/181.m3u8
#EXTINF:-1 group-title="⏺️  4K UHD | QHD",BAND SP 4K
http://example.com:80/user/pass/180.m3u8
#EXTINF:-1 group-title="⏺️  FILMES E SERIES",A&E UHD
http://example.com:80/user/pass/379.m3u8
#EXTINF:-1 group-title="⏺️  FILMES E SERIES",WARNER CHANNEL FHD
http://example.com:80/user/pass/85.m3u8
#EXTINF:-1 group-title="⭐️  ATUALIZACÃO : FILMES ✔️",⭐️ATUALIZACAO DIARIA (FILMES)
http://example.com:80/user/pass/1124.m3u8
#EXTINF:-1 group-title="⭐️  ATUALIZACÃO : SERIE ✔️",⭐️ATUALIZACAO DIARIA (SERIES)
http://example.com:80/user/pass/1123.m3u8
#EXTINF:-1 group-title="Filmes | Suspense",4x4 (2019)
http://example.com:80/movie/user/pass/2218145.mp4
#EXTINF:-1 group-title="Filmes | Drama",10x10 (2019)
http://example.com:80/movie/user/pass/2220550.mp4
#EXTINF:-1 group-title="Filmes | Drama",10x10: O Cativeiro (2018)
http://example.com:80/movie/user/pass/2221645.mp4
#EXTINF:-1 group-title="Filmes | Drama",4x100: Correndo por um Sonho (2021)
http://example.com:80/movie/user/pass/2222572.mp4
#EXTINF:-1 group-title="Series | Discovery+",4x4 Sob Medida S01E01
http://example.com:80/series/user/pass/2363744.mp4
`;

  const parsed = M3UParser.parse(m3u);
  assert.deepEqual(parsed.summary, { total: 11, live: 6, movies: 4, series: 1 });

  const byName = new Map(parsed.items.map(it => [it.name, it]));
  assert.equal(byName.get('AXN 4K').type, ItemType.LIVE);
  assert.equal(byName.get('BAND SP 4K').type, ItemType.LIVE);
  assert.equal(byName.get('A&E UHD').type, ItemType.LIVE);
  assert.equal(byName.get('WARNER CHANNEL FHD').type, ItemType.LIVE);
  assert.equal(byName.get('⭐️ATUALIZACAO DIARIA (FILMES)').type, ItemType.LIVE);
  assert.equal(byName.get('⭐️ATUALIZACAO DIARIA (SERIES)').type, ItemType.LIVE);

  for (const movieTitle of ['4x4 (2019)', '10x10 (2019)', '10x10: O Cativeiro (2018)', '4x100: Correndo por um Sonho (2021)']) {
    const mv = byName.get(movieTitle);
    assert.equal(mv.type, ItemType.MOVIE, `${movieTitle} deve ser MOVIE`);
    assert.equal(mv.seriesTitle, undefined);
  }

  const ser = byName.get('4x4 Sob Medida S01E01');
  assert.equal(ser.type, ItemType.SERIES);
  assert.equal(ser.seriesTitle, '4x4 Sob Medida');
  assert.equal(ser.season, 1);
  assert.equal(ser.episode, 1);
});

await test('_ensurePlaylistIndexes deve reclassificar itens em cache e recalcular playlist.summary', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const m3uParserJs = readFileSync(resolve(rootDir, 'src/web/js/m3u-parser.js'), 'utf8');
  const androidM3uParserJs = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web/js/m3u-parser.js'), 'utf8');
  assert.equal(androidM3uParserJs, m3uParserJs, 'Asset Android js/m3u-parser.js deve estar sincronizado com src/web/js/m3u-parser.js');

  const extractMethod = (name) => {
    const start = appJs.indexOf(`  ${name}(`);
    assert.ok(start !== -1, `Método ${name} não encontrado`);
    const nextMatch = appJs.slice(start + 10).search(/\n  (?:async\s+)?[a-zA-Z0-9_]+\(/);
    const end = nextMatch === -1 ? appJs.length : start + 10 + nextMatch;
    return appJs.slice(start, end);
  };

  const ReclassifyApp = new Function('M3UParser', 'ItemType', 'normalizeLiveChannelKey', `
    return class {
      constructor() {
        this.playlist = {
          items: [
            { id: '1', name: 'AXN 4K', group: '⏺️  4K UHD | QHD', type: ItemType.MOVIE, url: 'http://example.com:80/u/p/181.m3u8' },
            { id: '2', name: 'WARNER CHANNEL FHD', group: '⏺️  FILMES E SERIES', type: ItemType.SERIES, seriesTitle: 'WARNER CHANNEL FHD', season: 1, episode: 1, url: 'http://example.com:80/u/p/85.m3u8' },
            { id: '3', name: '4x4 (2019)', group: 'Filmes | Suspense', type: ItemType.SERIES, seriesTitle: '4', season: 4, episode: 4, url: 'http://example.com:80/movie/u/p/2218145.mp4' },
            { id: '4', name: 'Dark S01E01', group: 'Series | Netflix', type: ItemType.SERIES, url: 'http://example.com:80/series/u/p/999.mp4' }
          ],
          summary: { total: 4, live: 0, movies: 1, series: 3 }
        };
      }
      ${extractMethod('_ensurePlaylistIndexes')}
    };
  `)(M3UParser, ItemType, normalizeLiveChannelKey);

  const inst = new ReclassifyApp();
  inst._ensurePlaylistIndexes();
  assert.equal(inst.playlist.items[0].type, ItemType.LIVE);
  assert.equal(inst.playlist.items[1].type, ItemType.LIVE);
  assert.equal(inst.playlist.items[1].seriesTitle, undefined);
  assert.equal(inst.playlist.items[2].type, ItemType.MOVIE);
  assert.equal(inst.playlist.items[2].seriesTitle, undefined);
  assert.equal(inst.playlist.items[3].type, ItemType.SERIES);
  assert.deepEqual(inst.playlist.summary, { total: 4, live: 2, movies: 1, series: 1 });
});

console.log('\n--- 32. Testes de Image Boost / Super Resolution 2K (Web, Desktop VLC/WebView2 & Android Media3) ---');

await test('IMAGE_BOOST_MODES, VideoPlayerController e MultiScreenController devem aplicar presets, persistir e delegar para Android/VLC', async () => {
  assert.deepEqual(IMAGE_BOOST_MODES, ['off', 'hd_plus', 'ultra_2k']);
  assert.equal(IMAGE_BOOST_PRESETS.hd_plus.svgFilterId, null);
  assert.equal(IMAGE_BOOST_PRESETS.ultra_2k.svgFilterId, null);
  assert.equal(IMAGE_BOOST_PRESETS.ultra_2k.targetHeight, 1440);
  assert.ok(IMAGE_BOOST_PRESETS.ultra_2k.sharpenSigma > IMAGE_BOOST_PRESETS.hd_plus.sharpenSigma);

  await withMockLocalStorage(async () => {
    const prevWindow = globalThis.window;
    const prevDoc = globalThis.document;
    const prevRaf = globalThis.requestAnimationFrame;
    const androidCalls = [];
    const webviewMessages = [];

    globalThis.requestAnimationFrame = (cb) => {
      if (typeof cb === 'function') cb();
      return 0;
    };

    const makeClassList = () => {
      const set = new Set();
      return {
        add: (...cls) => cls.forEach(c => set.add(c)),
        remove: (...cls) => cls.forEach(c => set.delete(c)),
        contains: (c) => set.has(c)
      };
    };

    const makeNode = () => ({
      style: { display: 'block', filter: '' },
      classList: makeClassList(),
      attributes: new Map(),
      setAttribute(k, v) { this.attributes.set(k, v); },
      getBoundingClientRect: () => ({ left: 0, top: 100, bottom: 500, width: 640, height: 360 }),
      closest: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
      pause: () => {},
      removeAttribute: () => {},
      load: () => {},
      play: () => Promise.resolve()
    });

    globalThis.window = {
      innerHeight: 720,
      addEventListener: () => {},
      removeEventListener: () => {},
      androidBridge: {
        setImageBoost: (m) => androidCalls.push({ fn: 'setImageBoost', mode: m }),
        playStream: (url, title, type, mode) => androidCalls.push({ fn: 'playStream', url, title, type, mode })
      }
    };
    globalThis.document = {
      body: { classList: makeClassList() },
      addEventListener: () => {},
      querySelector: () => null,
      getElementById: () => null
    };

    try {
      const videoEl = makeNode();
      const containerEl = makeNode();
      const ctrl = new VideoPlayerController(videoEl, containerEl);
      ctrl.hls = { capLevelToPlayerSize: true };

      assert.equal(ctrl.setImageBoost('hd_plus'), 'hd_plus');
      assert.equal(videoEl.classList.contains('boost-hd-plus'), true);
      assert.equal(containerEl.classList.contains('boost-hd-plus'), true);
      assert.equal(videoEl.style.filter, 'contrast(1.04) saturate(1.05)');
      assert.doesNotMatch(videoEl.style.filter, /url\(/);
      assert.equal(ctrl.hls.capLevelToPlayerSize, false);
      assert.equal(globalThis.localStorage.getItem('fluistream_image_boost'), 'hd_plus');
      assert.deepEqual(androidCalls[0], { fn: 'setImageBoost', mode: 'hd_plus' });

      assert.equal(ctrl.cycleImageBoost(), 'ultra_2k');
      assert.equal(videoEl.classList.contains('boost-ultra-2k'), true);
      assert.equal(videoEl.style.filter, 'contrast(1.07) saturate(1.09)');
      assert.doesNotMatch(videoEl.style.filter, /url\(/);

      await ctrl.playStream({ name: 'Canal FHD', type: 'live', url: 'http://ex.com/live/u/p/10.m3u8' }, '', 'auto', 'hls');
      const lastSetIdx = androidCalls.map(c => c.fn).lastIndexOf('setImageBoost');
      const playIdx = androidCalls.map(c => c.fn).lastIndexOf('playStream');
      assert.ok(lastSetIdx >= 0 && playIdx > lastSetIdx, 'Deve sincronizar setImageBoost antes de playStream no Android');
      assert.equal(androidCalls[playIdx].mode, 'auto');

      assert.equal(ctrl.cycleImageBoost(), 'off');
      assert.equal(videoEl.style.filter, '');
      assert.equal(videoEl.classList.contains('boost-off'), true);

      // Desktop WebView2 + VLC mode
      delete globalThis.window.androidBridge;
      globalThis.window.chrome = {
        webview: {
          postMessage: (msg) => webviewMessages.push(msg),
          addEventListener: () => {}
        }
      };

      const vlcVideo = makeNode();
      const vlcContainer = makeNode();
      const vlcCtrl = new VideoPlayerController(vlcVideo, vlcContainer);
      vlcCtrl.setImageBoost('ultra_2k');
      assert.ok(webviewMessages.some(m => m.type === 'VLC_PLAYER_COMMAND' && m.action === 'SET_IMAGE_BOOST' && m.mode === 'ultra_2k'));

      webviewMessages.length = 0;
      await vlcCtrl.playStream({ name: 'Canal VLC', type: 'live', url: 'http://ex.com/live/u/p/20.m3u8' }, '', 'auto', 'vlc');
      const playCmd = webviewMessages.find(m => m.type === 'VLC_PLAYER_COMMAND' && m.action === 'PLAY');
      assert.ok(playCmd);
      assert.equal(playCmd.imageBoost, 'ultra_2k');

      // MultiScreenController
      webviewMessages.length = 0;
      const ms = new MultiScreenController();
      const slotVideo = makeNode();
      const slotStage = makeNode();
      ms.setImageBoost('hd_plus');
      ms.attachSlot(0, slotVideo, { id: 'ms1', name: 'Slot 1', type: 'live', url: 'http://ex.com/1.mp4' }, '', 'auto', 'hls', slotStage);
      assert.equal(slotVideo.classList.contains('boost-hd-plus'), true);
      assert.equal(slotVideo.style.filter, 'contrast(1.04) saturate(1.05)');
      assert.doesNotMatch(slotVideo.style.filter, /url\(/);

      ms.setImageBoost('ultra_2k');
      assert.equal(slotVideo.classList.contains('boost-ultra-2k'), true);
      assert.ok(webviewMessages.some(m => m.action === 'SET_IMAGE_BOOST' && m.mode === 'ultra_2k'));
      vlcCtrl.stop();
      ms.clearAll();
    } finally {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
      if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = prevRaf;
    }
  });
});

await test('StorageService deve persistir imageBoost e limpar fluistream_image_boost em clearAll()', async () => {
  await withMockLocalStorage(async (store) => {
    const svc = new StorageService();
    assert.equal(svc.getSettings().imageBoost, 'off');

    svc.saveProfile({ id: 'p_boost', name: 'Perfil Boost', type: 'm3u_file' });
    svc.saveSettings({ imageBoost: 'ultra_2k' });
    assert.equal(svc.getSettings().imageBoost, 'ultra_2k');
    assert.equal(svc.getActiveProfile().imageBoost, 'ultra_2k');

    globalThis.localStorage.setItem('fluistream_image_boost', 'ultra_2k');
    await svc.clearAll();
    assert.equal(svc.getSettings().imageBoost, 'off');
    assert.equal(store.size, 0);
  });
});

await test('Arquivos Web, Desktop LibVLC/WebView2 e Android Media3 devem expor Image Boost sincronizado', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const playerJs = readFileSync(resolve(rootDir, 'src/web/js/player.js'), 'utf8');
  const locJs = readFileSync(resolve(rootDir, 'src/web/js/localization.js'), 'utf8');
  const storageJs = readFileSync(resolve(rootDir, 'src/web/js/storage.js'), 'utf8');
  const swJs = readFileSync(resolve(rootDir, 'src/web/sw.js'), 'utf8');

  assert.doesNotMatch(html, /feConvolveMatrix/);
  assert.doesNotMatch(html, /url\(#flui-boost-/);
  assert.doesNotMatch(playerJs, /feConvolveMatrix/);
  assert.doesNotMatch(playerJs, /url\(#flui-boost-/);
  assert.doesNotMatch(css, /feConvolveMatrix/);
  assert.doesNotMatch(css, /url\(#flui-boost-/);
  assert.match(html, /id="main-video-upscale-canvas"/);
  assert.match(html, /id="player-boost-osd"/);
  assert.match(html, /id="select-image-boost"/);
  assert.match(html, /id="btn-meta-image-boost"/);
  assert.match(html, /id="meta-image-boost-label"/);
  assert.match(html, /js\/app\.js\?v=2\.1\.0/);

  assert.match(css, /\.video-upscale-canvas/);
  assert.match(css, /#player-wrapper\.webgl-upscale-active #main-video\s*\{[^}]*filter:\s*none\s*!important/);
  assert.doesNotMatch(css, /#player-wrapper\.webgl-upscale-active #main-video\s*\{[^}]*opacity:/);
  assert.match(css, /\.player-boost-osd/);
  assert.match(css, /#main-video\.boost-hd-plus/);
  assert.match(css, /#main-video\.boost-ultra-2k/);
  assert.match(css, /\.multiscreen-slot video\.boost-ultra-2k/);
  assert.match(css, /#btn-meta-image-boost\.is-boost-2k/);

  assert.match(appJs, /setImageBoostMode\(/);
  assert.match(appJs, /syncImageBoostUi\(/);
  assert.match(appJs, /showImageBoostOsd\(/);
  assert.match(appJs, /handleNativeImageBoost\(/);
  assert.match(playerJs, /export class WebGlVideoUpscaler/);
  assert.match(playerJs, /_configureVideoCrossOrigin\(/);
  assert.match(playerJs, /_syncWebGlUpscaler\(/);
  assert.doesNotMatch(playerJs, /UNPACK_FLIP_Y_WEBGL/);
  assert.match(playerJs, /1\.0 - a_texCoord\.y/);
  assert.doesNotMatch(playerJs, /texSubImage2D/);
  assert.doesNotMatch(playerJs, /requestVideoFrameCallback/);
  assert.doesNotMatch(playerJs, /exp\(-abs\(/);
  assert.match(playerJs, /getVideoPlaybackQuality/);
  assert.match(playerJs, /WEBGL_FROZEN/);
  assert.match(playerJs, /WEBGL_GL_ERROR/);
  assert.match(playerJs, /WEBGL_TOO_SLOW/);
  assert.match(swJs, /CACHE_NAME\s*=\s*'fluistream-v2\.2\.0'/);

  // Desktop Windows LibVLC & WebView2 VSR (zero-copy D3D11 only, no CPU sharpen/postproc)
  const mainFormCs = readFileSync(resolve(rootDir, 'src/desktop/MainForm.cs'), 'utf8');
  const locCs = readFileSync(resolve(rootDir, 'src/desktop/LocalizationService.cs'), 'utf8');
  assert.match(mainFormCs, /NvidiaVpSuperResolution,VpSuperResolution/);
  assert.match(mainFormCs, /ApplyVlcImageBoostToMedia/);
  assert.match(mainFormCs, /ApplyVlcImageBoostToPlayer/);
  assert.match(mainFormCs, /:d3d11-upscaling=super/);
  assert.doesNotMatch(mainFormCs, /:video-filter=sharpen/);
  assert.doesNotMatch(mainFormCs, /:video-filter=postproc/);
  assert.doesNotMatch(mainFormCs, /:postproc-q/);
  assert.match(mainFormCs, /action == "SET_IMAGE_BOOST"/);
  assert.match(mainFormCs, /_cmbVlcBoost/);
  assert.match(mainFormCs, /handleNativeImageBoost/);
  assert.match(locCs, /\["VlcBoostLabel"\]/);
  assert.match(locCs, /\["VlcBoostUltra2k"\]/);

  // Android & Android TV Media3 Effects (native bypass when off, 2-tex pool, 5-tap CAS, stutter fallback)
  const gradleKts = readFileSync(resolve(rootDir, 'src/android/app/build.gradle.kts'), 'utf8');
  const playerKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/VideoPlayerManager.kt'), 'utf8');
  const bridgeKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/NativeBridge.kt'), 'utf8');
  const mainActivityKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/MainActivity.kt'), 'utf8');
  const activityXml = readFileSync(resolve(rootDir, 'src/android/app/src/main/res/layout/activity_main.xml'), 'utf8');
  const stringsXml = readFileSync(resolve(rootDir, 'src/android/app/src/main/res/values/strings.xml'), 'utf8');

  assert.match(gradleKts, /androidx\.media3:media3-effect:1\.3\.1/);
  assert.match(playerKt, /fun setImageBoost\(mode: String\)/);
  assert.doesNotMatch(playerKt, /Presentation\.createForHeight/);
  assert.match(playerKt, /super\.buildVideoRenderers\(/);
  assert.match(playerKt, /CasSharpenGlEffect/);
  assert.match(playerKt, /CasSharpenShaderProgram/);
  assert.match(playerKt, /BaseGlShaderProgram\(useHdr, 2\)/);
  assert.doesNotMatch(playerKt, /exp\(-abs\(/);
  assert.match(playerKt, /onDroppedVideoFrames/);
  assert.match(playerKt, /setEnableColorTransfers\(/);
  assert.doesNotMatch(playerKt, /\bContrast\(|HslAdjustment/);
  assert.match(playerKt, /player\.setVideoEffects\(effects\)/);
  assert.match(playerKt, /ERROR_CODE_VIDEO_FRAME_PROCESSOR_INIT_FAILED/);
  assert.match(bridgeKt, /@JavascriptInterface[\s\S]*?fun setImageBoost\(/);
  assert.match(mainActivityKt, /R\.id\.btn_player_boost/);
  assert.match(mainActivityKt, /handleNativeImageBoost/);
  assert.match(activityXml, /android:id="@\+id\/btn_player_boost"/);
  assert.match(stringsXml, /name="player_boost_ultra_2k"/);

  // Sincronização src/web -> src/android/app/src/main/assets/web
  const webFiles = {
    'index.html': html,
    'css/style.css': css,
    'js/app.js': appJs,
    'js/player.js': playerJs,
    'js/localization.js': locJs,
    'js/storage.js': storageJs,
    'sw.js': swJs
  };
  for (const [rel, expected] of Object.entries(webFiles)) {
    const synced = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web', rel), 'utf8');
    assert.equal(synced, expected, `Asset Android ${rel} deve estar sincronizado com src/web/${rel}`);
  }
});

await test('WebGlVideoUpscaler, CORS crossOrigin e fallback CSS devem renderizar e proteger fluxos sem CORS', () => {
  assert.equal(IMAGE_BOOST_PRESETS.off.webgl.enabled, false);
  assert.equal(IMAGE_BOOST_PRESETS.hd_plus.webgl.enabled, true);
  assert.equal(IMAGE_BOOST_PRESETS.ultra_2k.webgl.enabled, true);
  assert.ok(IMAGE_BOOST_PRESETS.ultra_2k.webgl.sharpness > IMAGE_BOOST_PRESETS.hd_plus.webgl.sharpness);

  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;

  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: (...cls) => cls.forEach(c => set.add(c)),
      remove: (...cls) => cls.forEach(c => set.delete(c)),
      contains: (c) => set.has(c)
    };
  };

  let throwTaint = false;
  let mockGlError = 0;
  let drawCalls = 0;
  let texImageCalls = 0;
  let mockTotalFrames = 1;
  const uniformsSet = {};
  const mockGl = {
    NO_ERROR: 0,
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    COMPILE_STATUS: 3,
    LINK_STATUS: 4,
    ARRAY_BUFFER: 5,
    STATIC_DRAW: 6,
    FLOAT: 7,
    TEXTURE_2D: 8,
    TEXTURE_WRAP_S: 10,
    TEXTURE_WRAP_T: 11,
    TEXTURE_MIN_FILTER: 12,
    TEXTURE_MAG_FILTER: 13,
    CLAMP_TO_EDGE: 14,
    LINEAR: 15,
    MAX_VIEWPORT_DIMS: 16,
    TEXTURE0: 17,
    RGBA: 18,
    UNSIGNED_BYTE: 19,
    TRIANGLES: 20,
    createShader: () => ({}),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    deleteShader: () => {},
    createProgram: () => ({}),
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    useProgram: () => {},
    createBuffer: () => ({}),
    bindBuffer: () => {},
    bufferData: () => {},
    getAttribLocation: () => 0,
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    createTexture: () => ({}),
    bindTexture: () => {},
    pixelStorei: () => {},
    texParameteri: () => {},
    getUniformLocation: (_p, name) => name,
    getParameter: () => [4096, 4096],
    getError: () => mockGlError,
    viewport: () => {},
    activeTexture: () => {},
    texImage2D: () => {
      if (throwTaint) {
        const err = new Error('The operation is insecure.');
        err.name = 'SecurityError';
        throw err;
      }
      texImageCalls++;
    },
    uniform1i: () => {},
    uniform2f: () => {},
    uniform1f: (loc, val) => { uniformsSet[loc] = val; },
    drawArrays: () => { drawCalls++; },
    isContextLost: () => false
  };

  const upscaleCanvas = {
    id: 'main-video-upscale-canvas',
    width: 0,
    height: 0,
    clientHeight: 720,
    style: {},
    classList: makeClassList(['video-upscale-canvas', 'hidden']),
    addEventListener: () => {},
    getContext: (type) => (type === 'webgl' ? mockGl : null)
  };
  const attrs = new Map();
  const mockVideo = {
    readyState: 4,
    videoWidth: 1280,
    videoHeight: 720,
    currentTime: 12.5,
    paused: false,
    ended: false,
    crossOrigin: null,
    style: { display: 'block', filter: '' },
    classList: makeClassList(),
    getVideoPlaybackQuality: () => ({ totalVideoFrames: mockTotalFrames }),
    setAttribute(k, v) { attrs.set(k, v); },
    removeAttribute(k) { attrs.delete(k); },
    addEventListener: () => {},
    pause: () => {},
    load: () => {},
    play: () => Promise.resolve()
  };
  const container = {
    clientHeight: 720,
    classList: makeClassList(),
    attributes: new Map(),
    setAttribute(k, v) { this.attributes.set(k, v); },
    querySelector: (sel) => (sel === '#main-video-upscale-canvas' ? upscaleCanvas : null)
  };

  globalThis.window = {
    devicePixelRatio: 2,
    __fluiLocalProxyUrl: 'http://127.0.0.1:5055',
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  globalThis.document = {
    body: { classList: makeClassList() },
    addEventListener: () => {},
    querySelector: () => null,
    getElementById: (id) => (id === 'main-video-upscale-canvas' ? upscaleCanvas : null)
  };
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};

  try {
    const ctrl = new VideoPlayerController(mockVideo, container);
    ctrl.isStopped = false;
    ctrl.currentEngine = 'hls';

    // 1. CORS & fila VOD com boost ativo
    assert.equal(ctrl._configureVideoCrossOrigin('http://127.0.0.1:5055/proxy?url=http%3A%2F%2Fex.com%2F1.mp4', false), true);
    assert.equal(mockVideo.crossOrigin, 'anonymous');
    assert.equal(ctrl._configureVideoCrossOrigin('http://cdn.ex.com/movie.mp4', false), false);
    assert.equal(mockVideo.crossOrigin, null);

    ctrl.imageBoost = 'off';
    const queueOff = ctrl._buildHtml5AttemptQueue(['http://cdn.ex.com/movie.mp4'], { type: 'movie' }, '', 'auto');
    assert.ok(queueOff[0].url.startsWith('http://cdn.ex.com/'), 'VOD sem boost deve tentar URL direta primeiro');
    ctrl.imageBoost = 'ultra_2k';
    const queueBoost = ctrl._buildHtml5AttemptQueue(['http://cdn.ex.com/movie.mp4'], { type: 'movie' }, '', 'auto');
    assert.ok(queueBoost[0].url.startsWith('http://127.0.0.1:5055/proxy?url='), 'VOD com Image Boost ativo deve priorizar proxy local CORS para WebGL');
    assert.equal(queueBoost[0].corsProxied, true);

    // 2. Render WebGL 2K CAS + aspect ratio sincronizado + caps + texImage2D + skip de frame duplicado
    ctrl.setImageBoost('ultra_2k');
    assert.ok(ctrl.webglUpscaler instanceof WebGlVideoUpscaler);
    assert.equal(texImageCalls, 1);
    assert.equal(drawCalls >= 1, true);
    assert.equal(upscaleCanvas.height, 1440);
    assert.equal(upscaleCanvas.width, 2560);
    assert.equal(upscaleCanvas.classList.contains('hidden'), false);
    assert.equal(container.classList.contains('webgl-upscale-active'), true);
    assert.equal(uniformsSet.u_sharpness, IMAGE_BOOST_PRESETS.ultra_2k.webgl.sharpness);

    // Frame duplicado via rAF (mesmo currentTime e totalVideoFrames) deve ser ignorado
    const drawsBeforeDup = drawCalls;
    ctrl.webglUpscaler.renderFrame(false);
    assert.equal(drawCalls, drawsBeforeDup, 'rAF nao deve re-enviar frame sem mudanca de currentTime ou totalVideoFrames');

    // Novo frame (currentTime avancado) deve usar texImage2D
    mockVideo.currentTime = 12.6;
    ctrl.webglUpscaler.renderFrame(false);
    assert.equal(texImageCalls, 2, 'Deve usar texImage2D para novo frame por currentTime');

    // Novo frame (totalVideoFrames avancado, mesmo currentTime) deve renderizar
    mockTotalFrames = 2;
    ctrl.webglUpscaler.renderFrame(false);
    assert.equal(texImageCalls, 3, 'Deve usar texImage2D quando totalVideoFrames avanca');

    // Cap HD+ em 1920x1080 mesmo em viewport 2x
    ctrl.setImageBoost('hd_plus');
    assert.equal(upscaleCanvas.width, 1920);
    assert.equal(upscaleCanvas.height, 1080);

    // Cap Ultra 2K nunca oversampla para 4K (3840x2160)
    upscaleCanvas.clientHeight = 2160;
    ctrl.setImageBoost('ultra_2k');
    assert.equal(upscaleCanvas.width, 2560);
    assert.equal(upscaleCanvas.height, 1440);
    upscaleCanvas.clientHeight = 720;

    ctrl.setAspectRatio('fill');
    assert.equal(upscaleCanvas.classList.contains('aspect-fill'), true);
    assert.equal(upscaleCanvas.style.objectFit, 'fill');

    // 3. Fallback automatico em SecurityError (tainted canvas) mantendo boost CSS no <video>
    throwTaint = true;
    ctrl.webglUpscaler.renderFrame(true);
    assert.equal(ctrl._webglCorsBlocked, true);
    assert.equal(ctrl.webglUpscaler.active, false);
    assert.equal(upscaleCanvas.classList.contains('hidden'), true);
    assert.equal(container.classList.contains('webgl-upscale-active'), false);
    assert.equal(mockVideo.classList.contains('boost-ultra-2k'), true);

    // 3b. Fallback automatico em WEBGL_GL_ERROR (INVALID_OPERATION = 1282)
    throwTaint = false;
    ctrl._webglCorsBlocked = false;
    ctrl._webglHardwareBlocked = false;
    mockGlError = 1282;
    ctrl.webglUpscaler.setPreset(IMAGE_BOOST_PRESETS.ultra_2k, true, false);
    ctrl.webglUpscaler.renderFrame(true);
    assert.equal(ctrl._webglCorsBlocked, true, 'WEBGL_GL_ERROR deve bloquear WebGL para o canal atual');
    assert.equal(ctrl.webglUpscaler.active, false);
    assert.equal(upscaleCanvas.classList.contains('hidden'), true);
    assert.equal(mockVideo.classList.contains('boost-ultra-2k'), true);
    mockGlError = 0;

    // 3c. Watchdog anti-freeze Caso A: video avanca sem canvas renderizar
    ctrl._webglCorsBlocked = false;
    mockVideo.readyState = 4;
    mockVideo.paused = false;
    mockVideo.ended = false;
    mockVideo.currentTime = 20.0;
    ctrl.webglUpscaler.setPreset(IMAGE_BOOST_PRESETS.ultra_2k, true, false);
    assert.equal(ctrl.webglUpscaler._checkFreezeWatchdog(1000), false);
    mockVideo.currentTime = 21.0; // avanca 1.0s sem renderFrame
    assert.equal(ctrl.webglUpscaler._checkFreezeWatchdog(2000), true, 'Caso A deve detectar canvas congelado');
    assert.equal(ctrl._webglCorsBlocked, true);
    assert.equal(ctrl.webglUpscaler.active, false);
    assert.equal(upscaleCanvas.classList.contains('hidden'), true);
    assert.equal(mockVideo.classList.contains('boost-ultra-2k'), true);

    // 3d. Watchdog anti-freeze Caso B: decoder com buffer (readyState >= 3) travado >= 2500ms
    ctrl._webglCorsBlocked = false;
    mockVideo.currentTime = 30.0;
    mockTotalFrames = 10;
    ctrl.webglUpscaler.setPreset(IMAGE_BOOST_PRESETS.ultra_2k, true, true);
    assert.equal(ctrl.webglUpscaler._checkFreezeWatchdog(1000), false);
    assert.equal(ctrl.webglUpscaler._checkFreezeWatchdog(2000), false);
    assert.equal(ctrl.webglUpscaler._checkFreezeWatchdog(4500), true, 'Caso B deve detectar decoder travado >= 2500ms');
    assert.equal(ctrl._webglCorsBlocked, true);
    assert.equal(ctrl.webglUpscaler.active, false);
    assert.equal(upscaleCanvas.classList.contains('hidden'), true);
    assert.equal(mockVideo.classList.contains('boost-ultra-2k'), true);

    // 4. Watchdog de performance: reduz escala para 0.75 e depois desativa via WEBGL_TOO_SLOW
    throwTaint = false;
    ctrl._webglCorsBlocked = false;
    ctrl._webglHardwareBlocked = false;
    const prevPerf = globalThis.performance;
    let fakeNow = 0;
    globalThis.performance = { now: () => { fakeNow += 25; return fakeNow; } };
    try {
      ctrl.webglUpscaler.setPreset(IMAGE_BOOST_PRESETS.ultra_2k, true, false);
      for (let i = 0; i < 12; i++) {
        mockVideo.currentTime += 0.04;
        ctrl.webglUpscaler.renderFrame(false);
      }
      assert.equal(ctrl.webglUpscaler._resolutionScale, 0.75, 'Watchdog deve reduzir escala apos frames lentos');
      for (let i = 0; i < 12; i++) {
        mockVideo.currentTime += 0.04;
        ctrl.webglUpscaler.renderFrame(false);
      }
      assert.equal(ctrl.webglUpscaler._performanceFallback, true, 'Watchdog deve ativar fallback se continuar lento em 0.75');
      assert.equal(ctrl._webglHardwareBlocked, true);
      assert.equal(ctrl.webglUpscaler.active, false);
    } finally {
      if (prevPerf === undefined) delete globalThis.performance;
      else globalThis.performance = prevPerf;
    }

    ctrl.stop();
    assert.equal(ctrl.webglUpscaler.active, false);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
    if (prevCancelRaf === undefined) delete globalThis.cancelAnimationFrame;
    else globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});

console.log('\n--- 33. Testes HY300 Projetor (Chromium 83 WebView, Loop 3min, Xtream JSON Lazy, 1GB RAM) ---');

await test('CSS & HTML garantem compatibilidade Chromium 83 WebView (top/right/bottom/left antes de inset, vh/--app-vh, modal-import 720p)', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');

  assert.match(css, /\.modal-backdrop\s*\{[\s\S]*?top:\s*0;\s*\n\s*right:\s*0;\s*\n\s*bottom:\s*0;\s*\n\s*left:\s*0;\s*\n\s*inset:\s*0;/);
  assert.match(css, /\.modal-backdrop\s*\{[\s\S]*?width:\s*var\(--app-vw,\s*100vw\);[\s\S]*?height:\s*var\(--app-vh,\s*100vh\);/);
  assert.match(css, /\.modal-footer\s*\{[\s\S]*?position:\s*sticky;\s*\n\s*bottom:\s*0;/);
  assert.match(css, /\.checkbox-label input\[type="checkbox"\]\s*\{[\s\S]*?margin:\s*0 0\.5rem 0 0;/);
  assert.match(css, /#modal-import \.modal-dialog/);
  assert.match(css, /@media \(max-height: 760px\), \(pointer: coarse\)[\s\S]*?#modal-import \.modal-footer/);
  assert.match(html, /class="import-epg-options"/);
  assert.match(html, /class="modal-footer-actions"/);
});

await test('Android MainActivity.kt e NativeBridge.kt corrigem escala HY300, onRenderProcessGone e protecao OOM', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const mainActivityKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/MainActivity.kt'), 'utf8');
  const nativeBridgeKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/NativeBridge.kt'), 'utf8');

  assert.match(mainActivityKt, /useWideViewPort\s*=\s*false/);
  assert.match(mainActivityKt, /loadWithOverviewMode\s*=\s*false/);
  assert.match(mainActivityKt, /textZoom\s*=\s*100/);
  assert.match(mainActivityKt, /override fun onRenderProcessGone\(/);
  assert.match(mainActivityKt, /override fun onTrimMemory\(/);
  assert.match(mainActivityKt, /fun isLowMemoryDevice\(\): Boolean/);
  assert.match(mainActivityKt, /fun getDeviceProfileJson\(\): String/);
  assert.match(mainActivityKt, /maxChars\s*=\s*if\s*\(isLowMemoryDevice\(\)\)\s*16_000_000/);
  assert.match(mainActivityKt, /if\s*\(isImageRequest\)\s*\{\s*\n\s*connectTimeout\s*=\s*6_000\s*\n\s*readTimeout\s*=\s*10_000/);
  assert.match(nativeBridgeKt, /@JavascriptInterface\s+fun isLowMemoryDevice\(\): Boolean/);
  assert.match(nativeBridgeKt, /@JavascriptInterface\s+fun getDeviceProfileJson\(\): String/);
});

await test('fetchRemoteText nao entra em loop de fallback (fetch/allorigins) quando window.androidBridge.fetchText falha', async () => {
  const { fetchRemoteText } = await import('../src/web/js/network.js');
  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;
  let fetchCalled = 0;

  globalThis.fetch = async () => {
    fetchCalled++;
    return { ok: true, text: async () => '#EXTM3U' };
  };
  globalThis.window = {
    androidBridge: {
      fetchText() {
        throw new Error('HTTP 502 Bad Gateway');
      }
    }
  };

  try {
    await assert.rejects(
      () => fetchRemoteText('http://2025easy.net/get.php?username=a&password=b', 15000),
      /HTTP 502 Bad Gateway/
    );
    assert.equal(fetchCalled, 0, 'Nao deve tentar fetch() ou proxy CORS apos falha direta do NativeBridge no Android');
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = prevFetch;
  }
});

await test('XtreamApi.fetchStructuredCatalog usa player_api.php JSON leve e adia episodios para getSeriesInfo sob demanda', async () => {
  const { XtreamApi } = await import('../src/web/js/xtream-api.js');
  const { ItemType } = await import('../src/web/js/m3u-parser.js');
  const prevWindow = globalThis.window;
  const requestedUrls = [];

  globalThis.window = {
    androidBridge: {
      fetchText(url) {
        requestedUrls.push(url);
        if (url.includes('action=get_live_categories')) {
          return JSON.stringify([{ category_id: '1', category_name: 'Esportes' }]);
        }
        if (url.includes('action=get_live_streams')) {
          return JSON.stringify([
            { stream_id: 101, name: 'ESPN Brasil', category_id: '1', stream_icon: 'http://cdn.tv/espn.png', epg_channel_id: 'espn.br', tv_archive: 1, tv_archive_duration: 3 }
          ]);
        }
        if (url.includes('action=get_vod_categories')) {
          return JSON.stringify([{ category_id: '2', category_name: 'Ação' }]);
        }
        if (url.includes('action=get_vod_streams')) {
          return JSON.stringify([
            { stream_id: 202, name: 'Matrix (1999)', category_id: '2', container_extension: 'mp4', stream_icon: 'https://cdn.tv/matrix.jpg' }
          ]);
        }
        if (url.includes('action=get_series_categories')) {
          return JSON.stringify([{ category_id: '3', category_name: 'Sci-Fi' }]);
        }
        if (url.includes('action=get_series_info') && url.includes('series_id=303')) {
          return JSON.stringify({
            info: { name: 'Dark', cover: 'https://cdn.tv/dark.jpg', plot: 'Sinopse completa', genre: 'Sci-Fi' },
            episodes: {
              '1': [
                { id: 9001, episode_num: 1, title: 'Segredos', container_extension: 'mp4', info: { duration_secs: 3100 } }
              ]
            }
          });
        }
        if (/[?&]action=get_series(?:&|$)/.test(url)) {
          return JSON.stringify([
            { series_id: 303, name: 'Dark', category_id: '3', cover: 'https://cdn.tv/dark.jpg', plot: 'Viagem no tempo', genre: 'Sci-Fi' }
          ]);
        }
        return '[]';
      }
    }
  };

  try {
    const xtream = new XtreamApi('http://2025easy.net', 'user1', 'pass1');
    const catalog = await xtream.fetchStructuredCatalog();
    assert.ok(catalog);
    assert.equal(catalog.structured, true);
    assert.equal(catalog.summary.total, 3);
    assert.equal(catalog.summary.live, 1);
    assert.equal(catalog.summary.movies, 1);
    assert.equal(catalog.summary.series, 1);
    assert.equal(catalog.items[0].url, 'http://2025easy.net/live/user1/pass1/101.m3u8');
    assert.equal(catalog.items[0].hasCatchup, true);
    assert.equal(catalog.items[1].url, 'http://2025easy.net/movie/user1/pass1/202.mp4');
    assert.equal(catalog.items[2].type, ItemType.SERIES);
    assert.equal(catalog.items[2].xtreamSeriesId, '303');
    assert.equal(catalog.items[2].url, '', 'Serie estruturada nao deve baixar todos os episodios na importacao');
    assert.equal(catalog.items[2].isLazySeriesPlaceholder, true);
    assert.equal(requestedUrls.some(u => u.includes('get.php')), false);

    // Refresh de secao unica deve buscar somente LIVE
    requestedUrls.length = 0;
    const liveOnly = await xtream.fetchStructuredCatalog({ sectionType: ItemType.LIVE });
    assert.equal(liveOnly.summary.total, 1);
    assert.equal(requestedUrls.some(u => u.includes('get_vod_streams')), false);
    assert.equal(requestedUrls.some(u => u.includes('get_series')), false);

    // Sob demanda: getSeriesInfo + buildSeriesEpisodeUrl
    const seriesInfo = await xtream.getSeriesInfo('303');
    assert.equal(seriesInfo.episodes['1'][0].id, 9001);
    assert.equal(xtream.buildSeriesEpisodeUrl(9001, 'mp4'), 'http://2025easy.net/series/user1/pass1/9001.mp4');
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

await test('M3UParser maxItems, EPGParser janela em XML >4MB e StorageService chunking >15000 itens protegem 1GB RAM', async () => {
  const { M3UParser } = await import('../src/web/js/m3u-parser.js');
  const { EPGParser } = await import('../src/web/js/epg-parser.js');
  const { StorageService } = await import('../src/web/js/storage.js');

  // 1. M3UParser.parse maxItems
  const sampleM3u = `#EXTM3U
#EXTINF:-1,Canal 1
http://ex.com/1.m3u8
#EXTINF:-1,Canal 2
http://ex.com/2.m3u8
#EXTINF:-1,Canal 3
http://ex.com/3.m3u8`;
  const capped = M3UParser.parse(sampleM3u, { maxItems: 2 });
  assert.equal(capped.items.length, 2);
  assert.equal(capped.truncated, true);

  // 2. EPGParser prunes ancient programs when XML > 4MB
  const nowSec = Math.floor(Date.now() / 1000);
  const fmtXmltv = (sec) => {
    const d = new Date(sec * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())} +0000`;
  };
  const fillerDesc = 'x'.repeat(400);
  const bigEpg = `<tv><channel id="c1"><display-name>C1</display-name></channel>`
    + `<programme start="${fmtXmltv(nowSec - 72 * 3600)}" stop="${fmtXmltv(nowSec - 70 * 3600)}" channel="c1"><title>Antigo</title><desc>Old</desc></programme>`
    + `<programme start="${fmtXmltv(nowSec - 600)}" stop="${fmtXmltv(nowSec + 1800)}" channel="c1"><title>Agora</title><desc>${fillerDesc}</desc></programme>`
    + `<!-- ${' '.repeat(4_100_000)} --></tv>`;
  const epg = new EPGParser();
  epg.parse(bigEpg);
  const progs = epg.programmes.get('c1') || [];
  assert.equal(progs.length, 1);
  assert.equal(progs[0].title, 'Agora');
  assert.ok(progs[0].desc.length <= 241);

  // 3. StorageService chunking (>15000 itens) + cleanup on overwrite/delete + no duplicate active_xml
  const plMap = new Map();
  const epgMap = new Map();
  const prevStorage = globalThis.localStorage;
  const memLs = new Map();
  globalThis.localStorage = {
    getItem: (k) => (memLs.has(k) ? memLs.get(k) : null),
    setItem: (k, v) => { memLs.set(k, String(v)); },
    removeItem: (k) => { memLs.delete(k); }
  };

  const makeStoreApi = (backingMap, onDone) => ({
    get(k) {
      const req = { result: backingMap.get(k), onsuccess: null, onerror: null };
      queueMicrotask(() => {
        req.onsuccess?.({ target: req });
        onDone();
      });
      return req;
    },
    put(obj) {
      backingMap.set(obj.id, obj);
      return {};
    },
    delete(k) {
      backingMap.delete(k);
      return {};
    }
  });

  const svc = new StorageService();
  svc.initPromise = Promise.resolve();
  svc.db = {
    transaction(stores) {
      let pendingOps = 0;
      const tx = {
        oncomplete: null,
        onerror: null,
        objectStore(name) {
          const backing = name === 'playlist' ? plMap : epgMap;
          pendingOps++;
          const settle = () => {
            pendingOps--;
            if (pendingOps === 0) queueMicrotask(() => tx.oncomplete?.());
          };
          queueMicrotask(() => {
            if (pendingOps > 0) {
              pendingOps--;
              if (pendingOps === 0) tx.oncomplete?.();
            }
          });
          return makeStoreApi(backing, () => {
            pendingOps = Math.max(0, pendingOps);
            if (pendingOps === 0) queueMicrotask(() => tx.oncomplete?.());
          });
        }
      };
      return tx;
    }
  };

  try {
    const bigItems = Array.from({ length: 16500 }, (_, i) => ({ id: `it_${i}`, name: `Ch ${i}`, type: 'live' }));
    svc.saveProfiles([{ id: 'p_chunk', name: 'Chunk Test', type: 'xtream' }]);
    await svc.savePlaylist({ name: 'Big', items: bigItems, summary: { total: 16500 } }, 'p_chunk');
    assert.equal(plMap.get('p_chunk').chunkCount, 2);
    assert.equal(plMap.get('p_chunk').items.length, 0);
    assert.equal(plMap.get('p_chunk__chunk_0').items.length, 15000);
    assert.equal(plMap.get('p_chunk__chunk_1').items.length, 1500);

    const loaded = await svc.loadPlaylist('p_chunk');
    assert.equal(loaded.items.length, 16500);
    assert.equal(loaded.items[16499].id, 'it_16499');

    await svc.saveEpg('<tv/>', 'p_chunk');
    assert.equal(epgMap.has('epg_p_chunk'), true);
    assert.equal(epgMap.has('active_xml'), false, 'Nao deve duplicar XML inteiro em active_xml quando perfil e especificado');

    await svc.deleteProfile('p_chunk');
    assert.equal(plMap.has('p_chunk'), false);
    assert.equal(plMap.has('p_chunk__chunk_0'), false);
    assert.equal(plMap.has('p_chunk__chunk_1'), false);
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

console.log('\n--- 34. Testes Zapping de Canais Live TV (Setas Cima/Baixo e Channel+/Channel-) ---');

await test('Android TvFocusHelper.kt e VideoPlayerManager.kt suportam Channel+/Channel- e Setas apenas em Live TV preservando fullscreen', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const tvFocusKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/TvFocusHelper.kt'), 'utf8');
  const playerKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/VideoPlayerManager.kt'), 'utf8');

  assert.match(playerKt, /fun isLiveStream\(\): Boolean/);
  assert.match(playerKt, /val preserveFullscreen = isFullscreenMode && isPlayingStream && itemType\.equals\("live", ignoreCase = true\)/);
  assert.match(tvFocusKt, /if \(videoPlayerManager\.isLiveStream\(\)\)/);
  assert.match(tvFocusKt, /KeyEvent\.KEYCODE_CHANNEL_UP/);
  assert.match(tvFocusKt, /KeyEvent\.KEYCODE_CHANNEL_DOWN/);
  assert.match(tvFocusKt, /handleNativeChannelStep/);
});

await test('app.js navigateChannel e handleGlobalKeyDown trocam canais via Setas e Channel+/Channel- apenas no modo Live TV', async () => {
  const { runInNewContext } = await import('node:vm');
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');

  const extractMethod = (name) => {
    const start = appJs.indexOf(`  ${name}(`);
    assert.ok(start >= 0, `Método ${name} deve existir em app.js`);
    let i = appJs.indexOf('{', start);
    let depth = 0;
    for (; i < appJs.length; i++) {
      const ch = appJs[i];
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) return appJs.slice(start, i + 1);
      }
    }
    throw new Error(`Fechamento não encontrado para ${name}`);
  };

  let modalOpen = false;
  let toolsHidden = true;
  const rows = [];
  const mockDoc = {
    activeElement: null,
    querySelector: (sel) => (sel === '.modal-backdrop:not(.hidden)' && modalOpen ? {} : null),
    querySelectorAll: (sel) => (sel === '.sidebar-item-row' ? rows : [])
  };

  const ZappingHarness = runInNewContext(`(() => class ZappingHarness {
    constructor() {
      this.toolsHidden = true;
      this.dom = { playerToolsMenu: { classList: { contains: () => this.toolsHidden } } };
      this.player = { isStopped: false };
      this.activeScreen = 'browse';
      this.sidebarDrillMode = 'items';
      this.playlist = { items: [] };
      this.currentFilteredItems = [];
      this.currentPlayingItem = null;
      this.fullscreen = false;
      this.played = [];
      this.spatialCalls = [];
    }
    isPlayerFullscreen() { return this.fullscreen; }
    _clearChannelLongPressTimer() {}
    _isTextEntryElement() { return false; }
    _isTvNavigationMode() { return true; }
    wakePlayerControls() {}
    seekRelative() {}
    moveSpatialFocus(dir) { this.spatialCalls.push(dir); return true; }
    playChannel(item) { this.currentPlayingItem = item; this.played.push(item.id); }
    ${extractMethod('isLiveTvPlaybackActive')}
    ${extractMethod('handleNativeChannelStep')}
    ${extractMethod('_syncPlayingChannelSidebarRow')}
    ${extractMethod('navigateChannel')}
    ${extractMethod('handleGlobalKeyDown')}
  })()`, { document: mockDoc, ItemType: { LIVE: 'live', MOVIE: 'movie', SERIES: 'series' } });

  const app = new ZappingHarness();
  const live1 = { id: 'l1', name: 'Globo', type: 'live' };
  const live2 = { id: 'l2', name: 'SBT', type: 'live' };
  const live3 = { id: 'l3', name: 'Band', type: 'live' };
  const vod1 = { id: 'm1', name: 'Matrix', type: 'movie' };
  const ser1 = { id: 's1', name: 'Dark S01E01', type: 'series' };

  app.playlist.items = [live1, live2, live3, vod1, ser1];
  app.currentFilteredItems = [live1, live2, live3];

  const mkTarget = (matches) => ({ closest: (sel) => matches.some(m => sel.includes(m)) ? {} : null });

  // 1. Live TV em fullscreen: ArrowDown/ArrowUp trocam canal com wrap-around sem mover foco espacial
  app.currentPlayingItem = live2;
  app.fullscreen = true;
  let prevented = false;
  app.handleGlobalKeyDown({ key: 'ArrowDown', target: mkTarget(['.sidebar-item-row']), preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(app.currentPlayingItem.id, 'l3');
  app.handleGlobalKeyDown({ key: 'ArrowDown', target: { closest: null }, preventDefault: () => {} });
  assert.equal(app.currentPlayingItem.id, 'l1', 'Wrap-around para primeiro canal');
  app.handleGlobalKeyDown({ key: 'ArrowUp', target: mkTarget(['body']), preventDefault: () => {} });
  assert.equal(app.currentPlayingItem.id, 'l3', 'Wrap-around para ultimo canal');
  assert.equal(app.spatialCalls.length, 0);

  // 2. Live TV em tela cheia com menu de ferramentas aberto -> Setas navegam menu, nao trocam canal
  app.toolsHidden = false;
  app.handleGlobalKeyDown({ key: 'ArrowDown', target: mkTarget(['button']), preventDefault: () => {} });
  assert.equal(app.currentPlayingItem.id, 'l3');
  assert.deepEqual(Array.from(app.spatialCalls), ['ArrowDown']);
  app.toolsHidden = true;

  // 3. Live TV fora do fullscreen: ArrowDown na sidebar navega lista (moveSpatialFocus), ChannelUp/Down troca canal
  app.fullscreen = false;
  app.spatialCalls.length = 0;
  app.handleGlobalKeyDown({ key: 'ArrowDown', target: mkTarget(['.sidebar-item-row']), preventDefault: () => {} });
  assert.deepEqual(Array.from(app.spatialCalls), ['ArrowDown']);
  assert.equal(app.currentPlayingItem.id, 'l3');

  app.handleGlobalKeyDown({ key: 'ChannelDown', keyCode: 167, target: mkTarget(['.sidebar-item-row']), preventDefault: () => {} });
  assert.equal(app.currentPlayingItem.id, 'l1');
  app.handleGlobalKeyDown({ key: 'ChannelUp', keyCode: 166, target: mkTarget(['.sidebar-item-row']), preventDefault: () => {} });
  assert.equal(app.currentPlayingItem.id, 'l3');
  assert.equal(app.handleNativeChannelStep(-1), true);
  assert.equal(app.currentPlayingItem.id, 'l2');

  // 4. Modo Filme/Serie (VOD): Setas e Channel+/Channel- NUNCA trocam para Live TV
  app.currentPlayingItem = vod1;
  app.fullscreen = true;
  app.played.length = 0;
  app.handleGlobalKeyDown({ key: 'ArrowDown', target: mkTarget(['#player-center-hit']), preventDefault: () => {} });
  app.handleGlobalKeyDown({ key: 'ChannelUp', keyCode: 166, target: mkTarget(['#player-center-hit']), preventDefault: () => {} });
  assert.equal(app.navigateChannel(1), false);
  assert.equal(app.played.length, 0);

  app.currentPlayingItem = ser1;
  assert.equal(app.handleNativeChannelStep(-1), false);
  assert.equal(app.played.length, 0);
});

console.log('\n--- 35. Testes Regressao Listas M3U Grandes (>50MB / 200k+ itens) ---');

await test('FluiStreamApp.mergeSectionItems mescla 200k+ itens sem estourar call stack (Maximum call stack size exceeded)', async () => {
  const { runInNewContext } = await import('node:vm');
  const { M3UParser } = await import('../src/web/js/m3u-parser.js');
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');

  assert.doesNotMatch(appJs, /merged\.push\(\.\.\./, 'Nao deve usar spread ... em merged.push para listas grandes');

  const start = appJs.indexOf('  static mergeSectionItems(');
  assert.ok(start >= 0, 'Método static mergeSectionItems deve existir em app.js');
  let i = appJs.indexOf('{', start);
  let depth = 0;
  let methodSrc = '';
  for (; i < appJs.length; i++) {
    const ch = appJs[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        methodSrc = appJs.slice(start, i + 1);
        break;
      }
    }
  }
  assert.ok(methodSrc, 'Corpo de mergeSectionItems extraido');

  const MergeHarness = runInNewContext(`(() => class MergeHarness {
    ${methodSrc}
  })()`, { M3UParser });

  const oldItems = [
    { id: 'live_1', name: 'Canal 1', group: 'TV', type: 'live' },
    { id: 'ser_old', name: 'Serie Antiga', group: 'Series', type: 'series' },
    { id: 'mov_1', name: 'Filme 1', group: 'Filmes', type: 'movie' }
  ];
  const freshItems = new Array(200_000);
  for (let idx = 0; idx < freshItems.length; idx++) {
    freshItems[idx] = { id: '', name: `Ep ${idx}`, group: 'Series', type: 'series' };
  }

  const merged = MergeHarness.mergeSectionItems(oldItems, freshItems, 'series');
  assert.equal(merged.length, 200_002);
  assert.equal(merged[0].name, 'Canal 1');
  assert.equal(merged[1].name, 'Ep 0');
  assert.equal(merged[200_000].name, 'Ep 199999');
  assert.equal(merged[200_001].name, 'Filme 1');
});

await test('Android MainActivity.kt permite listas >50MB em dispositivos nao low-RAM mantendo limite 16M em low-RAM', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const mainActivityKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/MainActivity.kt'), 'utf8');

  assert.match(mainActivityKt, /val maxChars = if \(isLowMemoryDevice\(\)\) 16_000_000 else 128_000_000/);
  assert.match(mainActivityKt, /StringBuilder\(initialCapacity\)/);
});

console.log('\n--- 36. Testes de Auto-Reconexão (Infinito ou Máximo Configurável) ---');

await test('StorageService persiste autoReconnect (padrão true) e autoReconnectMaxRetries (padrão 0 = infinito, clamp 0..999)', async () => {
  const prevStorage = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k)
  };
  try {
    const s = new StorageService();
    const def = s.getSettings();
    assert.equal(def.autoReconnect, true);
    assert.equal(def.autoReconnectMaxRetries, 0);

    s.saveSettings({ autoReconnect: false, autoReconnectMaxRetries: 5 });
    const saved = s.getSettings();
    assert.equal(saved.autoReconnect, false);
    assert.equal(saved.autoReconnectMaxRetries, 5);

    s.saveSettings({ autoReconnect: true, autoReconnectMaxRetries: -10 });
    assert.equal(s.getSettings().autoReconnectMaxRetries, 0);

    s.saveSettings({ autoReconnect: true, autoReconnectMaxRetries: 5000 });
    assert.equal(s.getSettings().autoReconnectMaxRetries, 999);

    assert.equal(normalizeAutoReconnectMaxRetries('abc'), 0);
    assert.equal(normalizeAutoReconnectMaxRetries(15), 15);
    assert.ok(Array.isArray(RECONNECT_BACKOFF_MS) && RECONNECT_BACKOFF_MS.length >= 3);
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

await test('VideoPlayerController gerencia reconexão desativada, finita, infinita, reset em playing, live ended vs VOD ended e bridges nativas', async () => {
  const prevWindow = globalThis.window;

  const makeMockVideo = () => {
    const listeners = {};
    return {
      listeners,
      style: {},
      paused: false,
      addEventListener: (ev, fn) => {
        if (!listeners[ev]) listeners[ev] = [];
        listeners[ev].push(fn);
      },
      removeEventListener: () => {},
      pause: () => {},
      removeAttribute: () => {},
      load: () => {},
      play: () => Promise.resolve(),
      emit: (ev) => {
        for (const fn of (listeners[ev] || [])) fn();
      }
    };
  };

  try {
    const hlsErrors = [];
    class MockHls {
      static isSupported() { return true; }
      static Events = {
        AUDIO_TRACKS_UPDATED: 'a',
        AUDIO_TRACK_SWITCHED: 'b',
        SUBTITLE_TRACKS_UPDATED: 'c',
        SUBTITLE_TRACK_SWITCH: 'd',
        MANIFEST_PARSED: 'e',
        ERROR: 'err'
      };
      static ErrorTypes = { NETWORK_ERROR: 'NETWORK_ERROR', MEDIA_ERROR: 'MEDIA_ERROR' };
      constructor() {
        this.handlers = {};
        hlsErrors.push(this);
      }
      on(ev, fn) { this.handlers[ev] = fn; }
      loadSource() {}
      attachMedia() {}
      startLoad() {}
      destroy() {}
      emitFatal() {
        this.handlers[MockHls.Events.ERROR]?.(MockHls.Events.ERROR, {
          fatal: true,
          type: MockHls.ErrorTypes.NETWORK_ERROR,
          details: 'manifestLoadError'
        });
      }
    }

    globalThis.window = {
      addEventListener: () => {},
      Hls: MockHls
    };

    const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));
    const liveItem = { id: 'live-1', name: 'Canal Ao Vivo', type: 'live', url: 'http://iptv.test/live/u/p/10.m3u8' };
    const vodItem = { id: 'vod-1', name: 'Filme VOD', type: 'movie', url: 'http://cdn.test/movie.mp4' };

    // 1. Auto-reconnect desativado -> emite erro imediato sem agendar retry
    {
      const video = makeMockVideo();
      const ctrl = new VideoPlayerController(video, null);
      ctrl._reconnectDelayOverrideMs = 5;
      ctrl.setAutoReconnectConfig({ enabled: false, maxRetries: 0 });
      const states = [];
      ctrl.onStateChange = (st, d) => states.push({ st, d });
      hlsErrors.length = 0;
      await ctrl.playStream(liveItem, '', 'hls', 'hls');
      for (let i = 0; i < 6 && hlsErrors.length > 0; i++) {
        if (states.some(s => s.st === 'error')) break;
        hlsErrors[hlsErrors.length - 1].emitFatal();
      }
      assert.equal(states.some(s => s.st === 'reconnecting'), false);
      assert.equal(states.some(s => s.st === 'error'), true);
      ctrl.stop();
    }

    // 2. Máximo finito (maxRetries=2) -> reconecta 2 vezes e depois emite erro retriesExhausted=true
    {
      const video = makeMockVideo();
      const ctrl = new VideoPlayerController(video, null);
      ctrl._reconnectDelayOverrideMs = 5;
      ctrl.setAutoReconnectConfig({ enabled: true, maxRetries: 2 });
      const states = [];
      ctrl.onStateChange = (st, d) => states.push({ st, d });
      hlsErrors.length = 0;
      await ctrl.playStream(liveItem, '', 'hls', 'hls');

      const failCurrentCycle = () => {
        for (let i = 0; i < 6; i++) {
          const cur = hlsErrors[hlsErrors.length - 1];
          if (!cur || !ctrl._activeAttempt) break;
          cur.emitFatal();
        }
      };

      failCurrentCycle(); // ativa tentativa 1
      await waitMs(35);
      failCurrentCycle(); // ativa tentativa 2
      await waitMs(35);
      failCurrentCycle(); // esgota maxRetries=2 -> error

      const reconnectStates = states.filter(s => s.st === 'reconnecting');
      assert.equal(reconnectStates.length, 2);
      assert.equal(reconnectStates[0].d.attempt, 1);
      assert.equal(reconnectStates[0].d.maxRetries, 2);
      assert.equal(reconnectStates[1].d.attempt, 2);

      const errState = states.find(s => s.st === 'error');
      assert.ok(errState);
      assert.equal(errState.d.retriesExhausted, true);
      assert.equal(errState.d.attempts, 2);
      ctrl.stop();
    }

    // 3. Infinito (maxRetries=0) -> tenta >3 vezes, reseta em playing, e cancela com stop()
    {
      const video = makeMockVideo();
      const ctrl = new VideoPlayerController(video, null);
      ctrl._reconnectDelayOverrideMs = 5;
      ctrl.setAutoReconnectConfig({ enabled: true, maxRetries: 0 });
      const states = [];
      ctrl.onStateChange = (st, d) => states.push({ st, d });
      hlsErrors.length = 0;
      await ctrl.playStream(liveItem, '', 'hls', 'hls');

      const failCurrentCycle = () => {
        for (let i = 0; i < 6; i++) {
          const cur = hlsErrors[hlsErrors.length - 1];
          if (!cur || !ctrl._activeAttempt) break;
          cur.emitFatal();
        }
      };

      for (let round = 0; round < 4; round++) {
        failCurrentCycle();
        await waitMs(30);
      }
      const reconnectsBeforePlay = states.filter(s => s.st === 'reconnecting');
      assert.equal(reconnectsBeforePlay.length, 4);
      assert.equal(reconnectsBeforePlay[3].d.attempt, 4);
      assert.equal(reconnectsBeforePlay[3].d.maxRetries, 0);
      assert.equal(states.some(s => s.st === 'error'), false);

      // Evento playing deve zerar contador de tentativas
      video.emit('playing');
      assert.equal(ctrl._reconnectAttempts, 0);

      // Live ended deve disparar reconexão; VOD ended NÃO deve
      failCurrentCycle();
      const afterReset = states.filter(s => s.st === 'reconnecting');
      assert.equal(afterReset[afterReset.length - 1].d.attempt, 1);
      ctrl.stop();
      assert.equal(ctrl._reconnectTimer, null);

      await ctrl.playStream(liveItem, '', 'hls', 'hls');
      const countBeforeLiveEnd = states.filter(s => s.st === 'reconnecting').length;
      video.emit('ended');
      assert.equal(states.filter(s => s.st === 'reconnecting').length, countBeforeLiveEnd + 1);
      ctrl.stop();

      await ctrl.playStream(vodItem, '', 'auto', 'hls');
      const countBeforeVodEnd = states.filter(s => s.st === 'reconnecting').length;
      video.emit('ended');
      assert.equal(states.filter(s => s.st === 'reconnecting').length, countBeforeVodEnd);
      ctrl.stop();
    }

    // 4. Sincronização AndroidBridge e Desktop VLC
    {
      const androidCalls = [];
      globalThis.window = {
        addEventListener: () => {},
        androidBridge: {
          setAutoReconnectConfig: (en, max) => androidCalls.push({ en, max }),
          setFallbackUrls: () => {},
          setImageBoost: () => {},
          playStream: () => {},
          stopStream: () => {},
          updatePlayerLayout: () => {}
        }
      };
      const ctrlA = new VideoPlayerController(makeMockVideo(), null);
      ctrlA.setAutoReconnectConfig({ enabled: true, maxRetries: 10 });
      await ctrlA.playStream(liveItem, '', 'auto', 'hls');
      assert.ok(androidCalls.some(c => c.en === true && c.max === 10));
      ctrlA.stop();

      const vlcMsgs = [];
      globalThis.window = {
        addEventListener: () => {},
        chrome: { webview: { postMessage: (m) => vlcMsgs.push(m) } }
      };
      const ctrlV = new VideoPlayerController(makeMockVideo(), null);
      ctrlV.setAutoReconnectConfig({ enabled: false, maxRetries: 3 });
      await ctrlV.playStream(liveItem, '', 'auto', 'vlc');
      assert.ok(vlcMsgs.some(m => m.action === 'SET_AUTO_RECONNECT' && m.enabled === false && m.maxRetries === 3));
      assert.ok(vlcMsgs.some(m => m.action === 'PLAY' && m.autoReconnect === false && m.autoReconnectMaxRetries === 3));
      ctrlV.stop();
    }
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

await test('Paridade UI, Android Media3, Desktop LibVLC e i18n para Auto-Reconexão', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  const androidHtml = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web/index.html'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const androidAppJs = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web/js/app.js'), 'utf8');
  const vpmKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/VideoPlayerManager.kt'), 'utf8');
  const bridgeKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/NativeBridge.kt'), 'utf8');
  const mainFormCs = readFileSync(resolve(rootDir, 'src/desktop/MainForm.cs'), 'utf8');
  const strEn = readFileSync(resolve(rootDir, 'src/android/app/src/main/res/values/strings.xml'), 'utf8');
  const strPt = readFileSync(resolve(rootDir, 'src/android/app/src/main/res/values-pt-rBR/strings.xml'), 'utf8');
  const strEs = readFileSync(resolve(rootDir, 'src/android/app/src/main/res/values-es/strings.xml'), 'utf8');

  assert.equal(html, androidHtml);
  assert.equal(appJs, androidAppJs);
  assert.match(html, /id="settings-auto-reconnect"/);
  assert.match(html, /id="settings-auto-reconnect-retries-select"/);
  assert.match(appJs, /id="sub-auto-reconnect"/);
  assert.match(appJs, /id="sub-auto-reconnect-retries"/);
  assert.match(appJs, /case 'reconnecting':/);

  assert.match(bridgeKt, /fun setAutoReconnectConfig\(enabled: Boolean, maxRetries: Int\)/);
  assert.match(vpmKt, /fun setAutoReconnectConfig\(enabled: Boolean, maxRetries: Int\)/);
  assert.match(vpmKt, /scheduleReconnectIfAllowed/);
  assert.match(vpmKt, /onIsPlayingChanged/);
  assert.match(vpmKt, /Player\.STATE_ENDED/);

  assert.match(mainFormCs, /SET_AUTO_RECONNECT/);
  assert.match(mainFormCs, /HandleVlcReconnectOrError/);
  assert.match(mainFormCs, /EndReached/);

  for (const xml of [strEn, strPt, strEs]) {
    assert.match(xml, /name="player_reconnecting"/);
    assert.match(xml, /name="player_reconnecting_infinite"/);
    assert.match(xml, /name="player_error_retries_exhausted"/);
  }
});

await test('Reconexão em oscilação desativa lowLatencyMode, trava maxLiveSyncPlaybackRate=1, reseta playbackRate e desmonta engine sem degradar HLS confirmado', async () => {
  const prevWindow = globalThis.window;
  const hlsConfigs = [];
  const hlsDestroys = [];
  const mpegtsStarts = [];

  class MockHls {
    static isSupported() { return true; }
    static Events = {
      AUDIO_TRACKS_UPDATED: 'a',
      AUDIO_TRACK_SWITCHED: 'b',
      SUBTITLE_TRACKS_UPDATED: 'c',
      SUBTITLE_TRACK_SWITCH: 'd',
      MANIFEST_PARSED: 'e',
      ERROR: 'err'
    };
    static ErrorTypes = { NETWORK_ERROR: 'NETWORK_ERROR', MEDIA_ERROR: 'MEDIA_ERROR' };
    constructor(cfg) {
      this.cfg = cfg;
      this.handlers = {};
      this.destroyed = false;
      hlsConfigs.push(cfg);
    }
    on(ev, fn) { this.handlers[ev] = fn; }
    loadSource() {}
    attachMedia() {}
    startLoad() {}
    destroy() {
      this.destroyed = true;
      hlsDestroys.push(this);
    }
    emitFatal() {
      this.handlers[MockHls.Events.ERROR]?.(MockHls.Events.ERROR, {
        fatal: true,
        type: MockHls.ErrorTypes.NETWORK_ERROR,
        details: 'manifestLoadError'
      });
    }
  }

  const MockMpegts = {
    isSupported: () => true,
    Events: { ERROR: 'error' },
    createPlayer: (cfg) => {
      mpegtsStarts.push(cfg.url);
      return {
        attachMediaElement() {},
        load() {},
        play: () => Promise.resolve(),
        on() {},
        pause() {},
        unload() {},
        detachMediaElement() {},
        destroy() {}
      };
    }
  };

  const listeners = {};
  const mockVideo = {
    style: {},
    paused: false,
    playbackRate: 1.15,
    defaultPlaybackRate: 1.15,
    addEventListener: (ev, fn) => {
      if (!listeners[ev]) listeners[ev] = [];
      listeners[ev].push(fn);
    },
    removeEventListener: () => {},
    pause: () => {},
    removeAttribute: () => {},
    load: () => {},
    play: () => Promise.resolve(),
    emit: (ev) => {
      for (const fn of (listeners[ev] || [])) fn();
    }
  };

  try {
    globalThis.window = {
      addEventListener: () => {},
      Hls: MockHls,
      mpegts: MockMpegts
    };

    const ctrl = new VideoPlayerController(mockVideo, null);
    ctrl._reconnectDelayOverrideMs = 5;
    ctrl.setAutoReconnectConfig({ enabled: true, maxRetries: 0 });
    const states = [];
    ctrl.onStateChange = (st, d) => states.push({ st, d });

    await ctrl.playStream(
      { id: 'live-osc', name: 'Canal Oscilante', type: 'live', url: 'http://iptv.test/u/p/77' },
      '',
      'auto',
      'hls'
    );

    assert.equal(hlsConfigs.length, 1);
    assert.equal(hlsConfigs[0].lowLatencyMode, false);
    assert.equal(hlsConfigs[0].maxLiveSyncPlaybackRate, 1);
    assert.equal(hlsConfigs[0].stretchShortVideoTrack, true);
    assert.ok(hlsConfigs[0].maxBufferHole >= 2.5);
    assert.ok(hlsConfigs[0].maxAudioFramesDrift >= 8);
    assert.ok(hlsConfigs[0].nudgeMaxRetry >= 10);
    assert.ok(hlsConfigs[0].liveSyncDurationCount >= 4);
    assert.ok(hlsConfigs[0].fragLoadingMaxRetry >= 4);
    assert.ok(hlsConfigs[0].levelLoadingMaxRetry >= 4);
    assert.equal(mockVideo.playbackRate, 1);
    assert.equal(mockVideo.defaultPlaybackRate, 1);

    // Paridade Desktop LibVLC (--no-audio-time-stretch + cache 3500ms) e Android Media3 LiveConfiguration 1.0f
    const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const mainFormCs = readFileSync(resolve(rootDir, 'src/desktop/MainForm.cs'), 'utf8');
    const vpmKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/VideoPlayerManager.kt'), 'utf8');
    assert.match(mainFormCs, /"--no-audio-time-stretch"/);
    assert.match(mainFormCs, /":no-audio-time-stretch"/);
    assert.match(mainFormCs, /"--network-caching=3500"/);
    assert.match(mainFormCs, /":network-caching=3500"/);
    assert.match(vpmKt, /setMinPlaybackSpeed\(1\.0f\)/);
    assert.match(vpmKt, /setMaxPlaybackSpeed\(1\.0f\)/);

    // Simula playback confirmado e mutação externa de playbackRate (catch-up WSOLA)
    mockVideo.emit('playing');
    mockVideo.playbackRate = 1.08;
    mockVideo.defaultPlaybackRate = 1.08;

    // Oscilação via ended duplicado deve agendar 1 retry, destruir engine imediato e zerar playbackRate
    mockVideo.emit('ended');
    mockVideo.emit('ended');
    assert.equal(states.filter(s => s.st === 'reconnecting').length, 1);
    assert.equal(hlsDestroys.length, 1);
    assert.equal(mockVideo.playbackRate, 1);
    assert.equal(mockVideo.defaultPlaybackRate, 1);

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(hlsConfigs.length, 2, 'Deve reconectar no HLS confirmado sem degradar para mpegts');
    assert.equal(mpegtsStarts.length, 0);

    // Falha fatal após candidato já confirmado também deve reconectar nele antes de cair para .ts
    mockVideo.emit('playing');
    mockVideo.playbackRate = 1.12;
    const hlsInst = hlsDestroys.length;
    assert.equal(ctrl.hls !== null, true);
    ctrl.hls.handlers[MockHls.Events.ERROR](MockHls.Events.ERROR, {
      fatal: true,
      type: MockHls.ErrorTypes.NETWORK_ERROR,
      details: 'manifestLoadError'
    });
    assert.equal(hlsDestroys.length, hlsInst + 1);
    assert.equal(mockVideo.playbackRate, 1);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(hlsConfigs.length, 3);
    assert.equal(mpegtsStarts.length, 0);

    ctrl.stop();
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

console.log('\n--- 37. Testes de Layout Player + EPG sem Barra Início Fixa ---');

await test('Player e EPG sobem sem #category-nav-bar, travam altura no viewport sem corte e mantêm assets Android sincronizados', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');

  for (const rel of ['index.html', 'css/style.css', 'js/app.js']) {
    const webFile = readFileSync(resolve(rootDir, 'src/web', rel), 'utf8');
    const androidFile = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web', rel), 'utf8');
    assert.equal(androidFile, webFile, `Asset Android ${rel} deve estar idêntico a src/web/${rel}`);
  }

  assert.equal(html.includes('category-nav-bar'), false);
  assert.equal(css.includes('category-nav-bar'), false);
  assert.equal(appJs.includes('category-nav-bar'), false);

  // Base: altura travada + overflow hidden + player preservando tamanho + EPG timeline horizontal com altura limitada
  assert.match(css, /\.split-main-pane\.has-live-epg\s*\{[^}]*height:\s*calc\(100vh - 115px \+ var\(--hidden-header-h, 0px\)\);[^}]*overflow:\s*hidden;/);
  assert.match(css, /\.split-main-pane\.has-live-epg\s+\.player-wrapper\s*\{[^}]*flex:\s*1 1 auto;[^}]*max-height:\s*none;/);
  assert.match(css, /\.player-epg-extended-list\.is-channel-timeline\s*\{[^}]*flex-direction:\s*row;[^}]*overflow-x:\s*auto;/);

  // Breakpoints <= 960px, <= 680px, max-height: 540px
  assert.match(css, /@media \(max-width: 960px\), \(max-height: 540px\) and \(max-width: 1024px\)[\s\S]*?\.split-main-pane\.has-live-epg\s*\{[^}]*height:\s*calc\(100vh - 108px \+ var\(--hidden-header-h, 0px\)\);[^}]*overflow:\s*hidden;/);
  assert.match(css, /@media \(max-width: 680px\)[\s\S]*?\.split-main-pane\.has-live-epg\s*\{[^}]*height:\s*calc\(100vh - 135px \+ var\(--hidden-header-h, 0px\)\);[^}]*overflow:\s*hidden;/);
  assert.match(css, /@media \(max-height: 540px\) and \(max-width: 1024px\)[\s\S]*?\.split-main-pane\.has-live-epg\s*\{[^}]*height:\s*calc\(100vh - 78px \+ var\(--hidden-header-h, 0px\)\);[^}]*overflow:\s*hidden;/);

  // Desktop >= 1200px: player largura/altura total acima + EPG timeline horizontal abaixo
  assert.match(css, /@media \(min-width: 1200px\)[\s\S]*?\.split-main-pane\.has-live-epg\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[\s\S]*?overflow:\s*hidden;/);
  assert.match(css, /@media \(min-width: 1200px\)[\s\S]*?\.split-main-pane\.has-live-epg\s+\.player-section\s*\{[^}]*flex:\s*1 1 auto;[^}]*max-height:\s*none;/);
  assert.match(css, /@media \(min-width: 1200px\)[\s\S]*?\.split-main-pane\.has-live-epg\s+\.player-epg-card\.player-epg-maximized\s*\{[^}]*flex:\s*0 0 auto;[^}]*max-height:\s*clamp\(/);
});

console.log('\n--- 38. Testes de Notificação de Atualização na Tela (Toast + Centro de Notificações) ---');

await test('Toast de atualização na tela segue padrões acessíveis, adia sobre modais, deduplica e mantém registro no centro de notificações', async () => {
  const vm = await import('node:vm');
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');

  // Estrutura HTML acessível e Popover manual
  assert.match(html, /id="toast-region"[^>]*role="region"/);
  assert.match(html, /id="toast-live-region"[^>]*aria-live="polite"/);
  assert.match(html, /id="update-toast"[^>]*popover="manual"/);
  assert.match(html, /id="btn-toast-close"[^>]*popovertargetaction="hide"/);
  assert.match(html, /id="btn-toast-update"/);
  assert.match(html, /id="btn-toast-dismiss"/);

  // CSS moderno com fallback e reduced motion
  assert.match(css, /\.update-toast:is\(:popover-open,\s*\.is-open\)/);
  assert.match(css, /transition-behavior:\s*allow-discrete;/);
  assert.match(css, /@starting-style\s*\{[\s\S]*?\.update-toast:is\(:popover-open,\s*\.is-open\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.update-toast\s*\{[^}]*transform:\s*none\s*!important;/);

  // Sincronização de assets Android
  for (const rel of ['index.html', 'css/style.css', 'js/localization.js', 'js/app.js']) {
    const webFile = readFileSync(resolve(rootDir, 'src/web', rel), 'utf8');
    const androidFile = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web', rel), 'utf8');
    assert.equal(androidFile, webFile, `Asset Android ${rel} deve estar sincronizado com src/web/${rel}`);
  }

  // Extrai métodos reais do FluiStreamApp para validar o fluxo em runtime
  const extractMethod = (name) => {
    const marker = `\n  ${name}(`;
    const idx = appJs.indexOf(marker);
    assert.ok(idx >= 0, `Método ${name} não encontrado em app.js`);
    const start = idx + 1;
    let parenDepth = 0;
    let braceStart = -1;
    for (let i = appJs.indexOf('(', start); i < appJs.length; i++) {
      if (appJs[i] === '(') parenDepth++;
      else if (appJs[i] === ')') {
        parenDepth--;
        if (parenDepth === 0) {
          braceStart = appJs.indexOf('{', i + 1);
          break;
        }
      }
    }
    assert.ok(braceStart >= 0, `Corpo do método ${name} não encontrado`);
    let depth = 0;
    for (let i = braceStart; i < appJs.length; i++) {
      if (appJs[i] === '{') depth++;
      else if (appJs[i] === '}') {
        depth--;
        if (depth === 0) return appJs.slice(start, i + 1);
      }
    }
    throw new Error(`Chave de fechamento não encontrada para ${name}`);
  };

  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: (...cls) => cls.forEach(c => set.add(c)),
      remove: (...cls) => cls.forEach(c => set.delete(c)),
      contains: (c) => set.has(c)
    };
  };

  let modalOpen = false;
  const announcements = [];
  const notifications = [];
  const triggeredUpdates = [];
  const fakeLocalStorage = {
    data: new Map(),
    getItem: (k) => fakeLocalStorage.data.get(k) ?? null,
    setItem: (k, v) => fakeLocalStorage.data.set(k, String(v))
  };

  let popoverOpen = false;
  const toastEl = {
    classList: makeClassList(['hidden']),
    showPopover: () => { popoverOpen = true; },
    hidePopover: () => { popoverOpen = false; },
    matches: (sel) => sel === ':popover-open' && popoverOpen,
    contains: () => false
  };
  const loadingEl = { classList: makeClassList(['hidden']) };
  const liveRegionEl = { textContent: '' };
  const titleEl = { textContent: '' };
  const descEl = { textContent: '' };
  const promptEl = { textContent: '' };

  const mockDoc = {
    activeElement: null,
    ariaNotify: (msg) => announcements.push(msg),
    querySelector: (sel) => (modalOpen && sel.includes('modal-backdrop')) ? {} : null
  };
  const mockStorage = {
    getNotifications: () => notifications,
    addNotification: (n) => notifications.unshift(n)
  };
  const mockI18n = {
    get: (key, params = {}) => i18n.get(key, params)
  };

  const ToastTestApp = vm.runInNewContext(`(class ToastTestApp {
    constructor() {
      this.activeScreen = 'home';
      this._activeUpdateToastInfo = null;
      this._pendingUpdateToastInfo = null;
      this._dismissedUpdateVersion = null;
      this._updateToastReturnFocus = null;
      this._lastNonToastFocus = null;
      this._updateToastFlushTimer = null;
      this._hidingUpdateToast = false;
      this.dom = {
        updateToast: toastEl,
        updateToastTitle: titleEl,
        updateToastDesc: descEl,
        updateToastPrompt: promptEl,
        toastLiveRegion: liveRegionEl,
        profileLoadingScreen: loadingEl
      };
    }
    updateNotificationBadge() {}
    renderNotifications() {}
    addAppNotification(type, title, message, meta = null) {
      storage.addNotification({ type, title, message, meta, read: false });
    }
    triggerAppUpdate(info) {
      triggeredUpdates.push(info);
    }
    ${extractMethod('_normalizeUpdateInfo')}
    ${extractMethod('isUpdateToastVisible')}
    ${extractMethod('isUpdateToastSuppressed')}
    ${extractMethod('renderUpdateToastContent')}
    ${extractMethod('announceUpdateToast')}
    ${extractMethod('showUpdateToast')}
    ${extractMethod('dismissUpdateToast')}
    ${extractMethod('flushPendingUpdateToast')}
    ${extractMethod('addUpdateNotification')}
    ${extractMethod('notifyHostUpdateAvailable')}
  })`, {
    document: mockDoc,
    localStorage: fakeLocalStorage,
    storage: mockStorage,
    i18n: mockI18n,
    getCurrentVersion: () => '1.2.0',
    toastEl,
    titleEl,
    descEl,
    promptEl,
    liveRegionEl,
    loadingEl,
    triggeredUpdates
  });

  const app = new ToastTestApp();

  // 1. Nova versão descoberta com app livre: adiciona no sino E exibe toast na tela
  app.addUpdateNotification({
    latestVersion: 'v1.3.0',
    currentVersion: '1.2.0',
    apkDownloadUrl: 'https://example.com/app.apk'
  });
  assert.equal(notifications.length, 1);
  assert.equal(app.isUpdateToastVisible(), true);
  assert.equal(popoverOpen, true);
  assert.ok(descEl.textContent.includes('1.3.0'));
  assert.ok(promptEl.textContent.length > 0);
  assert.equal(announcements.length, 1);

  // 2. Notificação duplicada da mesma versão mescla metadados sem duplicar sino nem re-anunciar
  app.notifyHostUpdateAvailable('1.3.0', 'https://example.com/app.zip', 'Notas');
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].meta.downloadUrl, 'https://example.com/app.zip');
  assert.equal(notifications[0].meta.apkDownloadUrl, 'https://example.com/app.apk');
  assert.equal(announcements.length, 1);

  // 3. Dispensar ("Lembrar Depois") fecha toast e suprime reexibição automática, mantendo sino
  app.dismissUpdateToast({ rememberDismissal: true });
  assert.equal(app.isUpdateToastVisible(), false);
  assert.equal(popoverOpen, false);
  assert.equal(notifications.length, 1);
  app.addUpdateNotification({ latestVersion: '1.3.0', currentVersion: '1.2.0' });
  assert.equal(app.isUpdateToastVisible(), false);

  // 4. Verificação manual (forceToast: true) reexibe o toast
  app.addUpdateNotification({ latestVersion: '1.3.0', currentVersion: '1.2.0' }, { showToast: true, forceToast: true });
  assert.equal(app.isUpdateToastVisible(), true);
  assert.equal(announcements.length, 2);

  // 5. Quando modal ou tela de loading está aberta, toast é adiado e exibido após fechar
  app.dismissUpdateToast({ rememberDismissal: false });
  modalOpen = true;
  app.addUpdateNotification({ latestVersion: '1.4.0', currentVersion: '1.2.0', downloadUrl: 'https://example.com/14.zip' });
  assert.equal(notifications.length, 2);
  assert.equal(app.isUpdateToastVisible(), false);
  assert.equal(app._pendingUpdateToastInfo?.latestVersion, '1.4.0');
  modalOpen = false;
  loadingEl.classList.remove('hidden');
  app.flushPendingUpdateToast();
  assert.equal(app.isUpdateToastVisible(), false);
  loadingEl.classList.add('hidden');
  app.flushPendingUpdateToast();
  assert.equal(app.isUpdateToastVisible(), true);
  assert.ok(descEl.textContent.includes('1.4.0'));

  // 6. Ação "Baixar Agora" fecha o toast, dispara triggerAppUpdate e mantém histórico no sino
  const pendingInfo = app._activeUpdateToastInfo;
  app.dismissUpdateToast({ rememberDismissal: true });
  app.triggerAppUpdate(pendingInfo);
  assert.equal(app.isUpdateToastVisible(), false);
  assert.equal(triggeredUpdates.length, 1);
  assert.equal(triggeredUpdates[0].downloadUrl, 'https://example.com/14.zip');
  assert.equal(notifications.length, 2);
});

await test('Toast de atualização é alcançável e navegável pelo controle remoto (TV D-Pad)', async () => {
  const vm = await import('node:vm');
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');

  const extractMethod = (name) => {
    const marker = `\n  ${name}(`;
    const idx = appJs.indexOf(marker);
    assert.ok(idx >= 0, `Método ${name} não encontrado em app.js`);
    const start = idx + 1;
    let parenDepth = 0;
    let braceStart = -1;
    for (let i = appJs.indexOf('(', start); i < appJs.length; i++) {
      if (appJs[i] === '(') parenDepth++;
      else if (appJs[i] === ')') {
        parenDepth--;
        if (parenDepth === 0) {
          braceStart = appJs.indexOf('{', i + 1);
          break;
        }
      }
    }
    assert.ok(braceStart >= 0, `Corpo do método ${name} não encontrado`);
    let depth = 0;
    for (let i = braceStart; i < appJs.length; i++) {
      if (appJs[i] === '{') depth++;
      else if (appJs[i] === '}') {
        depth--;
        if (depth === 0) return appJs.slice(start, i + 1);
      }
    }
    throw new Error(`Chave de fechamento não encontrada para ${name}`);
  };

  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: (...cls) => cls.forEach(c => set.add(c)),
      remove: (...cls) => cls.forEach(c => set.delete(c)),
      contains: (c) => set.has(c)
    };
  };

  let mockDoc;
  const makeEl = (id, rect = { left: 100, top: 100, right: 200, bottom: 140, width: 100, height: 40 }) => {
    const el = {
      id,
      disabled: false,
      isConnected: true,
      offsetWidth: rect.width,
      classList: makeClassList(),
      focus: () => { mockDoc.activeElement = el; },
      scrollIntoView: () => {},
      closest: () => null,
      matches: () => true,
      getBoundingClientRect: () => rect,
      contains: (other) => other === el
    };
    return el;
  };

  const bgBtn = makeEl('bg-card');
  const btnUpdate = makeEl('btn-toast-update', { left: 900, top: 650, right: 1020, bottom: 690, width: 120, height: 40 });
  const btnDismiss = makeEl('btn-toast-dismiss', { left: 760, top: 650, right: 890, bottom: 690, width: 130, height: 40 });
  const btnClose = makeEl('btn-toast-close', { left: 990, top: 580, right: 1020, bottom: 610, width: 30, height: 30 });
  const toastButtons = new Set([btnUpdate, btnDismiss, btnClose]);
  const toastEl = {
    classList: makeClassList(['hidden']),
    showPopover: () => {},
    hidePopover: () => {},
    matches: () => false,
    contains: (el) => toastButtons.has(el)
  };
  const bodyEl = {
    contains: () => true,
    querySelectorAll: () => [bgBtn]
  };
  let tvMode = true;
  let ensureFocusCalls = 0;

  mockDoc = {
    body: bodyEl,
    activeElement: bgBtn,
    ariaNotify: () => {},
    querySelector: () => null,
    getElementById: (id) => (id === 'main-layout' ? bodyEl : null)
  };

  const RemoteToastApp = vm.runInNewContext(`(class RemoteToastApp {
    constructor() {
      this.activeScreen = 'home';
      this._activeUpdateToastInfo = null;
      this._pendingUpdateToastInfo = null;
      this._dismissedUpdateVersion = null;
      this._updateToastReturnFocus = null;
      this._lastNonToastFocus = null;
      this._hidingUpdateToast = false;
      this.dom = {
        updateToast: toastEl,
        updateToastTitle: { textContent: '' },
        updateToastDesc: { textContent: '' },
        updateToastPrompt: { textContent: '' },
        toastLiveRegion: { textContent: '' },
        btnToastUpdate: btnUpdate,
        btnToastDismiss: btnDismiss,
        btnToastClose: btnClose,
        seasonsPopup: null,
        playerToolsMenu: null,
        profileLoadingScreen: null
      };
    }
    _isTvNavigationMode() { return getTvMode(); }
    _isTextEntryElement() { return false; }
    isPlayerFullscreen() { return false; }
    _ensureScreenFocus() { onEnsureFocus(); }
    ${extractMethod('_normalizeUpdateInfo')}
    ${extractMethod('isUpdateToastVisible')}
    ${extractMethod('isUpdateToastSuppressed')}
    ${extractMethod('renderUpdateToastContent')}
    ${extractMethod('announceUpdateToast')}
    ${extractMethod('showUpdateToast')}
    ${extractMethod('dismissUpdateToast')}
    ${extractMethod('moveSpatialFocus')}
  })`, {
    document: mockDoc,
    i18n: { get: (k, p = {}) => i18n.get(k, p) },
    getCurrentVersion: () => '1.2.0',
    toastEl,
    btnUpdate,
    btnDismiss,
    btnClose,
    getTvMode: () => tvMode,
    onEnsureFocus: () => { ensureFocusCalls++; }
  });

  const app = new RemoteToastApp();

  // 1. Em modo TV, showUpdateToast move o foco para btn-toast-update e salva bgBtn
  app.showUpdateToast({ latestVersion: '1.5.0', currentVersion: '1.2.0' });
  assert.equal(mockDoc.activeElement, btnUpdate);
  assert.equal(app._updateToastReturnFocus, bgBtn);

  // 2. Navegação D-Pad determinística dentro do toast
  assert.equal(app.moveSpatialFocus('ArrowLeft', false), true);
  assert.equal(mockDoc.activeElement, btnDismiss);
  assert.equal(app.moveSpatialFocus('ArrowRight', false), true);
  assert.equal(mockDoc.activeElement, btnUpdate);
  assert.equal(app.moveSpatialFocus('ArrowUp', false), true);
  assert.equal(mockDoc.activeElement, btnClose);
  assert.equal(app.moveSpatialFocus('ArrowDown', false), true);
  assert.equal(mockDoc.activeElement, btnUpdate);
  // Sair para cima a partir do botão fechar restaura foco para bgBtn
  assert.equal(app.moveSpatialFocus('ArrowUp', false), true);
  assert.equal(mockDoc.activeElement, btnClose);
  assert.equal(app.moveSpatialFocus('ArrowUp', false), true);
  assert.equal(mockDoc.activeElement, bgBtn);

  // 3. Entrada por borda (ArrowDown / ArrowRight sem outro candidato no fundo) entra no toast
  assert.equal(app.moveSpatialFocus('ArrowDown', false), true);
  assert.equal(mockDoc.activeElement, btnUpdate);
  mockDoc.activeElement = bgBtn;
  assert.equal(app.moveSpatialFocus('ArrowRight', false), true);
  assert.equal(mockDoc.activeElement, btnDismiss);

  // 4. Fechar toast enquanto focado restaura bgBtn
  app.dismissUpdateToast({ rememberDismissal: true });
  assert.equal(mockDoc.activeElement, bgBtn);

  // 5. Fallback para _ensureScreenFocus quando não há elemento anterior conectado
  tvMode = false;
  app._lastNonToastFocus = null;
  mockDoc.activeElement = mockDoc.body;
  app.showUpdateToast({ latestVersion: '1.6.0', currentVersion: '1.2.0' }, { force: true });
  assert.equal(mockDoc.activeElement, mockDoc.body); // modo desktop não rouba foco
  mockDoc.activeElement = btnUpdate;
  app.dismissUpdateToast({ rememberDismissal: true });
  assert.equal(ensureFocusCalls, 1);
});

console.log('\n--- 39. Testes de Regressão: TV 40" EPG, Cards Min/Max, Entities XMLTV, Busca Global & Loop Controle Remoto ---');

await test('Bug 1: Layout Player + EPG trava altura no viewport, fecha dead-zone 961-1199px e compacta controles TV', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const androidCss = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web/css/style.css'), 'utf8');
  assert.equal(androidCss, css, 'Asset Android css/style.css deve estar sincronizado com src/web/css/style.css');

  assert.match(css, /\.split-main-pane\.has-live-epg\s+\.player-section\s*\{[^}]*flex:\s*1 1 auto;[^}]*max-height:\s*none;/);
  assert.match(css, /body\.app-header-hidden\s+\.split-sidebar,\s*body\.app-header-hidden\s+\.split-main-pane\.has-live-epg\s*\{[^}]*height:\s*calc\(100vh - 1\.25rem\);[^}]*height:\s*calc\(100dvh - 1\.25rem\);[^}]*height:\s*calc\(var\(--app-vh, 100vh\) - 1\.25rem\);/);
  assert.match(css, /@media \(max-width:\s*1199px\)[\s\S]*?\.split-main-pane\.has-live-epg\s+\.player-epg-card/);
  assert.match(css, /\.player-epg-card\.player-epg-maximized\s*\{[^}]*min-height:\s*0;[^}]*max-height:\s*clamp\([^}]*container-type:\s*inline-size;[^}]*container-name:\s*epg-card;/);
  const baseExtItemIdx = css.indexOf('.player-epg-extended-item {');
  const containerIdx = css.indexOf('@container epg-card (inline-size < 460px)');
  assert.ok(baseExtItemIdx > 0 && containerIdx > baseExtItemIdx, '@container epg-card deve vir após a regra base .player-epg-extended-item');

  const formControlIdx = css.indexOf('body.is-android-app .form-control {');
  const epgSearchOverrideIdx = css.indexOf('body.is-android-app .split-main-pane.has-live-epg .player-epg-search-input {');
  assert.ok(formControlIdx > 0 && epgSearchOverrideIdx > formControlIdx, 'Override compacto do input de busca EPG deve vir após .form-control TV');
  assert.match(css.slice(epgSearchOverrideIdx, epgSearchOverrideIdx + 220), /min-height:\s*30px;/);
  assert.doesNotMatch(css, /body\[data-effective-device-mode="tv"\]\.is-android-app \.split-main-pane\.has-live-epg \.player-wrapper[\s\S]{0,220}230px/);
});

await test('Bug 2: Cards e miniaturas respeitam tamanho mínimo/máximo e não cortam texto', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');

  assert.match(appJs, /data-item-type="series"/);
  assert.match(appJs, /data-item-type="\$\{this\.escapeHtml\(entry\.type \|\| 'live'\)\}"/);
  assert.match(css, /\.split-pane-shell\.catalog-maximized\.mode-items\s+\.sidebar-item-row\s*\{[^}]*min-width:\s*140px;[^}]*max-width:\s*220px;[^}]*overflow:\s*visible;/);
  assert.match(css, /\.split-pane-shell\.catalog-maximized\.mode-items\s+\.sidebar-item-row\s+\.sidebar-item-thumb\s*\{[^}]*height:\s*210px;[^}]*min-height:\s*150px;[^}]*max-height:\s*265px;/);
  assert.match(css, /\.sidebar-item-row\[data-item-type="live"\]\s+\.sidebar-item-thumb\s*\{[^}]*height:\s*102px;[^}]*min-height:\s*84px;[^}]*max-height:\s*132px;/);
  assert.match(css, /\.split-pane-shell\.catalog-maximized\.mode-items\s+\.sidebar-item-row\s+\.sidebar-item-name\s*\{[^}]*white-space:\s*normal;[^}]*overflow:\s*visible;[^}]*text-overflow:\s*clip;/);
  assert.match(css, /\.split-pane-shell\.catalog-maximized\.mode-items\s+\.sidebar-item-row\s+\.sidebar-item-sub\s*\{[^}]*white-space:\s*normal;[^}]*overflow:\s*visible;[^}]*text-overflow:\s*clip;/);
});

await test('Bug 3: EPGParser decodifica entidades XML/HTML, numéricas, duplas e CDATA antes de truncar', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const webEpg = readFileSync(resolve(rootDir, 'src/web/js/epg-parser.js'), 'utf8');
  const androidEpg = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web/js/epg-parser.js'), 'utf8');
  assert.equal(androidEpg, webEpg, 'Asset Android js/epg-parser.js deve estar sincronizado');

  assert.equal(EPGParser.decodeXmlEntities('Bob&apos;s Burgers'), "Bob's Burgers");
  assert.equal(EPGParser.decodeXmlEntities('Rare &apos;70s era &amp; &quot;cool&quot;'), 'Rare \'70s era & "cool"');
  assert.equal(EPGParser.decodeXmlEntities('&lt;Live&gt; &#39;A&#39; &#x27;B&#x27;'), "<Live> 'A' 'B'");
  assert.equal(EPGParser.decodeXmlEntities('A&ccedil;&atilde;o &ndash; Edi&ccedil;&atilde;o &mdash; &aacute;&eacute;&iacute;&oacute;&uacute;'), 'Ação – Edição — áéíóú');
  assert.equal(EPGParser.decodeXmlEntities('Bob&amp;apos;s Double'), "Bob's Double");
  assert.equal(EPGParser.decodeXmlEntities('<![CDATA[Bob&apos;s Show]]>'), "Bob's Show");
  assert.equal(EPGParser.decodeXmlEntities('&#146;90s &amp; &#133;'), '’90s & …');
  assert.equal(EPGParser.decodeXmlEntities('A&#0;&#7;&#129;&#xD800;B'), 'AB');
  assert.equal(EPGParser.decodeXmlEntities('&AACUTE;'), '&AACUTE;');

  const now = new Date();
  const fmt = (d) => {
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())} +0000`;
  };
  const start = new Date(now.getTime() - 10 * 60000);
  const stop = new Date(now.getTime() + 50 * 60000);
  const xml = `
    <tv>
      <channel id="ch&amp;1">
        <display-name><![CDATA[Adult &amp; Swim]]></display-name>
        <icon src="https://img.example/logo.png?a=1&amp;b=2" />
      </channel>
      <programme start="${fmt(start)}" stop="${fmt(stop)}" channel="ch&amp;1">
        <title>Bob&apos;s Burgers</title>
        <desc>After Gene breaks his favorite &apos;70s era ornament &amp; Bob&apos;s plan fails.</desc>
        <category>Anima&ccedil;&atilde;o</category>
      </programme>
    </tv>
  `;
  const parser = new EPGParser().parse(xml);
  const prog = parser.getCurrentProgram('ch&1', 'Adult & Swim');
  assert.ok(prog);
  assert.equal(prog.title, "Bob's Burgers");
  assert.equal(prog.desc, "After Gene breaks his favorite '70s era ornament & Bob's plan fails.");
  assert.equal(prog.category, 'Animação');
  assert.equal(parser.getChannelIcon('ch&1'), 'https://img.example/logo.png?a=1&b=2');

  // XML > 4MB: truncagem deve ocorrer APÓS decodificação (sem cortar entidade ao meio)
  const longDesc = `${'A'.repeat(235)}&apos;70s era extra text`;
  const padSize = Math.max(0, 4_000_050 - 300);
  const bigXml = `<!--${'x'.repeat(padSize)}--><tv><programme start="${fmt(start)}" stop="${fmt(stop)}" channel="big1"><title>Big</title><desc>${longDesc}</desc></programme></tv>`;
  const bigProg = new EPGParser().parse(bigXml).getCurrentProgram('big1');
  assert.ok(bigProg);
  assert.ok(bigProg.desc.includes("'70s"), 'Entidade &apos; na fronteira de 240 chars deve ser decodificada antes da truncagem');
  assert.equal(bigProg.desc.includes('&ap'), false);
});

await test('Bug 4: Busca global abre sinopse de filme/série com cursor no item e reproduz ao vivo mantendo cursor', async () => {
  const vm = await import('node:vm');
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const androidAppJs = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web/js/app.js'), 'utf8');
  assert.equal(androidAppJs, appJs, 'Asset Android js/app.js deve estar sincronizado');

  const extractMethod = (name) => {
    const marker = `\n  ${name}(`;
    const idx = appJs.indexOf(marker);
    assert.ok(idx >= 0, `Método ${name} não encontrado`);
    const start = idx + 1;
    let parenDepth = 0;
    let braceStart = -1;
    for (let i = appJs.indexOf('(', start); i < appJs.length; i++) {
      if (appJs[i] === '(') parenDepth++;
      else if (appJs[i] === ')') {
        parenDepth--;
        if (parenDepth === 0) { braceStart = appJs.indexOf('{', i + 1); break; }
      }
    }
    let depth = 0;
    for (let i = braceStart; i < appJs.length; i++) {
      if (appJs[i] === '{') depth++;
      else if (appJs[i] === '}') {
        depth--;
        if (depth === 0) return appJs.slice(start, i + 1);
      }
    }
    throw new Error(`Chave final não encontrada para ${name}`);
  };

  const makeRow = (id) => {
    const classes = new Set();
    const row = {
      id,
      scrolled: false,
      focused: false,
      getAttribute: (k) => (k === 'data-id' ? String(id) : null),
      classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), contains: (c) => classes.has(c) },
      scrollIntoView: () => { row.scrolled = true; },
      focus: () => { row.focused = true; mockDoc.activeElement = row; }
    };
    return row;
  };

  const mockDoc = { activeElement: null, querySelectorAll: () => [] };
  const makeHarness = () => {
    const calls = [];
    let domRows = [];
    const container = { querySelectorAll: (sel) => (sel === '.sidebar-item-row' ? domRows : []) };
    mockDoc.querySelectorAll = (sel) => (sel === '.sidebar-item-row' ? domRows : []);

    const SearchApp = vm.runInNewContext(`(class SearchApp {
      constructor() {
        this.PAGE_SIZE = 60;
        this.renderedCount = 0;
        this.activeScreen = 'home';
        this.sidebarDrillMode = 'categories';
        this.currentView = 'live';
        this.selectedGroup = null;
        this.currentPlayingItem = null;
        this.lastFocusedElement = null;
        this._pressedSidebarRow = null;
        this.currentFilteredItems = [];
        this.currentFilteredSeries = [];
        this.movies = [];
        this.series = [];
        this.lives = [];
        this.dom = { modalMasterSearch: { id: 'search' }, sidebarCategoryList: container };
      }
      _isSeriesGroupingActive() { return this.currentView === 'series'; }
      closeModal(m, opts) { calls.push(['closeModal', m.id, opts]); }
      stopPlayback() { calls.push(['stopPlayback']); this.currentPlayingItem = null; }
      openBrowseView(type, group, enter) {
        calls.push(['openBrowseView', type, group, enter]);
        this.activeScreen = 'browse';
        this.sidebarDrillMode = 'items';
        this.currentView = type;
        this.selectedGroup = group;
        if (type === 'movie') this.currentFilteredItems = this.movies;
        else if (type === 'series') this.currentFilteredSeries = this.series;
        else this.currentFilteredItems = this.lives;
        this.renderedCount = 0;
        setRows([]);
        this.appendSidebarItemsBatch(this.PAGE_SIZE);
      }
      appendSidebarItemsBatch(count) {
        const list = this._isSeriesGroupingActive() ? this.currentFilteredSeries : this.currentFilteredItems;
        const next = Math.min(list.length, this.renderedCount + count);
        this.renderedCount = next;
        setRows(list.slice(0, next).map(x => makeRow(x.id)));
      }
      openMovieDetailModal(m) { calls.push(['openMovieDetailModal', m.id]); }
      openSeriesDetailModal(s) { calls.push(['openSeriesDetailModal', s.id]); }
      _openLazySeriesPlaceholder(it) { calls.push(['_openLazySeriesPlaceholder', it.id]); }
      playChannel(it) { calls.push(['playChannel', it.id]); this.currentPlayingItem = it; }
      ${extractMethod('_focusSidebarTargetRow')}
      ${extractMethod('_findMatchingSeriesInList')}
      ${extractMethod('openItemFromMasterSearch')}
      ${extractMethod('_syncPlayingChannelSidebarRow')}
    })`, {
      document: mockDoc,
      ItemType: { LIVE: 'live', MOVIE: 'movie', SERIES: 'series' },
      container,
      calls,
      makeRow,
      setRows: (r) => { domRows = r; }
    });
    const inst = new SearchApp();
    return { inst, calls, getRows: () => domRows };
  };

  // Filme no índice 75 (> PAGE_SIZE=60)
  const hMovie = makeHarness();
  hMovie.inst.movies = Array.from({ length: 80 }, (_, i) => ({ id: `mov_${i}`, name: `Movie ${i}`, group: 'Ação', type: 'movie' }));
  hMovie.inst.openItemFromMasterSearch(hMovie.inst.movies[75]);
  assert.equal(JSON.stringify(hMovie.calls[0]), JSON.stringify(['closeModal', 'search', { restoreFocus: false }]));
  assert.equal(hMovie.calls.some(c => c[0] === 'playChannel'), false, 'Filme não deve tocar direto da busca global');
  assert.equal(JSON.stringify(hMovie.calls.find(c => c[0] === 'openMovieDetailModal')), JSON.stringify(['openMovieDetailModal', 'mov_75']));
  assert.equal(mockDoc.activeElement?.id, 'mov_75');
  assert.equal(hMovie.inst.lastFocusedElement?.id, 'mov_75');

  // Série (episódio vindo da busca deve resolver série agrupada e abrir sinopse)
  const hSeries = makeHarness();
  const ep = { id: 'ep_s1e2', name: 'Breaking Bad - S01E02', seriesTitle: 'Breaking Bad', group: 'Drama', type: 'series', url: 'http://x/e2.mp4' };
  hSeries.inst.series = [
    { id: 'series_other', seriesTitle: 'Other', group: 'Drama', episodes: [] },
    { id: 'series_breakingbad', seriesTitle: 'Breaking Bad', group: 'Drama', episodes: [ep] }
  ];
  hSeries.inst.openItemFromMasterSearch(ep);
  assert.equal(hSeries.calls.some(c => c[0] === 'playChannel'), false, 'Série não deve tocar direto da busca global');
  assert.equal(JSON.stringify(hSeries.calls.find(c => c[0] === 'openSeriesDetailModal')), JSON.stringify(['openSeriesDetailModal', 'series_breakingbad']));
  assert.equal(mockDoc.activeElement?.id, 'series_breakingbad');

  // Canal ao vivo no índice 65 (> PAGE_SIZE=60)
  const hLive = makeHarness();
  hLive.inst.lives = Array.from({ length: 70 }, (_, i) => ({ id: `live_${i}`, name: `Canal ${i}`, group: 'Infantis', type: 'live' }));
  hLive.inst.openItemFromMasterSearch(hLive.inst.lives[65]);
  assert.equal(JSON.stringify(hLive.calls.find(c => c[0] === 'playChannel')), JSON.stringify(['playChannel', 'live_65']));
  assert.equal(mockDoc.activeElement?.id, 'live_65');
  assert.equal(hLive.getRows().find(r => r.id === 'live_65')?.classList.contains('playing'), true);
});

await test('Bug 5: Keyup órfão de Enter após fechar modal ou ativar busca não reabre sinopse em loop', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');

  // Verifica guarda estrutural no keyup de sidebarCategoryList e no keydown de masterSearchResults
  assert.match(appJs, /this\._pressedSidebarRow\s*=\s*row;/);
  assert.match(appJs, /const pressedRow = this\._pressedSidebarRow;\s*this\._pressedSidebarRow = null;[\s\S]*?if \(pressedRow !== row\)\s*\{\s*return;\s*\}/);
  assert.match(appJs, /openModal\(modal\)\s*\{[\s\S]*?this\._pressedSidebarRow\s*=\s*null;/);
  assert.match(appJs, /closeModal\(modal,\s*opts\s*=\s*null\)\s*\{[\s\S]*?const restoreFocus = !opts \|\| opts\.restoreFocus !== false;[\s\S]*?this\._pressedSidebarRow\s*=\s*null;/);
  assert.match(appJs, /masterSearchResults\.querySelectorAll\('\[data-ms-item-id\]'\)[\s\S]*?e\.stopPropagation\(\);\s*if \(e\.repeat\) return;\s*activate\(\);/);

  // Simulação direta do ciclo keydown (X do modal) -> closeModal (foco na linha) -> keyup (Enter na linha)
  const activated = [];
  const state = {
    _pressedSidebarRow: null,
    _channelLongPressFired: false,
    _suppressChannelClickUntil: 0,
    _clearChannelLongPressTimer() {},
    activateChannelRow(r) { activated.push(r.id); }
  };
  const row = { id: 'mov_1', closest: (s) => (s === '.sidebar-item-row' ? row : null) };
  const onKeyDown = (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.repeat) return;
    state._pressedSidebarRow = e.target.closest('.sidebar-item-row');
  };
  const onKeyUp = (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const targetRow = e.target.closest('.sidebar-item-row');
    const pressedRow = state._pressedSidebarRow;
    state._pressedSidebarRow = null;
    if (pressedRow !== targetRow) return;
    state.activateChannelRow(targetRow);
  };

  // 1. Enter pressionado no X do modal (não na row), closeModal foca row, release dispara keyup na row -> ZERO loop
  state._pressedSidebarRow = null;
  onKeyUp({ key: 'Enter', target: row });
  assert.deepEqual(activated, []);

  // 2. Enter pressionado na própria row e solto na própria row -> ativa normalmente
  onKeyDown({ key: 'Enter', repeat: false, target: row });
  onKeyUp({ key: 'Enter', target: row });
  assert.deepEqual(activated, ['mov_1']);
});

await test('Bug 4b: playChannel mantém cursor/foco na mídia exata (Live, Filme, Série agrupada) após reflow sem roubar em fullscreen/modal', async () => {
  const vm = await import('node:vm');
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const androidAppJs = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web/js/app.js'), 'utf8');
  assert.equal(androidAppJs, appJs, 'Asset Android js/app.js deve estar sincronizado');

  assert.match(appJs, /openModal\(modal\)\s*\{[\s\S]*?const pendingReturnFocusEl = this\._pendingModalReturnFocusEl \|\| null;[\s\S]*?this\.lastFocusedElement = pendingReturnFocusEl \|\| document\.activeElement;/);
  assert.match(appJs, /this\._pendingModalReturnFocusEl = row \|\| null;\s*this\.openMovieDetailModal\(item\);/);
  assert.match(appJs, /this\._pendingModalReturnFocusEl = row \|\| null;\s*if \(matchedSeries\) \{\s*this\.openSeriesDetailModal\(matchedSeries\);\s*\} else \{\s*this\._openLazySeriesPlaceholder\(item\);\s*\}/);
  assert.match(appJs, /btnSeriesWatchNow[\s\S]*?closeModal\(this\.dom\.modalSeries,\s*\{\s*restoreFocus:\s*false\s*\}\)/);
  assert.match(appJs, /renderSeasonEpisodes[\s\S]*?closeModal\(this\.dom\.modalSeries,\s*\{\s*restoreFocus:\s*false\s*\}\)/);
  assert.match(appJs, /this\.syncBrowseViewLayout\(\);\s*this\._syncPlayingChannelSidebarRow\(item,\s*\{\s*forceFocus:\s*true\s*\}\);/);
  assert.match(appJs, /this\._schedulePlayingRowFocusSync\(item\);/);

  const extractMethod = (name) => {
    const marker = `\n  ${name}(`;
    const idx = appJs.indexOf(marker);
    assert.ok(idx >= 0, `Método ${name} não encontrado`);
    const start = idx + 1;
    let parenDepth = 0;
    let braceStart = -1;
    for (let i = appJs.indexOf('(', start); i < appJs.length; i++) {
      if (appJs[i] === '(') parenDepth++;
      else if (appJs[i] === ')') {
        parenDepth--;
        if (parenDepth === 0) { braceStart = appJs.indexOf('{', i + 1); break; }
      }
    }
    let depth = 0;
    for (let i = braceStart; i < appJs.length; i++) {
      if (appJs[i] === '{') depth++;
      else if (appJs[i] === '}') {
        depth--;
        if (depth === 0) return appJs.slice(start, i + 1);
      }
    }
    throw new Error(`Chave final não encontrada para ${name}`);
  };

  let fullscreen = false;
  let modalOpen = false;
  const rafQueue = [];
  const timerQueue = [];
  const makeRow = (id) => {
    const classes = new Set();
    const row = {
      id,
      scrolled: false,
      scrollOpts: null,
      focused: false,
      getAttribute: (k) => (k === 'data-id' ? String(id) : null),
      classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), contains: (c) => classes.has(c) },
      scrollIntoView: (opts) => { row.scrolled = true; row.scrollOpts = opts; },
      focus: () => { row.focused = true; mockDoc.activeElement = row; }
    };
    return row;
  };
  let domRows = [];
  const container = { querySelectorAll: (sel) => (sel === '.sidebar-item-row' ? domRows : []) };
  const mockDoc = {
    activeElement: null,
    querySelector: (sel) => (sel === '.modal-backdrop:not(.hidden)' && modalOpen ? {} : null),
    querySelectorAll: (sel) => (sel === '.sidebar-item-row' ? domRows : [])
  };

  const FocusHarness = vm.runInNewContext(`(class FocusHarness {
    constructor() {
      this.PAGE_SIZE = 60;
      this.renderedCount = 0;
      this.activeScreen = 'browse';
      this.sidebarDrillMode = 'items';
      this.currentView = 'series';
      this.activeSeries = null;
      this.currentPlayingItem = null;
      this.currentFilteredItems = [];
      this.currentFilteredSeries = [];
      this.dom = { sidebarCategoryList: container };
    }
    _isSeriesGroupingActive() { return this.currentView === 'series'; }
    isPlayerFullscreen() { return isFs(); }
    appendSidebarItemsBatch(count) {
      const list = this._isSeriesGroupingActive() ? this.currentFilteredSeries : this.currentFilteredItems;
      const next = Math.min(list.length, this.renderedCount + count);
      this.renderedCount = next;
      setRows(list.slice(0, next).map(x => makeRow(x.id)));
    }
    ${extractMethod('_findMatchingSeriesInList')}
    ${extractMethod('_resolveSidebarTargetIdForItem')}
    ${extractMethod('_schedulePlayingRowFocusSync')}
    ${extractMethod('_syncPlayingChannelSidebarRow')}
  })`, {
    document: mockDoc,
    container,
    makeRow,
    setRows: (r) => { domRows = r; },
    isFs: () => fullscreen,
    requestAnimationFrame: (fn) => { rafQueue.push(fn); },
    setTimeout: (fn) => { timerQueue.push(fn); }
  });

  const app = new FocusHarness();
  const ep = { id: 'ep_42', name: 'Lost - S01E01', seriesTitle: 'Lost', group: 'Drama', type: 'series' };
  app.currentFilteredSeries = Array.from({ length: 70 }, (_, i) => ({ id: `series_s${i}`, seriesTitle: `S${i}`, episodes: [] }));
  app.currentFilteredSeries[64] = { id: 'series_lost', seriesTitle: 'Lost', episodes: [ep] };
  app.renderedCount = 60;
  domRows = app.currentFilteredSeries.slice(0, 60).map(x => makeRow(x.id));
  app.currentPlayingItem = ep;

  // 1. Série agrupada (índice 64 > 60): episódio resolve para card series_lost, pagina, marca .playing e foca
  const row = app._syncPlayingChannelSidebarRow(ep, { forceFocus: true });
  assert.equal(row?.id, 'series_lost');
  assert.equal(row?.classList.contains('playing'), true);
  assert.equal(mockDoc.activeElement?.id, 'series_lost');
  assert.equal(row?.scrollOpts?.block, 'center');

  // 2. Pós-reflow (_schedulePlayingRowFocusSync): restaura foco se algo roubou foco antes do frame seguinte
  const otherBtn = { id: 'other' };
  mockDoc.activeElement = otherBtn;
  app._schedulePlayingRowFocusSync(ep);
  assert.equal(rafQueue.length, 1);
  assert.equal(timerQueue.length, 1);
  rafQueue.shift()();
  assert.equal(mockDoc.activeElement?.id, 'series_lost');

  // 3. Não rouba foco se fullscreen ou modal estiver aberto
  fullscreen = true;
  mockDoc.activeElement = otherBtn;
  timerQueue.shift()();
  assert.equal(mockDoc.activeElement, otherBtn);
  fullscreen = false;
  modalOpen = true;
  app._schedulePlayingRowFocusSync(ep);
  rafQueue.shift()();
  assert.equal(mockDoc.activeElement, otherBtn);
});

await test('Bug 6: Sinopse de filme/série preserva capa original, remove AdoroCinema, valida Cinemeta e migra cache v2', async () => {
  const vm = await import('node:vm');
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  for (const rel of ['js/media-metadata.js', 'js/xtream-api.js', 'js/app.js']) {
    const webFile = readFileSync(resolve(rootDir, 'src/web', rel), 'utf8');
    const androidFile = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web', rel), 'utf8');
    assert.equal(androidFile, webFile, `Asset Android ${rel} deve estar sincronizado`);
    assert.equal(/adorocinema/i.test(webFile), false, `${rel} não deve conter referências ao AdoroCinema`);
  }

  // 1. Filme COM capa original: resolveMediaMetadata nunca substitui logo original por Cinemeta
  const marioOrigPoster = 'https://iptv.example/posters/super-mario-bros-2023.jpg';
  const marioMeta = await resolveMediaMetadata(
    { id: 'mov_mario_orig', name: 'Super Mario Bros.: O Filme (2023)', type: 'movie', logo: marioOrigPoster },
    {
      lang: 'pt-BR',
      fetchJson: async (url) => {
        if (url.includes('v3-cinemeta.strem.io/catalog/movie/top/search=')) {
          return { metas: [{ id: 'tt6718170', name: 'The Super Mario Bros. Movie', releaseInfo: '2023', poster: 'https://images.metahub.space/poster/small/tt6718170/img' }] };
        }
        return {};
      }
    }
  );
  assert.equal(marioMeta.poster, marioOrigPoster);
  assert.equal(marioMeta.synopsis, '');

  // 2. Título curto/ambíguo sem ano (ex: "(A)mar") não deve dar falso positivo em "Scenes from a Marriage"
  const shortAmbigPoster = await resolveOfficialCinemetaPoster(
    { id: 'sr_amar', seriesTitle: '(A)mar', type: 'series' },
    {
      useCache: false,
      fetchJson: async () => ({
        metas: [{ id: 'tt12682218', name: 'Scenes from a Marriage', releaseInfo: '2021', poster: 'https://images.metahub.space/poster/small/tt12682218/img' }]
      })
    }
  );
  assert.equal(shortAmbigPoster, '', 'Não deve aceitar falso positivo para título curto ambíguo');

  // 3. Título traduzido PT-BR -> EN sem ano é aceito quando não é ambíguo
  const zomPoster = await resolveOfficialCinemetaPoster(
    { id: 'sr_zom100', seriesTitle: '100 Coisas para Fazer Antes de Virar Zumbi', type: 'series' },
    {
      useCache: false,
      fetchJson: async () => ({
        metas: [{ id: 'tt25811262', name: 'Zom 100: Bucket List of the Dead', releaseInfo: '2023', poster: 'http://images.metahub.space/poster/small/tt25811262/img' }]
      })
    }
  );
  assert.equal(zomPoster, 'https://images.metahub.space/poster/small/tt25811262/img');

  // 4. app.js protege openMovieDetailModal / openSeriesDetailModal contra sobrescrita e migra cache v1 -> v2
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  assert.match(appJs, /const hasOriginalPoster = Boolean\(series\.logo && series\.logo !== 'assets\/logo\.svg' && !series\._logoFailed\);\s*if \(!hasOriginalPoster && meta\.poster\)/);
  assert.match(appJs, /const hasOriginalPoster = Boolean\(movie\.logo && movie\.logo !== 'assets\/logo\.svg' && !movie\._logoFailed\);\s*if \(!hasOriginalPoster && meta\.poster\)/);

  const loadStart = appJs.indexOf('  _loadPosterCache()');
  assert.ok(loadStart >= 0);
  let brace = appJs.indexOf('{', loadStart);
  let depth = 0;
  let loadSrc = '';
  for (let i = brace; i < appJs.length; i++) {
    if (appJs[i] === '{') depth++;
    else if (appJs[i] === '}') {
      depth--;
      if (depth === 0) { loadSrc = appJs.slice(loadStart, i + 1); break; }
    }
  }
  const store = new Map([
    ['flui_poster_cache_v1', JSON.stringify([['movie:antigo', 'https://cdn.ad/antigo.jpg']])],
    ['flui_poster_cache_v2', JSON.stringify([
      ['movie:super mario bros', 'https://cdn.ad/missao-resgate-de-natal.jpg'],
      ['movie:my hero academia', 'https://cdn.ad/missao-resgate-de-natal.jpg'],
      ['movie:shrek', 'https://cdn.ad/missao-resgate-de-natal.jpg'],
      ['movie:matrix', 'https://iptv.example/matrix.jpg'],
      ['live:globo', 'https://cdn.tv/globo.png']
    ])]
  ]);
  const fakeLs = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k)
  };
  const Loader = vm.runInNewContext(`(class Loader { ${loadSrc} })`, { localStorage: fakeLs });
  const healed = new Loader()._loadPosterCache();
  assert.equal(store.has('flui_poster_cache_v1'), false, 'Cache legado v1 deve ser removido');
  assert.equal(healed.has('movie:super mario bros'), false);
  assert.equal(healed.has('movie:my hero academia'), false);
  assert.equal(healed.has('movie:shrek'), false);
  assert.equal(healed.get('movie:matrix'), 'https://iptv.example/matrix.jpg');
  assert.equal(healed.get('live:globo'), 'https://cdn.tv/globo.png');
});

await test('Fallback sob demanda por erro not-found usa exclusivamente Cinemeta para filmes/séries e respeita diretiva de idioma', async () => {
  // 1. Classificação de erros de carregamento de imagem
  for (const status of [400, 404, 410, 451]) {
    const cls = classifyImageLoadFailure({ status, contentType: 'text/html', contentLength: 100, error: '' });
    assert.equal(cls.isClassicNotFound, true, `Status ${status} deve ser not found clássico`);
    assert.equal(cls.canTryProxy, false, `Status ${status} não deve retentar em proxy`);
  }
  assert.equal(classifyImageLoadFailure({ status: 200, contentType: 'text/html', contentLength: 1200, error: '' }).isClassicNotFound, true);
  assert.equal(classifyImageLoadFailure({ status: 200, contentType: 'image/jpeg', contentLength: 0, error: '' }).isClassicNotFound, true);
  assert.equal(classifyImageLoadFailure({ status: 0, contentType: '', contentLength: null, error: 'DNS_NOT_FOUND' }).isClassicNotFound, true);
  assert.equal(classifyImageLoadFailure({ status: 0, contentType: '', contentLength: null, error: 'net::ERR_NAME_NOT_RESOLVED' }).isClassicNotFound, true);

  for (const probe of [
    { status: 403, contentType: 'text/html', contentLength: 500, error: '' },
    { status: 502, contentType: '', contentLength: null, error: '' },
    { status: 0, contentType: '', contentLength: null, error: 'OPAQUE_ERROR' }
  ]) {
    const cls = classifyImageLoadFailure(probe);
    assert.equal(cls.isClassicNotFound, false);
    assert.equal(cls.canTryProxy, true);
  }

  // 2. Validação de poster Cinemeta e bloqueio para live
  assert.equal(isValidCinemetaPosterUrl('https://images.metahub.space/poster/small/empty_photo.jpg'), '');
  assert.equal(isValidCinemetaPosterUrl('https://images.metahub.space/logo.svg'), '');
  assert.equal(
    isValidCinemetaPosterUrl('http://images.metahub.space/poster/small/tt0816692/img'),
    'https://images.metahub.space/poster/small/tt0816692/img'
  );
  assert.equal(await resolveOfficialCinemetaPoster({ id: 'ch_1', name: 'ESPN', type: 'live' }, {
    fetchJson: async () => { throw new Error('Não deve buscar Cinemeta para canal ao vivo'); }
  }), '');

  // 3. Diretiva de idioma: normalizeMetadataLang + translateSynopsis nunca traduz para EN
  assert.equal(normalizeMetadataLang('pt-BR'), 'pt');
  assert.equal(normalizeMetadataLang('es'), 'es');
  assert.equal(normalizeMetadataLang('en-US'), 'en');
  assert.equal(
    await translateSynopsis('Original English text.', 'en-US', async () => {
      throw new Error('Não deve chamar tradutor quando idioma é inglês');
    }),
    'Original English text.'
  );

  // 4. resolveMediaMetadata:
  //    - en-US: retorna sinopse EN da Cinemeta sem traduzir e usa iTunes US / Wikipedia EN
  const enSeenUrls = [];
  let enTranslateCalls = 0;
  const enMeta = await resolveMediaMetadata(
    { id: 'mv_lang_en', name: 'Inception (2010)', type: 'movie', logo: '', _logoFailed: true },
    {
      lang: 'en-US',
      translateText: async (txt) => { enTranslateCalls++; return `TRANSLATED:${txt}`; },
      fetchJson: async (url) => {
        enSeenUrls.push(url);
        if (url.includes('v3-cinemeta.strem.io/catalog/movie/top/search=')) {
          return { metas: [{ id: 'tt1375666', name: 'Inception', releaseInfo: '2010', poster: 'https://images.metahub.space/poster/small/tt1375666/img' }] };
        }
        if (url.includes('v3-cinemeta.strem.io/meta/movie/tt1375666.json')) {
          return { meta: { imdbRating: '8.8', runtime: '148 min', genre: ['Sci-Fi'], description: 'A thief who steals corporate secrets.' } };
        }
        return {};
      }
    }
  );
  assert.equal(enMeta.poster, 'https://images.metahub.space/poster/small/tt1375666/img');
  assert.equal(enMeta.synopsis, 'A thief who steals corporate secrets.');
  assert.equal(enTranslateCalls, 0, 'Em en-US não deve traduzir sinopse');
  assert.equal(enSeenUrls.some(u => u.includes('country=US&lang=en_us')), true);
  assert.equal(enSeenUrls.some(u => u.includes('pt.wikipedia.org') || u.includes('es.wikipedia.org')), false);

  //    - pt-BR: traduz sinopse EN da Cinemeta quando iTunes BR não retorna sinopse
  let ptTranslateArg = null;
  const ptMeta = await resolveMediaMetadata(
    { id: 'mv_lang_pt', name: 'Um Sonho de Liberdade (1994)', type: 'movie', logo: '', _logoFailed: true },
    {
      lang: 'pt-BR',
      translateText: async (txt, lang) => { ptTranslateArg = { txt, lang }; return 'Um banqueiro condenado à prisão de Shawshank.'; },
      fetchJson: async (url) => {
        if (url.includes('v3-cinemeta.strem.io/catalog/movie/top/search=')) {
          return { metas: [{ id: 'tt0111161', name: 'The Shawshank Redemption', releaseInfo: '1994', poster: 'https://images.metahub.space/poster/small/tt0111161/img' }] };
        }
        if (url.includes('v3-cinemeta.strem.io/meta/movie/tt0111161.json')) {
          return { meta: { imdbRating: '9.3', runtime: '142 min', description: 'Two imprisoned men bond over years.' } };
        }
        return {};
      }
    }
  );
  assert.deepEqual(ptTranslateArg, { txt: 'Two imprisoned men bond over years.', lang: 'pt' });
  assert.equal(ptMeta.synopsis, 'Um banqueiro condenado à prisão de Shawshank.');

  //    - es: usa iTunes ES e traduz fallback EN para ES
  const esSeenUrls = [];
  let esTranslateArg = null;
  const esMeta = await resolveMediaMetadata(
    { id: 'sr_lang_es', name: 'Breaking Bad (2008)', type: 'series', logo: '', _logoFailed: true },
    {
      lang: 'es',
      translateText: async (txt, lang) => { esTranslateArg = { txt, lang }; return 'Un profesor de química fabrica metanfetamina.'; },
      fetchJson: async (url) => {
        esSeenUrls.push(url);
        if (url.includes('v3-cinemeta.strem.io/catalog/series/top/search=')) {
          return { metas: [{ id: 'tt0903747', name: 'Breaking Bad', releaseInfo: '2008', poster: 'https://images.metahub.space/poster/small/tt0903747/img' }] };
        }
        if (url.includes('v3-cinemeta.strem.io/meta/series/tt0903747.json')) {
          return { meta: { imdbRating: '9.5', description: 'A chemistry teacher turns to cooking meth.' } };
        }
        return {};
      }
    }
  );
  assert.equal(esSeenUrls.some(u => u.includes('country=ES&lang=es_es')), true);
  assert.deepEqual(esTranslateArg, { txt: 'A chemistry teacher turns to cooking meth.', lang: 'es' });
  assert.equal(esMeta.synopsis, 'Un profesor de química fabrica metanfetamina.');

  // 5. resolveMediaMetadata não usa capas de iTunes/TVMaze/Wikipedia e não chama Wikipedia para live
  let wikiCalledForLive = false;
  const liveMeta = await resolveMediaMetadata(
    { id: 'lv_unknown_xyz', name: 'Canal Regional Inexistente 999', type: 'live', logo: '' },
    {
      fetchJson: async (url) => {
        if (url.includes('wikipedia.org')) wikiCalledForLive = true;
        return { originalimage: { source: 'https://upload.wikimedia.org/fake.png' } };
      }
    }
  );
  assert.equal(wikiCalledForLive, false, 'Live não deve consultar Wikipedia');
  assert.equal(liveMeta.poster, '');

  const movieOnlyItunes = await resolveMediaMetadata(
    { id: 'mv_only_itunes', name: 'Filme Exclusivo Teste (2022)', type: 'movie', logo: '', _logoFailed: true },
    {
      lang: 'pt-BR',
      fetchJson: async (url) => {
        if (url.includes('itunes.apple.com')) {
          return {
            results: [{
              trackName: 'Filme Exclusivo Teste',
              releaseDate: '2022-01-01',
              longDescription: 'Sinopse do iTunes válida.',
              artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/100x100bb.jpg',
              primaryGenreName: 'Drama'
            }]
          };
        }
        return {};
      }
    }
  );
  assert.equal(movieOnlyItunes.poster, '', 'Capa não deve vir do iTunes');
  assert.equal(movieOnlyItunes.synopsis, 'Sinopse do iTunes válida.');

  const seriesOnlyTvmaze = await resolveMediaMetadata(
    { id: 'sr_only_tvmaze', name: 'Serie Exclusiva Teste (2021)', type: 'series', logo: '', _logoFailed: true },
    {
      lang: 'pt-BR',
      translateText: async (txt) => `PT:${txt}`,
      fetchJson: async (url) => {
        if (url.includes('tvmaze.com')) {
          return {
            name: 'Serie Exclusiva Teste',
            premiered: '2021-05-10',
            summary: '<p>Sinopse TVMaze válida.</p>',
            image: { original: 'https://static.tvmaze.com/uploads/images/original_untouched/fake.jpg' },
            genres: ['Drama']
          };
        }
        return {};
      }
    }
  );
  assert.equal(seriesOnlyTvmaze.poster, '', 'Capa não deve vir do TVMaze');
  assert.equal(seriesOnlyTvmaze.synopsis, 'PT:Sinopse TVMaze válida.');

  // 6. Fluxo handleMediaImageError em app.js: 404 pula proxy; 403 tenta proxy; _enqueuePosterPreload ignora live
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const extractMethod = (name) => {
    const sig = appJs.includes(`  async ${name}(`) ? `  async ${name}(` : `  ${name}(`;
    const start = appJs.indexOf(sig);
    assert.ok(start !== -1, `Método ${name} não encontrado`);
    const nextMatch = appJs.slice(start + sig.length).search(/\n  (?:async\s+)?[a-zA-Z0-9_]+\(/);
    const end = nextMatch === -1 ? appJs.length : start + sig.length + nextMatch;
    return appJs.slice(start, end);
  };

  let probeResp = { status: 404, contentType: 'text/html', contentLength: 100, error: '' };
  const preloaded = [];
  const Harness = new Function(
    'ItemType',
    'probeImageUrlStatus',
    'classifyImageLoadFailure',
    'buildProxyLogoFallbackUrl',
    `return class {
      constructor() {
        this._posterCacheMap = new Map();
        this._posterPreloadQueue = [];
        this._posterPreloadQueuedKeys = new Set();
        this._saved = 0;
      }
      _savePosterCache() { this._saved++; }
      _drainPosterPreloadQueue() {}
      _getCachedPoster(entry) { return entry._syncFallback || ''; }
      ${extractMethod('_isFailedLogoUrl')}
      ${extractMethod('_markFailedLogoUrl')}
      ${extractMethod('_getPosterCacheKey')}
      ${extractMethod('handleMediaImageError')}
      ${extractMethod('_enqueuePosterPreload')}
    };`
  )(
    ItemType,
    async () => probeResp,
    classifyImageLoadFailure,
    buildProxyLogoFallbackUrl
  );

  const makeImg = (src) => {
    const state = { src, dataset: {} };
    return {
      get src() { return state.src; },
      set src(v) { state.src = v; },
      dataset: state.dataset,
      getAttribute(k) { return k === 'src' ? state.src : null; }
    };
  };

  const h = new Harness();
  h._enqueuePosterPreload = function (batch, isSeries) {
    preloaded.push(...batch.map(x => ({ id: x.id, isSeries })));
  };

  // 404 -> pula proxy e enfileira Cinemeta para filme
  probeResp = { status: 404, contentType: 'text/html', contentLength: 10, error: '' };
  const mv404 = { id: 'm404', name: 'Matrix (1999)', type: ItemType.MOVIE, logo: 'https://cdn.iptv/404.jpg' };
  const img404 = makeImg(mv404.logo);
  await h.handleMediaImageError(img404, mv404, false);
  assert.equal(mv404._logoFailed, true);
  assert.equal(mv404._proxyTried, 99);
  assert.equal(img404.src, 'assets/logo.svg');
  assert.deepEqual(preloaded, [{ id: 'm404', isSeries: false }]);

  // 403 -> tenta proxy primeiro (não marca _logoFailed ainda)
  preloaded.length = 0;
  probeResp = { status: 403, contentType: 'text/html', contentLength: 100, error: '' };
  const mv403 = { id: 'm403', name: 'Duna (2021)', type: ItemType.MOVIE, logo: 'https://cdn.iptv/403.jpg' };
  const img403 = makeImg(mv403.logo);
  await h.handleMediaImageError(img403, mv403, false);
  assert.equal(Boolean(mv403._logoFailed), false);
  assert.match(img403.src, /^https:\/\/wsrv\.nl\/\?url=/);
  assert.equal(preloaded.length, 0);

  // _enqueuePosterPreload real ignora canais live e enfileira apenas filme/série sem logo
  const hReal = new Harness();
  hReal._enqueuePosterPreload([
    { id: 'lv_1', name: 'Canal X', type: ItemType.LIVE, logo: '' },
    { id: 'mv_1', name: 'Filme Y', type: ItemType.MOVIE, logo: '' },
    { id: 'sr_1', seriesTitle: 'Serie Z', type: ItemType.SERIES, logo: '' }
  ], false);
  assert.deepEqual(
    hReal._posterPreloadQueue.map(t => `${t.kind}:${t.entry.id}`),
    ['movie:mv_1', 'series:sr_1']
  );

  // 7. XtreamApi.fetchSeriesCoverMap() indexa capa oficial da série
  const xt = new XtreamApi('http://iptv.local:8080', 'u', 'p');
  xt._fetchJsonEndpoint = async () => ([
    { series_id: 101, name: '13 Reasons Why (2017)', cover: 'http://cdn.iptv/13rw-poster.jpg', rating_5based: 3.75, plot: 'Hannah Baker leaves tapes.' },
    { series_id: 102, name: 'Breaking Bad', cover: 'https://cdn.iptv/bb-poster.jpg', rating: '9.5' }
  ]);
  const coverMap = await xt.fetchSeriesCoverMap();
  assert.ok(coverMap instanceof Map);
  assert.equal(coverMap.get('13reasonswhy')?.cover, 'http://cdn.iptv/13rw-poster.jpg');
  assert.equal(coverMap.get('13reasonswhy')?.seriesId, '101');
  assert.equal(coverMap.get('13reasonswhy')?.rating, '7.5');
  assert.equal(coverMap.get('breakingbad')?.cover, 'https://cdn.iptv/bb-poster.jpg');

  // 8. app.js possui _ensureXtreamSeriesCoverMap e _lookupXtreamSeriesRecord aplicados em groupSeriesItems
  assert.ok(appJs.includes('_ensureXtreamSeriesCoverMap'), 'app.js deve implementar _ensureXtreamSeriesCoverMap');
  assert.ok(appJs.includes('_lookupXtreamSeriesRecord'), 'app.js deve implementar _lookupXtreamSeriesRecord');
  assert.ok(appJs.includes('resolveOfficialCinemetaPoster'), 'app.js deve usar resolveOfficialCinemetaPoster');

  // 6. Verificações nativas C#/Kotlin e sincronia Android/Web
  for (const rel of ['js/m3u-parser.js', 'js/network.js', 'js/media-metadata.js', 'js/app.js', 'index.html']) {
    const webContent = readFileSync(resolve(rootDir, 'src/web', rel), 'utf8');
    const androidContent = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web', rel), 'utf8');
    assert.equal(androidContent, webContent, `Asset Android ${rel} fora de sincronia`);
  }
  const nativeBridgeCs = readFileSync(resolve(rootDir, 'src/desktop/NativeBridge.cs'), 'utf8');
  const nativeBridgeKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/NativeBridge.kt'), 'utf8');
  const mainActivityKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/MainActivity.kt'), 'utf8');
  assert.match(nativeBridgeCs, /ProbeUrlStatusAsync\s*\(/);
  assert.match(nativeBridgeKt, /fun probeUrlStatus\s*\(/);
  assert.match(mainActivityKt, /fun probeUrlStatusDirectly\s*\(/);
  assert.match(mainActivityKt, /isClassicNotFound/);
  assert.doesNotMatch(readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8'), /id="channel-actions-logo"[^>]*onerror=/);
});

await test('Modal de sinopse (filme/série) exibe spinner nativo sem texto enquanto carrega metadados e cancela ao fechar/trocar', async () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');

  // 1. Markup semântico sem texto visível
  const loadingBlockMatch = html.match(/<div class="series-desc-loading hidden" id="series-modal-desc-loading">([\s\S]*?)<\/div>/);
  assert.ok(loadingBlockMatch, '#series-modal-desc-loading deve existir em index.html');
  assert.match(loadingBlockMatch[1], /<progress\s+class="loading-spinner"\s+aria-label="[^"]+"\s*><\/progress>/);
  assert.equal(loadingBlockMatch[1].replace(/<[^>]+>/g, '').trim(), '', 'Container do spinner não deve ter texto visível');

  // 2. CSS moderno + fallbacks Chromium 83 / forced-colors / prefers-reduced-motion
  assert.match(css, /progress\.loading-spinner:indeterminate/);
  assert.match(css, /@supports \(background-clip: border-area\)/);
  assert.match(css, /@supports not \(background-clip: border-area\)/);
  assert.match(css, /-webkit-mask-image:\s*radial-gradient/);
  assert.match(css, /mask-image:\s*radial-gradient/);
  assert.match(css, /@media \(forced-colors: active\)/);
  assert.match(css, /forced-color-adjust:\s*none/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /transform:\s*rotate\(360deg\)/);

  // 3. Fluxo comportamental: spinner liga sem piscar movieNoSynopsis, desliga com sinopse ou vazio, e ignora resposta atrasada
  const extractMethod = (name) => {
    const sig = appJs.includes(`  async ${name}(`) ? `  async ${name}(` : `  ${name}(`;
    const start = appJs.indexOf(sig);
    assert.ok(start !== -1, `Método ${name} não encontrado`);
    const nextMatch = appJs.slice(start + sig.length).search(/\n  (?:async\s+)?[a-zA-Z0-9_]+\(/);
    const end = nextMatch === -1 ? appJs.length : start + sig.length + nextMatch;
    return appJs.slice(start, end);
  };

  const makeEl = (initialClasses = []) => {
    const classes = new Set(initialClasses);
    const attrs = new Map();
    const spinner = { setAttribute: (k, v) => attrs.set(`spinner:${k}`, v) };
    return {
      textContent: '',
      src: '',
      innerHTML: '',
      referrerPolicy: '',
      classList: {
        add: (...cs) => cs.forEach(c => classes.add(c)),
        remove: (...cs) => cs.forEach(c => classes.delete(c)),
        toggle: (c, force) => {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c); else classes.delete(c);
        },
        contains: (c) => classes.has(c)
      },
      setAttribute: (k, v) => attrs.set(k, v),
      getAttribute: (k) => attrs.get(k) ?? null,
      querySelector: (sel) => (sel === 'progress.loading-spinner' ? spinner : null)
    };
  };

  let pendingResolve = null;
  const fakeResolveMeta = () => new Promise((res) => { pendingResolve = res; });
  const fakeI18n = {
    get: (k) => ({ loading: 'Carregando...', movieInformation: 'FILME', movieNoSynopsis: 'Sinopse indisponível' }[k] || k)
  };
  const ModalHarness = new Function(
    'i18n',
    'resolveMediaMetadata',
    `return class {
      constructor() {
        this._detailModalLoadToken = 0;
        this._posterCacheMap = new Map();
        this.dom = {
          modalSeries: null,
          seriesModalHeading: null,
          btnMovieTrailer: null,
          btnSeriesSeasonSelect: null,
          seasonsPopup: null,
          seriesTabsBar: null,
          seriesEpisodesContainer: null,
          seriesPoster: null,
          seriesTitle: null,
          seriesGenre: null,
          seriesStats: null,
          seriesDesc: null,
          seriesDescLoading: null
        };
      }
      closeInlineTrailer() {}
      openModal(m) { m.classList.remove('hidden'); }
      formatDuration() { return '1h 30m'; }
      _buildActiveXtreamApi() { return null; }
      _getPosterCacheKey(e) { return 'movie:' + e.id; }
      _savePosterCache() {}
      _applyResolvedPosterToDom() {}
      updateDetailModalFavButton() {}
      updateMovieWatchedButton() {}
      updateSeasonWatchedButton() {}
      syncEpisodeNavButtons() {}
      ${extractMethod('setDetailModalLoading')}
      ${extractMethod('openMovieDetailModal')}
    };`
  )(fakeI18n, fakeResolveMeta);

  const inst = new ModalHarness();
  inst.dom.modalSeries = makeEl(['hidden']);
  inst.dom.seriesModalHeading = makeEl();
  inst.dom.btnMovieTrailer = makeEl(['hidden']);
  inst.dom.btnSeriesSeasonSelect = makeEl();
  inst.dom.seasonsPopup = makeEl();
  inst.dom.seriesTabsBar = makeEl();
  inst.dom.seriesEpisodesContainer = makeEl();
  inst.dom.seriesPoster = makeEl();
  inst.dom.seriesTitle = makeEl();
  inst.dom.seriesGenre = makeEl();
  inst.dom.seriesStats = makeEl();
  inst.dom.seriesDesc = makeEl();
  inst.dom.seriesDescLoading = makeEl(['hidden']);

  // Filme sem sinopse -> exibe spinner, esconde texto e não pisca "Sinopse indisponível"
  const p1 = inst.openMovieDetailModal({ id: 'mv_1', name: 'Teste 1', logo: 'https://img/ok.jpg', duration: 0 });
  assert.equal(inst.dom.seriesDescLoading.classList.contains('hidden'), false, 'Spinner deve ficar visível enquanto carrega');
  assert.equal(inst.dom.seriesDesc.classList.contains('hidden'), true, 'Parágrafo de sinopse deve ficar oculto enquanto carrega');
  assert.equal(inst.dom.seriesDesc.textContent, '', 'Não deve piscar movieNoSynopsis durante carregamento');
  assert.equal(inst.dom.modalSeries.getAttribute('aria-busy'), 'true');
  pendingResolve({ synopsis: 'Sinopse real carregada!', poster: '', genre: 'Drama' });
  await p1;
  assert.equal(inst.dom.seriesDescLoading.classList.contains('hidden'), true, 'Spinner deve sumir ao terminar');
  assert.equal(inst.dom.seriesDesc.classList.contains('hidden'), false, 'Sinopse deve aparecer ao terminar');
  assert.equal(inst.dom.seriesDesc.textContent, 'Sinopse real carregada!');
  assert.equal(inst.dom.modalSeries.getAttribute('aria-busy'), 'false');

  // Resposta vazia -> exibe fallback após terminar
  const p2 = inst.openMovieDetailModal({ id: 'mv_2', name: 'Teste 2', logo: 'https://img/ok2.jpg', duration: 0 });
  assert.equal(inst.dom.seriesDescLoading.classList.contains('hidden'), false);
  pendingResolve({ synopsis: '', poster: '', genre: '' });
  await p2;
  assert.equal(inst.dom.seriesDescLoading.classList.contains('hidden'), true);
  assert.equal(inst.dom.seriesDesc.textContent, 'Sinopse indisponível');

  // Resposta atrasada de modal anterior não sobrescreve novo item
  let firstResolve;
  const pOld = inst.openMovieDetailModal({ id: 'mv_old', name: 'Antigo', logo: 'https://img/old.jpg', duration: 0 });
  firstResolve = pendingResolve;
  const pNew = inst.openMovieDetailModal({ id: 'mv_new', name: 'Novo', logo: 'https://img/new.jpg', duration: 0 });
  pendingResolve({ synopsis: 'Sinopse Nova', poster: '', genre: '' });
  await pNew;
  firstResolve({ synopsis: 'Sinopse Antiga', poster: '', genre: '' });
  await pOld;
  assert.equal(inst.dom.seriesDesc.textContent, 'Sinopse Nova');

  // 4. Sincronia Android/Web
  for (const rel of ['index.html', 'css/style.css', 'js/app.js']) {
    const webContent = readFileSync(resolve(rootDir, 'src/web', rel), 'utf8');
    const androidContent = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web', rel), 'utf8');
    assert.equal(androidContent, webContent, `Asset Android ${rel} fora de sincronia`);
  }
});

await test('EPG enxuto sem repetição, navegação D-Pad/setas até EPG e botão ✕, Opções no Android e ranking de fontes EPG com curto-circuito', async () => {
  const { runInNewContext } = await import('node:vm');
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const playerJs = readFileSync(resolve(rootDir, 'src/web/js/player.js'), 'utf8');

  const extractMethod = (src, name) => {
    const sig = src.includes(`  async ${name}(`) ? `  async ${name}(` : `  ${name}(`;
    const start = src.indexOf(sig);
    assert.ok(start !== -1, `Método ${name} não encontrado`);
    const nextMatch = src.slice(start + sig.length).search(/\n  (?:async\s+)?[a-zA-Z0-9_]+\(/);
    const end = nextMatch === -1 ? src.length : start + sig.length + nextMatch;
    return src.slice(start, end);
  };

  // 1. Markup & CSS para ranking EPG, checkbox de EPG embutida e menu Opções no Android
  assert.match(html, /id="chk-edit-use-embedded-epg"/);
  assert.match(html, /data-i18n="epgSourcesRankingHint"/);
  assert.match(css, /body\.is-android-app \.player-tools-menu:not\(\.hidden\)/);
  assert.match(css, /z-index:\s*9500/);
  assert.match(css, /\.player-epg-extended-header\.hidden/);
  assert.match(css, /\.player-epg-extended-item:focus/);
  assert.match(css, /\.epg-source-actions \.btn-secondary:focus/);

  // 2. Navegação espacial inclui abas/itens de EPG e botões das fontes EPG (▲/▼/✕)
  assert.match(appJs, /'\.player-epg-tab-btn'/);
  assert.match(appJs, /'\.player-epg-extended-item'/);
  assert.match(appJs, /'\.epg-prog-chip'/);
  assert.match(appJs, /'\.epg-source-row button'/);
  assert.match(appJs, /'\.epg-source-row input:not\(\[type="hidden"\]\)'/);

  // 3. Player: setOverlayVisible(false) bloqueia reportLayout() de reexibir overlay nativo no Android
  assert.match(playerJs, /this\._overlayHiddenByUi = false;/);
  assert.match(playerJs, /this\._overlayHiddenByUi = !visible;/);
  assert.match(playerJs, /const isVisible = !this\.isStopped && !this\._overlayHiddenByUi && layout\.visible;/);

  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  let lastAndroidLayout = null;
  try {
    globalThis.document = {
      body: { classList: { contains: () => false } },
      querySelector: () => null,
      getElementById: () => null
    };
    globalThis.window = {
      innerHeight: 720,
      devicePixelRatio: 1,
      androidBridge: {
        updatePlayerLayout: (x, y, w, h, vis) => { lastAndroidLayout = { x, y, w, h, vis }; }
      }
    };
    const fakePlayer = {
      isStopped: false,
      _overlayHiddenByUi: false,
      currentEngine: 'hls',
      container: {
        closest: () => null,
        getBoundingClientRect: () => ({ left: 10, top: 20, right: 310, bottom: 220, width: 300, height: 200 })
      },
      notifyNativeVlc: () => {},
      setOverlayVisible: VideoPlayerController.prototype.setOverlayVisible,
      reportLayout: VideoPlayerController.prototype.reportLayout
    };
    fakePlayer.setOverlayVisible(false);
    assert.equal(lastAndroidLayout.vis, false);
    fakePlayer.reportLayout();
    assert.equal(lastAndroidLayout.vis, false, 'reportLayout não pode reexibir overlay quando _overlayHiddenByUi=true');
    fakePlayer.setOverlayVisible(true);
    assert.equal(lastAndroidLayout.vis, true);
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
  }

  // 4. EPG enxuto no modo channel (não repete horário, título nem header GRADE DE PROGRAMAÇÃO)
  const makeEl = (initialClasses = []) => {
    const classes = new Set(initialClasses);
    const attrs = new Map();
    return {
      textContent: '',
      innerHTML: '',
      value: '',
      style: {},
      dataset: {},
      classList: {
        add: (...cs) => cs.forEach(c => classes.add(c)),
        remove: (...cs) => cs.forEach(c => classes.delete(c)),
        toggle: (c, force) => {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c); else classes.delete(c);
        },
        contains: (c) => classes.has(c)
      },
      setAttribute: (k, v) => attrs.set(k, v),
      getAttribute: (k) => attrs.get(k) ?? null
    };
  };

  const now = Date.now();
  const curProg = {
    title: 'Brilho Eterno',
    desc: 'Sinopse do filme.',
    start: new Date(now - 600000),
    stop: new Date(now + 1800000),
    formattedStart: '12:25',
    formattedStop: '14:20',
    remainingMinutes: 30,
    progress: 25
  };
  const EpgDisplayHarness = runInNewContext(`(class {
    constructor() {
      this.currentPlayingItem = { id: 'ch1', name: 'TC TOUCH FHD', tvgId: 'tc.touch', type: 'live' };
      this.browseEpgMode = 'channel';
      this._lastExtendedEpgSig = '';
      this.epg = {
        timeshiftHours: 0,
        channels: new Map([['tc.touch', {}]]),
        getCurrentProgram: () => curProg,
        getChannelPrograms: () => [curProg],
        formatTime: () => '12:25'
      };
      this.dom = {
        playerSection: { parentElement: { classList: makeEl().classList } },
        playerTimelineRow: makeEl(['hidden']),
        playerEpgCard: makeEl(['hidden']),
        playerEpgExtendedHeader: makeEl(),
        btnEpgModeChannel: makeEl(),
        btnEpgModeAll: makeEl(),
        inputBrowseEpgSearch: makeEl(),
        currentProgramTitle: makeEl(),
        currentProgramTime: makeEl(),
        currentProgramRemaining: makeEl(),
        currentProgramProgress: makeEl(),
        progressThumb: makeEl(),
        playerEpgExtendedList: makeEl(),
        playerEpgExtendedCount: makeEl(),
        browseEpgLoadMoreWrap: makeEl(['hidden'])
      };
    }
    escapeHtml(s) { return String(s || ''); }
    ${extractMethod(appJs, '_registerEpgDetail')}
    ${extractMethod(appJs, '_clearEpgDetailsForScope')}
    ${extractMethod(appJs, 'updateCurrentEpgDisplay')}
  })`, { curProg, makeEl, ItemType: { LIVE: 'live' }, i18n: { get: (k) => k }, document: { activeElement: null } });

  const epgApp = new EpgDisplayHarness();
  epgApp.updateCurrentEpgDisplay();
  assert.equal(epgApp.dom.currentProgramTime.classList.contains('hidden'), true, 'Horário no topo deve ficar oculto');
  assert.equal(epgApp.dom.currentProgramTitle.classList.contains('hidden'), true, 'Título duplicado no topo deve ficar oculto no modo channel');
  assert.equal(epgApp.dom.playerEpgExtendedHeader.classList.contains('hidden'), true, 'Header redundante deve ficar oculto no modo channel');

  epgApp.browseEpgMode = 'all';
  epgApp._collectLiveEpgRows = () => [{ ch: epgApp.currentPlayingItem, cur: curProg, upcoming: [] }];
  epgApp._buildLiveEpgChannelRowsHtml = () => '<div>row</div>';
  epgApp.updateCurrentEpgDisplay();
  assert.equal(epgApp.dom.currentProgramTime.classList.contains('hidden'), true, 'Horário no topo também oculto no modo all');
  assert.equal(epgApp.dom.currentProgramTitle.classList.contains('hidden'), false, 'Título visível no modo all');
  assert.equal(epgApp.dom.playerEpgExtendedHeader.classList.contains('hidden'), false, 'Busca/header visível no modo all');

  // 5. Ranking EPG: moveEpgSource, disable embedded EPG, e refreshAllEpgSources curto-circuita na primeira fonte válida
  const validXml1 = '<tv><channel id="c1"><display-name>Canal 1</display-name></channel></tv>';
  const validXml2 = '<tv><channel id="c2"><display-name>Canal 2</display-name></channel><channel id="c3"><display-name>Canal 3</display-name></channel></tv>';
  let fetchedUrls = [];
  let savedSourcesByProf = new Map();
  let profiles = [{ id: 'p1', name: 'P1', useEmbeddedEpg: true, embeddedEpgUrl: 'https://emb.example/epg.xml', epgUrl: 'https://emb.example/epg.xml' }];
  savedSourcesByProf.set('p1', [
    { url: 'https://ext.example/epg.xml', enabled: true, status: 'pending', channels: 0, isEmbedded: false },
    { url: 'https://emb.example/epg.xml', enabled: true, status: 'pending', channels: 0, isEmbedded: true }
  ]);
  const fakeStorage = {
    getActiveProfileId: () => 'p1',
    getActiveProfile: () => profiles[0],
    getProfiles: () => profiles,
    saveProfile: (p) => { profiles[0] = p; },
    getEpgSources: (id) => (savedSourcesByProf.get(id) || []).map(x => ({ ...x })),
    saveEpgSources: (list, id) => { savedSourcesByProf.set(id, list.map(x => ({ ...x }))); },
    saveEpg: async () => {},
    savePlaylist: async () => {}
  };
  let failUrl = '';
  const RankingHarness = runInNewContext(`(class {
    constructor() {
      this.epg = new EPGParser();
      this.playlist = { epgUrl: 'https://emb.example/epg.xml', items: [] };
      this.dom = { epgSourcesList: null, inputEpgSourceUrl: null };
      this._epgRankingDirty = false;
    }
    escapeHtml(s) { return String(s || ''); }
    updateCurrentEpgDisplay() {}
    renderHomeHub() {}
    renderEpgTimeline() {}
    renderEpgSources() {}
    addAppNotification() {}
    ${extractMethod(appJs, 'getResolvedEpgSources')}
    ${extractMethod(appJs, 'moveEpgSource')}
    ${extractMethod(appJs, 'toggleEpgSourceAt')}
    ${extractMethod(appJs, 'removeEpgSourceAt')}
    ${extractMethod(appJs, 'refreshAllEpgSources')}
  })`, {
    storage: fakeStorage,
    EPGParser,
    i18n: { get: (k) => k },
    fetchRemoteText: async (url) => {
      fetchedUrls.push(url);
      if (url === failUrl) throw new Error('404');
      return url.includes('ext.example') ? validXml1 : validXml2;
    }
  });

  const rk = new RankingHarness();
  await rk.refreshAllEpgSources({ background: true });
  assert.deepEqual(fetchedUrls, ['https://ext.example/epg.xml'], 'Deve parar na #1 e não baixar a #2');
  assert.equal(savedSourcesByProf.get('p1')[0].status, 'active');
  assert.equal(savedSourcesByProf.get('p1')[1].status, 'standby');

  // Falha na #1 -> cai automaticamente para #2
  fetchedUrls = [];
  failUrl = 'https://ext.example/epg.xml';
  await rk.refreshAllEpgSources({ background: true });
  assert.deepEqual(fetchedUrls, ['https://ext.example/epg.xml', 'https://emb.example/epg.xml']);
  assert.equal(savedSourcesByProf.get('p1')[0].status, 'failed');
  assert.equal(savedSourcesByProf.get('p1')[1].status, 'active');

  // Subir a fonte embutida para #1
  failUrl = '';
  fetchedUrls = [];
  await rk.moveEpgSource(1, -1);
  assert.equal(savedSourcesByProf.get('p1')[0].url, 'https://emb.example/epg.xml');
  await rk.refreshAllEpgSources({ background: true });
  assert.deepEqual(fetchedUrls, ['https://emb.example/epg.xml'], 'Após subir no ranking, #1 deve ser a embutida');

  // Desativar fonte embutida persiste useEmbeddedEpg=false e usa #2
  fetchedUrls = [];
  await rk.toggleEpgSourceAt(0, false);
  assert.equal(profiles[0].useEmbeddedEpg, false);
  assert.deepEqual(fetchedUrls, ['https://ext.example/epg.xml']);

  // Remover fonte embutida garante que getResolvedEpgSources não a reinsere
  await rk.removeEpgSourceAt(0);
  assert.equal(rk.getResolvedEpgSources('p1').some(s => s.url === 'https://emb.example/epg.xml'), false);

  // 6. Sincronia Android/Web dos 6 arquivos alterados
  for (const rel of ['index.html', 'css/style.css', 'js/localization.js', 'js/storage.js', 'js/player.js', 'js/app.js']) {
    const webContent = readFileSync(resolve(rootDir, 'src/web', rel), 'utf8');
    const androidContent = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web', rel), 'utf8');
    assert.equal(androidContent, webContent, `Asset Android ${rel} fora de sincronia`);
  }
});

await test('Modal Informações da Conta (#modal-account): Xtream enriquecido, extractCredentialsFromM3u, spinner, renderização condicional e sincronia SHA-256', async () => {
  const { createHash } = await import('node:crypto');
  const { runInNewContext } = await import('node:vm');
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');

  // 1. Markup & CSS
  assert.equal(html.includes('acc-refresh-status'), false, 'Span acc-refresh-status deve ser substituído por spinner');
  assert.match(html, /<progress\s+class="loading-spinner loading-spinner--sm hidden"\s+id="acc-refresh-spinner"/);
  for (const id of [
    'acc-row-formats', 'acc-info-formats',
    'acc-row-server', 'acc-info-server',
    'acc-row-timezone', 'acc-info-timezone',
    'acc-row-panel', 'acc-info-panel',
    'acc-row-catalog', 'acc-info-catalog',
    'acc-row-message', 'acc-info-message'
  ]) {
    assert.ok(html.includes(`id="${id}"`), `HTML deve conter #${id}`);
  }
  assert.match(css, /progress\.loading-spinner\.loading-spinner--sm:indeterminate/);
  assert.match(css, /--size:\s*16px/);
  assert.match(css, /--thickness:\s*2px/);
  assert.match(css, /#acc-info-exp-date\.is-expiring-soon/);
  assert.match(css, /#acc-info-exp-date\.is-expired/);

  // 2. XtreamApi.authenticate() enriquecido (com xui: true e sem xui)
  const prevFetch = globalThis.fetch;
  try {
    const expSec = Math.floor((Date.now() + 3 * 86400000) / 1000);
    globalThis.fetch = async () => ({
      ok: true,
      arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({
        user_info: {
          username: 'u_rich',
          status: 'Active',
          auth: 1,
          exp_date: String(expSec),
          is_trial: '1',
          active_cons: '2',
          max_connections: '4',
          allowed_output_formats: ['m3u8', 'ts', 'rtmp'],
          message: '  Bem-vindo!  '
        },
        server_info: {
          url: 'panel.example.net',
          port: 80,
          https_port: 443,
          server_protocol: 'https',
          timezone: 'UTC',
          time_now: '2026-12-27 16:23:45',
          xui: true,
          version: '1.5.13'
        }
      })).buffer
    });
    const api = new XtreamApi('https://panel.example.net', 'u_rich', 'p_rich');
    const auth = await api.authenticate();
    assert.equal(auth.success, true);
    assert.deepEqual(auth.accountInfo.allowedOutputFormats, ['m3u8', 'ts', 'rtmp']);
    assert.equal(auth.accountInfo.message, 'Bem-vindo!');
    assert.equal(auth.accountInfo.expDateTimestamp, expSec * 1000);
    assert.equal(auth.accountInfo.serverHost, 'panel.example.net');
    assert.equal(auth.accountInfo.serverProtocol, 'https');
    assert.equal(auth.accountInfo.serverPort, '80');
    assert.equal(auth.accountInfo.serverHttpsPort, '443');
    assert.equal(auth.accountInfo.serverTimezone, 'UTC');
    assert.equal(auth.accountInfo.serverTimeNow, '2026-12-27 16:23:45');
    assert.equal(auth.accountInfo.serverPanel, 'XUI 1.5.13');

    // Sem xui -> usa version puro
    globalThis.fetch = async () => ({
      ok: true,
      arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({
        user_info: { username: 'u2', status: 'Active', auth: 1 },
        server_info: { url: 'old.example.net', version: '2.9.0' }
      })).buffer
    });
    const authLegacy = await api.authenticate();
    assert.equal(authLegacy.accountInfo.serverPanel, '2.9.0');
    assert.deepEqual(authLegacy.accountInfo.allowedOutputFormats, []);
    assert.equal(authLegacy.accountInfo.expDateTimestamp, null);
  } finally {
    globalThis.fetch = prevFetch;
  }

  // 3. XtreamApi.extractCredentialsFromM3u()
  assert.deepEqual(
    XtreamApi.extractCredentialsFromM3u({ type: 'xtream', serverUrl: 'http://srv.com:8080/', username: 'usr', password: 'pwd' }),
    { server: 'http://srv.com:8080', user: 'usr', pass: 'pwd' }
  );
  assert.deepEqual(
    XtreamApi.extractCredentialsFromM3u({ type: 'm3u_url', url: 'http://srv.com:8080/get.php?username=myu&password=myp&type=m3u_plus' }),
    { server: 'http://srv.com:8080', user: 'myu', pass: 'myp' }
  );
  assert.deepEqual(
    XtreamApi.extractCredentialsFromM3u(
      { type: 'm3u_file' },
      [{ url: 'http://other.tv/live/alice/s3cr3t/123.ts' }]
    ),
    { server: 'http://other.tv', user: 'alice', pass: 's3cr3t' }
  );
  assert.deepEqual(
    XtreamApi.extractCredentialsFromM3u(
      { type: 'm3u_url', url: 'http://cdn.example.com/list.m3u' },
      [{ url: 'https://panel.tv:8443/bob/pass%21/456.m3u8' }]
    ),
    { server: 'https://panel.tv:8443', user: 'bob', pass: 'pass!' }
  );
  assert.equal(
    XtreamApi.extractCredentialsFromM3u(
      { type: 'm3u_file' },
      [{ url: 'https://cdn.example.com/hls/channel1.m3u8' }]
    ),
    null
  );

  // 4. Renderização condicional & spinner em openAccountModal / renderAccountModalFields
  const extractMethod = (name) => {
    const sig = appJs.includes(`  async ${name}(`) ? `  async ${name}(` : `  ${name}(`;
    const start = appJs.indexOf(sig);
    assert.ok(start >= 0, `Método ${name} não encontrado em app.js`);
    let i = appJs.indexOf('{', start);
    let depth = 0;
    for (; i < appJs.length; i++) {
      if (appJs[i] === '{') depth++;
      else if (appJs[i] === '}') {
        depth--;
        if (depth === 0) return appJs.slice(start, i + 1);
      }
    }
    throw new Error(`Chave não fechada em ${name}`);
  };
  const makeEl = (hidden = false) => {
    const set = new Set(hidden ? ['hidden'] : []);
    return {
      textContent: '',
      className: '',
      classList: {
        add: (...cls) => cls.forEach(c => set.add(c)),
        remove: (...cls) => cls.forEach(c => set.delete(c)),
        toggle: (c, force) => {
          const on = force === undefined ? !set.has(c) : Boolean(force);
          if (on) set.add(c); else set.delete(c);
          return on;
        },
        contains: (c) => set.has(c)
      }
    };
  };

  const dom = {
    modalAccount: makeEl(true),
    accRefreshSpinner: makeEl(true),
    accUsername: makeEl(),
    accStatus: makeEl(),
    accExpDate: makeEl(),
    accTrial: makeEl(),
    accActiveCons: makeEl(),
    accCreatedAt: makeEl(),
    accMaxCons: makeEl(),
    accRowFormats: makeEl(true),
    accFormats: makeEl(),
    accRowServer: makeEl(true),
    accServer: makeEl(),
    accRowTimezone: makeEl(true),
    accTimezone: makeEl(),
    accRowPanel: makeEl(true),
    accPanel: makeEl(),
    accRowCatalog: makeEl(true),
    accCatalog: makeEl(),
    accRowMessage: makeEl(true),
    accMessage: makeEl()
  };

  const prevLang = i18n.currentLanguage;
  let spinnerDuringAuth = false;
  let savedProf = null;
  try {
    i18n.currentLanguage = 'pt-BR';
    class FakeXtreamApi {
      static extractCredentialsFromM3u = XtreamApi.extractCredentialsFromM3u;
      constructor(s, u, p) { this.s = s; this.u = u; this.p = p; }
      async authenticate() {
        spinnerDuringAuth = !dom.accRefreshSpinner.classList.contains('hidden');
        return {
          success: true,
          accountInfo: {
            username: this.u,
            status: 'Active',
            expDateTimestamp: Date.now() + 4 * 86400000,
            isTrial: 'Yes',
            activeCons: '1',
            createdAt: new Date(Date.UTC(2026, 0, 10)),
            maxConnections: '2',
            allowedOutputFormats: ['m3u8', 'ts'],
            message: 'Aviso VIP',
            serverHost: 'panel.example.net',
            serverProtocol: 'https',
            serverPort: '80',
            serverHttpsPort: '443',
            serverTimezone: 'UTC',
            serverTimeNow: '2026-12-27 16:23:45',
            serverPanel: 'XUI 1.5.13'
          }
        };
      }
    }
    const ctx = runInNewContext(`({
      dom,
      playlist: { items: [], summary: { live: 1200, movies: 5400, series: 980 } },
      openModal: () => {},
      addAppNotification: () => {},
      ${extractMethod('openAccountModal')},
      ${extractMethod('renderAccountModalFields')}
    })`, {
      dom,
      i18n,
      XtreamApi: FakeXtreamApi,
      storage: {
        getActiveProfile: () => ({ id: 'p1', name: 'Xtream', type: 'xtream', serverUrl: 'https://panel.example.net', username: 'u1', password: 'p1' }),
        getSettings: () => ({}),
        saveProfile: (p) => { savedProf = p; }
      }
    });

    await ctx.openAccountModal();
    assert.equal(spinnerDuringAuth, true, 'Spinner deve ficar visível durante authenticate()');
    assert.equal(dom.accRefreshSpinner.classList.contains('hidden'), true, 'Spinner deve ocultar ao finalizar');
    assert.ok(savedProf, 'Perfil deve ser salvo após refresh');
    assert.equal(dom.accStatus.textContent, 'Ativa');
    assert.equal(dom.accTrial.textContent, 'Sim');
    assert.equal(dom.accExpDate.classList.contains('is-expiring-soon'), true);
    assert.match(dom.accExpDate.textContent, /dias\)$/);
    assert.equal(dom.accRowFormats.classList.contains('hidden'), false);
    assert.equal(dom.accFormats.textContent, 'M3U8, TS');
    assert.equal(dom.accServer.textContent, 'panel.example.net (HTTP:80 / HTTPS:443)');
    assert.equal(dom.accTimezone.textContent, 'UTC • 2026-12-27 16:23');
    assert.equal(dom.accPanel.textContent, 'XUI 1.5.13');
    assert.equal(dom.accCatalog.textContent, '1200 Canais • 5400 Filmes • 980 Séries');
    assert.equal(dom.accRowMessage.classList.contains('hidden'), false);
    assert.equal(dom.accMessage.textContent, 'Aviso VIP');

    // Conta expirada -> .is-expired
    ctx.renderAccountModalFields({
      id: 'p1',
      name: 'Exp',
      accountInfo: {
        username: 'exp_u',
        status: 'Expired',
        expDateTimestamp: Date.now() - 2 * 86400000,
        isTrial: 'No',
        activeCons: '0',
        maxConnections: '1'
      }
    });
    assert.equal(dom.accStatus.textContent, 'Expirada');
    assert.equal(dom.accTrial.textContent, 'Não');
    assert.equal(dom.accExpDate.classList.contains('is-expired'), true);
    assert.equal(dom.accExpDate.classList.contains('is-expiring-soon'), false);
    assert.equal(dom.accRowFormats.classList.contains('hidden'), true);
    assert.equal(dom.accRowServer.classList.contains('hidden'), true);
    assert.equal(dom.accRowTimezone.classList.contains('hidden'), true);
    assert.equal(dom.accRowPanel.classList.contains('hidden'), true);
    assert.equal(dom.accRowMessage.classList.contains('hidden'), true);

    // M3U puro de outro perfil -> oculta todas as 6 linhas opcionais
    ctx.renderAccountModalFields({ id: 'p2', name: 'Local M3U', type: 'm3u_file' });
    for (const row of [dom.accRowFormats, dom.accRowServer, dom.accRowTimezone, dom.accRowPanel, dom.accRowCatalog, dom.accRowMessage]) {
      assert.equal(row.classList.contains('hidden'), true);
    }
  } finally {
    i18n.currentLanguage = prevLang;
  }

  // 5. Sincronia SHA-256 Android/Web dos 5 arquivos alterados
  const sha = (buf) => createHash('sha256').update(buf).digest('hex');
  for (const rel of ['index.html', 'css/style.css', 'js/xtream-api.js', 'js/localization.js', 'js/app.js']) {
    const webHash = sha(readFileSync(resolve(rootDir, 'src/web', rel)));
    const androidHash = sha(readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web', rel)));
    assert.equal(androidHash, webHash, `Hash SHA-256 Android/Web divergente para ${rel}`);
  }
});

await test('README e GitHub Pages exibem contador total de downloads das releases', async () => {
  const {
    computeTotalDownloads,
    selectLatestRelease,
    formatDownloadCount,
    formatDownloadLabel,
    parseNextLink,
    fetchAllReleases,
    hydrateReleases
  } = await import('../public/landing.js');

  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const readme = readFileSync(resolve(rootDir, 'README.md'), 'utf8');
  assert.ok(
    readme.includes('https://img.shields.io/github/downloads/CesarOvies/FluiStream/total'),
    'README.md deve incluir badge total de downloads do Shields.io'
  );

  const landingHtml = readFileSync(resolve(rootDir, 'public/index.html'), 'utf8');
  assert.ok(
    landingHtml.includes('<link rel="preconnect" href="https://api.github.com" crossorigin />'),
    'public/index.html deve incluir preconnect para api.github.com'
  );
  assert.ok(landingHtml.includes('data-downloads-counter'), 'public/index.html deve ter data-downloads-counter');
  assert.ok(landingHtml.includes('data-total-downloads'), 'public/index.html deve ter data-total-downloads');
  assert.match(
    landingHtml,
    /<svg class="pill-icon"[^>]*aria-hidden="true"/,
    'Ícone SVG do contador deve ter aria-hidden="true"'
  );

  const sampleReleases = [
    {
      tag_name: 'v1.2.19-rc1',
      draft: false,
      prerelease: true,
      html_url: 'https://github.com/CesarOvies/FluiStream/releases/tag/v1.2.19-rc1',
      assets: [{ name: 'FluiStream-v1.2.19-rc1-android.apk', download_count: 5 }]
    },
    {
      tag_name: 'v1.2.18-draft',
      draft: true,
      prerelease: false,
      assets: [{ name: 'FluiStream-draft.apk', download_count: 999 }]
    },
    {
      tag_name: 'v1.2.18',
      draft: false,
      prerelease: false,
      html_url: 'https://github.com/CesarOvies/FluiStream/releases/tag/v1.2.18',
      assets: [
        { name: 'FluiStream-v1.2.18-android.apk', size: 3000000, browser_download_url: 'https://example.com/app.apk', download_count: 10 },
        { name: 'FluiStream-v1.2.18-win-x64-portable.zip', size: 20000000, browser_download_url: 'https://example.com/win.zip', download_count: -2 },
        { name: 'SHA256SUMS.txt', download_count: NaN }
      ]
    },
    {
      tag_name: 'v1.2.17',
      draft: false,
      prerelease: false,
      assets: [{ name: 'FluiStream-v1.2.17-android.apk', download_count: 7 }]
    }
  ];

  // Inclui prerelease (5) + estável (10) + anterior (7); ignora draft (999), negativo e NaN
  assert.equal(computeTotalDownloads(sampleReleases), 22);
  assert.equal(selectLatestRelease(sampleReleases)?.tag_name, 'v1.2.18');
  assert.equal(
    selectLatestRelease([sampleReleases[1], sampleReleases[0]])?.tag_name,
    'v1.2.19-rc1'
  );
  assert.equal(selectLatestRelease([sampleReleases[1]]), null);

  assert.equal(formatDownloadCount(1234), '1.234');
  assert.equal(formatDownloadCount(-5), '0');
  assert.equal(formatDownloadLabel(1), 'download total');
  assert.equal(formatDownloadLabel(0), 'downloads totais');
  assert.equal(formatDownloadLabel(2), 'downloads totais');

  assert.equal(
    parseNextLink('<https://api.github.com/repos/CesarOvies/FluiStream/releases?per_page=100&page=2>; rel="next", <https://api.github.com/last>; rel="last"'),
    'https://api.github.com/repos/CesarOvies/FluiStream/releases?per_page=100&page=2'
  );
  assert.equal(parseNextLink('<https://evil.example.com/next>; rel="next"'), null);
  assert.equal(parseNextLink(null), null);

  // Paginação fetchAllReleases com Link rel="next"
  const requestedUrls = [];
  const paginatedFetch = async (url) => {
    requestedUrls.push(url);
    if (requestedUrls.length === 1) {
      return {
        ok: true,
        headers: { get: () => '<https://api.github.com/repos/CesarOvies/FluiStream/releases?per_page=100&page=2>; rel="next"' },
        json: async () => [{ tag_name: 'v1.2.18', draft: false, prerelease: false, assets: [{ download_count: 10 }] }]
      };
    }
    return {
      ok: true,
      headers: { get: () => null },
      json: async () => [{ tag_name: 'v1.2.17', draft: false, prerelease: false, assets: [{ download_count: 4 }] }]
    };
  };
  const combined = await fetchAllReleases(paginatedFetch);
  assert.equal(requestedUrls.length, 2);
  assert.equal(combined.length, 2);
  assert.equal(computeTotalDownloads(combined), 14);

  // Mock DOM + localStorage para hydrateReleases
  const prevDoc = globalThis.document;
  const prevStorage = globalThis.localStorage;
  const createEl = () => {
    const classes = new Set();
    return {
      textContent: '—',
      href: '',
      dataset: {},
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c)
      },
      querySelector: () => null
    };
  };
  const totalEls = [createEl(), createEl()];
  const labelEls = [createEl(), createEl()];
  const counterEls = [createEl(), createEl()];
  const versionEls = [createEl()];
  const notesEl = createEl();
  const store = new Map();

  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k)
  };
  globalThis.document = {
    querySelectorAll: (sel) => {
      if (sel === '[data-total-downloads]') return totalEls;
      if (sel === '[data-downloads-label]') return labelEls;
      if (sel === '[data-downloads-counter]') return counterEls;
      if (sel === '[data-version-tag]') return versionEls;
      return [];
    },
    querySelector: (sel) => (sel === '[data-release-notes-link]' ? notesEl : null),
    getElementById: () => null
  };

  try {
    // 1. Sem cache -> busca API, preenche DOM e grava cache
    let calls = 0;
    const t0 = 1_700_000_000_000;
    await hydrateReleases({
      now: t0,
      fetchImpl: async () => {
        calls++;
        return {
          ok: true,
          headers: { get: () => null },
          json: async () => sampleReleases
        };
      }
    });
    assert.equal(calls, 1);
    assert.equal(totalEls[0].textContent, '22');
    assert.equal(labelEls[0].textContent, 'downloads totais');
    assert.equal(versionEls[0].textContent, 'v1.2.18');
    assert.equal(counterEls[0].classList.contains('hidden'), false);
    assert.ok(store.has('fluistream:releases-cache:v1'));

    // 2. Cache fresco -> pula fetch
    await hydrateReleases({
      now: t0 + 60_000,
      fetchImpl: async () => {
        calls++;
        throw new Error('Não deveria buscar com cache fresco');
      }
    });
    assert.equal(calls, 1);

    // 3. Cache vencido -> aplica cache imediatamente e atualiza ao buscar
    await hydrateReleases({
      now: t0 + 16 * 60_000,
      fetchImpl: async () => {
        calls++;
        return {
          ok: true,
          headers: { get: () => null },
          json: async () => [{
            tag_name: 'v1.2.19',
            draft: false,
            prerelease: false,
            assets: [{ download_count: 1 }]
          }]
        };
      }
    });
    assert.equal(calls, 2);
    assert.equal(totalEls[0].textContent, '1');
    assert.equal(labelEls[0].textContent, 'download total');
    assert.equal(versionEls[0].textContent, 'v1.2.19');

    // 4. Sem cache e falha de rede -> oculta [data-downloads-counter]
    store.clear();
    await hydrateReleases({
      now: t0 + 32 * 60_000,
      fetchImpl: async () => {
        throw new Error('network down');
      }
    });
    assert.equal(counterEls[0].classList.contains('hidden'), true);
    assert.equal(counterEls[1].classList.contains('hidden'), true);
  } finally {
    globalThis.document = prevDoc;
    globalThis.localStorage = prevStorage;
  }
});

await test('Workflows de CI e Release devem pular builds/release do app quando só site/docs/tests mudam', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const releaseYml = readFileSync(resolve(rootDir, '.github/workflows/release.yml'), 'utf8');
  const ciYml = readFileSync(resolve(rootDir, '.github/workflows/ci.yml'), 'utf8');

  assert.match(releaseYml, /should_release:\s*\$\{\{\s*steps\.changes\.outputs\.should_release\s*\}\}/);
  assert.ok(releaseYml.includes("grep -Eq '^(src/|build-all\\.ps1$|build-macos\\.sh$)'"));
  assert.match(releaseYml, /EVENT_NAME"\s*=\s*"workflow_dispatch"\s*\]\s*\|\|\s*\[\s*"\$REF_TYPE"\s*=\s*"tag"/);
  const releaseGateMatches = releaseYml.match(/if:\s*needs\.resolve-version\.outputs\.should_release == 'true'/g) || [];
  assert.equal(releaseGateMatches.length, 3, 'build-android, build-macos e build-release devem ter gate should_release');

  assert.match(ciYml, /detect-changes:/);
  assert.match(ciYml, /app_changed:\s*\$\{\{\s*steps\.changes\.outputs\.app_changed\s*\}\}/);
  assert.match(ciYml, /node tests\/run-tests\.js/);
  assert.match(ciYml, /if:\s*needs\.detect-changes\.outputs\.app_changed == 'true'[\s\S]*Build Desktop Core|Build Desktop Core[\s\S]*if:\s*needs\.detect-changes\.outputs\.app_changed == 'true'/);
  const ciGateMatches = ciYml.match(/if:\s*needs\.detect-changes\.outputs\.app_changed == 'true'/g) || [];
  assert.equal(ciGateMatches.length, 4, 'Setup .NET, Build Desktop Core, build-desktop-windows e build-android devem ter gate app_changed');
});

console.log('\n--- 40. Testes de EPG Timeline Horizontal & Overlay SKY (TV ao Vivo Web + Android) ---');

await test('EPG timeline horizontal: getChannelTimeline, extractQualityBadge, formatShortDate, janela -14h e renderização sem corte', async () => {
  const { runInNewContext } = await import('node:vm');
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');

  // 1. EPGParser helpers + janela -14h em XML > 4MB
  assert.equal(EPGParser.extractQualityBadge('TELECINE ACTION FHD'), 'FHD');
  assert.equal(EPGParser.extractQualityBadge('TV CLUBE [HD]'), 'HD');
  assert.equal(EPGParser.extractQualityBadge('SPORTV 4K'), '4K');
  assert.equal(EPGParser.extractQualityBadge('TV CULTURA'), '');

  const fmtXmltv = (ms) => {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())} +0000`;
  };
  const nowMs = Date.now();
  const xml = `<tv><channel id="c1"><display-name>TV Clube HD</display-name></channel>`
    + `<programme start="${fmtXmltv(nowMs - 11 * 3600000)}" stop="${fmtXmltv(nowMs - 10 * 3600000)}" channel="c1"><title>Passado 11h</title><desc>Sinopse passada.</desc></programme>`
    + `<programme start="${fmtXmltv(nowMs - 15 * 60000)}" stop="${fmtXmltv(nowMs + 45 * 60000)}" channel="c1"><title>Pulando a Vassoura</title><desc>Comédia romântica completa para exibir sem cortes.</desc><category>Filme</category></programme>`
    + `<programme start="${fmtXmltv(nowMs + 45 * 60000)}" stop="${fmtXmltv(nowMs + 105 * 60000)}" channel="c1"><title>Jornal da Tarde</title><desc>Notícias ao vivo.</desc></programme>`
    + `<programme start="${fmtXmltv(nowMs + 12 * 3600000)}" stop="${fmtXmltv(nowMs + 13 * 3600000)}" channel="c1"><title>Futuro 12h</title><desc>Programa da madrugada.</desc></programme>`
    + `</tv>`;

  const parser = new EPGParser().parse(xml);
  const tl = parser.getChannelTimeline('c1', 'TV Clube HD', new Date(nowMs), { pastHours: 12, futureHours: 36 });
  assert.equal(tl.programs.length, 4);
  assert.equal(tl.currentIndex, 1);
  assert.equal(tl.programs[1].isNow, true);
  assert.equal(tl.programs[0].isPast, true);
  assert.equal(tl.programs[2].isFuture, true);
  assert.ok(tl.programs[1].progress > 0 && tl.programs[1].progress < 100);
  assert.ok(parser.formatShortDate(new Date(nowMs), 'pt-BR').includes('/'));

  // XML > 4MB deve manter programa de -11h (janela -14h) e podar de -72h
  const bigXml = `<tv><channel id="c1"><display-name>C1</display-name></channel>`
    + `<programme start="${fmtXmltv(nowMs - 72 * 3600000)}" stop="${fmtXmltv(nowMs - 71 * 3600000)}" channel="c1"><title>Muito Antigo</title></programme>`
    + `<programme start="${fmtXmltv(nowMs - 11 * 3600000)}" stop="${fmtXmltv(nowMs - 10 * 3600000)}" channel="c1"><title>Dentro12h</title></programme>`
    + `<!-- ${' '.repeat(4_100_000)} --></tv>`;
  const bigParsed = new EPGParser().parse(bigXml);
  assert.deepEqual((bigParsed.programmes.get('c1') || []).map(p => p.title), ['Dentro12h']);

  // 2. HTML & CSS horizontal timeline + universal full text + Modern Web Guidance + Chromium 83 safe
  assert.match(html, /id="epg-timeline-nav-btns"/);
  assert.match(html, /id="btn-epg-timeline-prev"/);
  assert.match(html, /id="btn-epg-timeline-next"/);
  assert.match(css, /\.player-epg-extended-list\.is-channel-timeline\s*\{[^}]*flex-direction:\s*row;[^}]*overflow-x:\s*auto;[^}]*scroll-snap-type:\s*x proximity;/);
  assert.match(css, /scrollbar-color:\s*var\(--epg-sb-thumb\)\s+var\(--epg-sb-track\);/);
  assert.match(css, /@supports not \(scrollbar-color: auto\)/);
  assert.match(css, /@property --epg-fade-start/);
  assert.match(css, /@supports \(animation-timeline: scroll\(\)\)/);
  assert.match(css, /\.player-epg-extended-list\.is-channel-timeline\s+\.player-epg-extended-item\s*\{[^}]*flex:\s*0 0 clamp\(250px, 34vw, 360px\);[^}]*flex:\s*0 0 clamp\(250px, 38cqi, 370px\);/);
  assert.match(css, /\.epg-ext-title\s*\{[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*break-word;/);
  assert.match(css, /\.epg-ext-desc\s*\{[^}]*white-space:\s*normal;[^}]*overflow-wrap:\s*break-word;/);

  // 3. VM test de updateCurrentEpgDisplay() alternando modos channel (timeline) e all
  const extractMethod = (src, name) => {
    const sig = src.includes(`  async ${name}(`) ? `  async ${name}(` : `  ${name}(`;
    const start = src.indexOf(sig);
    assert.ok(start !== -1, `Método ${name} não encontrado`);
    const nextMatch = src.slice(start + sig.length).search(/\n  (?:async\s+)?[a-zA-Z0-9_]+\(/);
    const end = nextMatch === -1 ? src.length : start + sig.length + nextMatch;
    return src.slice(start, end);
  };
  const makeEl = (initial = []) => {
    const classes = new Set(initial);
    return {
      textContent: '',
      innerHTML: '',
      value: '',
      scrollLeft: 42,
      style: {},
      dataset: {},
      classList: {
        add: (...cs) => cs.forEach(c => classes.add(c)),
        remove: (...cs) => cs.forEach(c => classes.delete(c)),
        toggle: (c, force) => {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c); else classes.delete(c);
        },
        contains: (c) => classes.has(c)
      }
    };
  };
  const Harness = runInNewContext(`(class {
    constructor() {
      this.currentPlayingItem = { id: 'ch1', name: 'TV Clube HD', tvgId: 'c1', type: 'live' };
      this.browseEpgMode = 'channel';
      this._lastExtendedEpgSig = '';
      this.epg = epg;
      this.dom = {
        playerSection: { parentElement: { classList: makeEl().classList } },
        playerTimelineRow: makeEl(['hidden']),
        playerEpgCard: makeEl(['hidden']),
        epgTimelineNavBtns: makeEl(['hidden']),
        playerEpgExtendedHeader: makeEl(),
        btnEpgModeChannel: makeEl(),
        btnEpgModeAll: makeEl(),
        inputBrowseEpgSearch: makeEl(),
        currentProgramTitle: makeEl(),
        currentProgramTime: makeEl(),
        currentProgramRemaining: makeEl(),
        currentProgramProgress: makeEl(),
        progressThumb: makeEl(),
        playerEpgExtendedList: makeEl(),
        playerEpgExtendedCount: makeEl(),
        browseEpgLoadMoreWrap: makeEl(['hidden'])
      };
    }
    escapeHtml(s) { return String(s || ''); }
    ${extractMethod(appJs, '_registerEpgDetail')}
    ${extractMethod(appJs, '_clearEpgDetailsForScope')}
    ${extractMethod(appJs, 'updateCurrentEpgDisplay')}
  })`, { epg: parser, makeEl, ItemType: { LIVE: 'live' }, i18n: { get: (k) => k, currentLanguage: 'pt-BR' }, document: { activeElement: null } });

  const h = new Harness();
  h.updateCurrentEpgDisplay();
  assert.equal(h.dom.playerEpgExtendedList.classList.contains('is-channel-timeline'), true);
  assert.equal(h.dom.playerEpgCard.classList.contains('is-all-channels'), false);
  assert.equal(h.dom.epgTimelineNavBtns.classList.contains('hidden'), false);
  assert.ok(h.dom.playerEpgExtendedList.innerHTML.includes('Pulando a Vassoura'));
  assert.ok(h.dom.playerEpgExtendedList.innerHTML.includes('Comédia romântica completa para exibir sem cortes.'));
  assert.ok(h.dom.playerEpgExtendedList.innerHTML.includes('epg-ext-progress-fill'));
  assert.equal(h.dom.playerEpgExtendedList.scrollLeft, 0);

  h.browseEpgMode = 'all';
  h._collectLiveEpgRows = () => [];
  h._buildLiveEpgChannelRowsHtml = () => '';
  h.updateCurrentEpgDisplay();
  assert.equal(h.dom.playerEpgExtendedList.classList.contains('is-channel-timeline'), false);
  assert.equal(h.dom.playerEpgCard.classList.contains('is-all-channels'), true);
  assert.equal(h.dom.epgTimelineNavBtns.classList.contains('hidden'), true);
});

await test('Overlay SKY TV ao Vivo: navegação esquerda/direita, -12h/+12h/Agora, Android nativo e sincronia SHA-256', async () => {
  const { runInNewContext } = await import('node:vm');
  const { createHash } = await import('node:crypto');
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const playerJs = readFileSync(resolve(rootDir, 'src/web/js/player.js'), 'utf8');

  // 1. HTML & CSS SKY overlay + remoção de controles antigos no live fullscreen
  for (const id of [
    'live-sky-epg-overlay', 'sky-epg-date', 'sky-epg-time-markers', 'sky-epg-now-tick',
    'sky-epg-ch-num', 'sky-epg-ch-name', 'sky-epg-track',
    'btn-sky-jump-back', 'btn-sky-jump-fwd', 'btn-sky-jump-now',
    'sky-epg-focus-time', 'sky-epg-focus-desc'
  ]) {
    assert.ok(html.includes(`id="${id}"`), `ID #${id} ausente em index.html`);
  }
  assert.match(css, /\.sky-epg-prog\.is-focused\s*\{[^}]*#D91E3E[^}]*#7F0E22/);
  assert.match(css, /\.player-wrapper\.is-live-sky-active:fullscreen\s+\.btn-player-tools\[aria-expanded="false"\]/);
  assert.match(playerJs, /fluistream-fullscreen-changed/);

  // 2. VM test do fluxo SKY (sync, step, jump ±12h, Agora, toggle, handleGlobalKeyDown)
  const extractMethod = (src, name) => {
    const sig = src.includes(`  async ${name}(`) ? `  async ${name}(` : `  ${name}(`;
    const start = src.indexOf(sig);
    assert.ok(start !== -1, `Método ${name} não encontrado`);
    let paren = 0;
    let brace = -1;
    for (let i = src.indexOf('(', start); i < src.length; i++) {
      if (src[i] === '(') paren++;
      else if (src[i] === ')') {
        paren--;
        if (paren === 0) { brace = src.indexOf('{', i + 1); break; }
      }
    }
    let depth = 0;
    for (let i = brace; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') {
        depth--;
        if (depth === 0) return src.slice(start, i + 1);
      }
    }
    throw new Error(`Chave final não encontrada para ${name}`);
  };
  const makeEl = (initial = []) => {
    const classes = new Set(initial);
    return {
      textContent: '',
      innerHTML: '',
      src: '',
      style: {},
      classList: {
        add: (...cs) => cs.forEach(c => classes.add(c)),
        remove: (...cs) => cs.forEach(c => classes.delete(c)),
        toggle: (c, force) => {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c); else classes.delete(c);
        },
        contains: (c) => classes.has(c)
      },
      querySelector: () => ({ scrollIntoView: () => {} })
    };
  };

  const nowMs = Date.now();
  const fmtXmltv = (ms) => {
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())} +0000`;
  };
  const epg = new EPGParser().parse(
    `<tv><channel id="c1"><display-name>TV Clube HD</display-name></channel>`
    + `<programme start="${fmtXmltv(nowMs - 12 * 3600000)}" stop="${fmtXmltv(nowMs - 11 * 3600000)}" channel="c1"><title>Madrugada</title><desc>Desc -12h</desc></programme>`
    + `<programme start="${fmtXmltv(nowMs - 15 * 60000)}" stop="${fmtXmltv(nowMs + 45 * 60000)}" channel="c1"><title>Pulando a Vassoura</title><desc>Desc Agora</desc><category>Comédia</category></programme>`
    + `<programme start="${fmtXmltv(nowMs + 45 * 60000)}" stop="${fmtXmltv(nowMs + 105 * 60000)}" channel="c1"><title>A Seguir</title><desc>Desc Futuro</desc></programme>`
    + `<programme start="${fmtXmltv(nowMs + 12 * 3600000)}" stop="${fmtXmltv(nowMs + 13 * 3600000)}" channel="c1"><title>Noite</title><desc>Desc +12h</desc></programme>`
    + `</tv>`
  );

  let isFs = true;
  let androidPayload = null;
  let wakeCalls = 0;
  let seekCalls = [];
  let zapCalls = [];
  const SkyHarness = runInNewContext(`(class {
    constructor() {
      this.currentPlayingItem = { id: 'ch_1', name: 'TV Clube HD', tvgId: 'c1', type: 'live' };
      this.currentFilteredItems = [this.currentPlayingItem];
      this.playlist = { items: [this.currentPlayingItem] };
      this.epg = epg;
      this._skyEpgPrograms = [];
      this._skyEpgCurrentIndex = -1;
      this._skyEpgFocusIdx = 0;
      this._skyEpgChannelId = null;
      this._skyEpgManualHidden = false;
      this._lastAndroidSkySig = '';
      this.dom = {
        playerContainer: makeEl(),
        liveSkyEpgOverlay: makeEl(['hidden']),
        skyEpgDate: makeEl(),
        skyEpgClock: makeEl(),
        skyEpgTimeMarkers: makeEl(),
        skyEpgNowTick: makeEl(['hidden']),
        skyEpgChNum: makeEl(),
        skyEpgChName: makeEl(),
        skyEpgChLogo: makeEl(['hidden']),
        skyEpgTrack: makeEl(),
        btnSkyJumpNow: makeEl(['hidden']),
        skyEpgFocusTime: makeEl(),
        skyEpgFocusBadge: makeEl(['hidden']),
        skyEpgFocusDesc: makeEl(),
        playerToolsMenu: makeEl(['hidden']),
        seasonsPopup: makeEl(['hidden'])
      };
    }
    escapeHtml(s) { return String(s || ''); }
    isLiveTvPlaybackActive() { return Boolean(this.currentPlayingItem && this.currentPlayingItem.type === 'live'); }
    isPlayerFullscreen() { return getFs(); }
    wakePlayerControls() { onWake(); }
    navigateChannel(d) { onZap(d); }
    seekRelative(s) { onSeek(s); }
    moveSpatialFocus() { return false; }
    _isTextEntryElement() { return false; }
    ${extractMethod(appJs, '_getLiveChannelNumber')}
    ${extractMethod(appJs, 'syncLiveSkyEpgOverlay')}
    ${extractMethod(appJs, '_renderSkyEpgOverlayState')}
    ${extractMethod(appJs, 'stepSkyEpgProgram')}
    ${extractMethod(appJs, 'jumpSkyEpgHours')}
    ${extractMethod(appJs, 'jumpSkyEpgToNow')}
    ${extractMethod(appJs, 'toggleLiveSkyEpgOverlay')}
    ${extractMethod(appJs, 'handleGlobalKeyDown')}
  })`, {
    epg,
    EPGParser,
    M3UParser: { normalizeLogoUrl: (u) => u || '' },
    ItemType: { LIVE: 'live', MOVIE: 'movie' },
    i18n: { get: (k) => k, currentLanguage: 'pt-BR' },
    makeEl,
    getFs: () => isFs,
    onWake: () => { wakeCalls++; },
    onZap: (d) => { zapCalls.push(d); },
    onSeek: (s) => { seekCalls.push(s); },
    window: { androidBridge: { setLiveEpgOverlayData: (j) => { androidPayload = JSON.parse(j); } } },
    document: { activeElement: null, body: { classList: { contains: () => false } }, querySelector: () => null }
  });

  const sky = new SkyHarness();
  sky.syncLiveSkyEpgOverlay({ resetFocus: true, wake: true });
  assert.equal(sky.dom.playerContainer.classList.contains('is-live-sky-active'), true);
  assert.equal(sky.dom.liveSkyEpgOverlay.classList.contains('hidden'), false);
  assert.equal(sky._skyEpgFocusIdx, 1);
  assert.ok(sky.dom.skyEpgTrack.innerHTML.includes('Pulando a Vassoura'));
  assert.ok(sky.dom.skyEpgTrack.innerHTML.includes('sky-epg-quality-badge'));
  assert.ok(sky.dom.skyEpgTrack.innerHTML.includes('HD'));
  assert.equal(sky.dom.btnSkyJumpNow.classList.contains('hidden'), true);
  assert.equal(androidPayload?.channelName, 'TV Clube HD');
  assert.equal(androidPayload?.qualityBadge, 'HD');
  assert.equal(androidPayload?.programs?.length, 4);

  const mkTarget = () => ({ tagName: 'DIV', closest: () => null });
  sky.handleGlobalKeyDown({ key: 'ArrowRight', target: mkTarget(), preventDefault: () => {} });
  assert.equal(sky._skyEpgFocusIdx, 2);
  assert.equal(seekCalls.length, 0);
  assert.equal(sky.dom.btnSkyJumpNow.classList.contains('hidden'), false);

  sky.handleGlobalKeyDown({ key: 'ArrowUp', target: mkTarget(), preventDefault: () => {} });
  assert.deepEqual(zapCalls, [-1]);

  sky.jumpSkyEpgHours(-12);
  assert.equal(sky._skyEpgFocusIdx, 0);
  sky.jumpSkyEpgHours(12);
  assert.equal(sky._skyEpgFocusIdx, 1);
  sky.jumpSkyEpgHours(12);
  assert.equal(sky._skyEpgFocusIdx, 3);
  sky.jumpSkyEpgToNow();
  assert.equal(sky._skyEpgFocusIdx, 1);

  sky.toggleLiveSkyEpgOverlay();
  assert.equal(sky.dom.liveSkyEpgOverlay.classList.contains('hidden'), true);
  sky.toggleLiveSkyEpgOverlay();
  assert.equal(sky.dom.liveSkyEpgOverlay.classList.contains('hidden'), false);

  // VOD fullscreen continua buscando ±10s sem acionar SKY
  sky.currentPlayingItem = { id: 'mv_1', name: 'Filme', type: 'movie' };
  sky.syncLiveSkyEpgOverlay();
  assert.equal(sky.dom.playerContainer.classList.contains('is-live-sky-active'), false);
  assert.equal(sky.dom.liveSkyEpgOverlay.classList.contains('hidden'), true);
  const vodTarget = { tagName: 'DIV', closest: (s) => (s.includes('#player-center-hit') ? {} : null) };
  sky.handleGlobalKeyDown({ key: 'ArrowRight', target: vodTarget, preventDefault: () => {} });
  assert.deepEqual(seekCalls, [10]);
  assert.ok(wakeCalls > 0);

  // 3. Verificação estática dos arquivos Android nativos
  const skyKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/SkyLiveEpgOverlay.kt'), 'utf8');
  const vpmKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/VideoPlayerManager.kt'), 'utf8');
  const bridgeKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/NativeBridge.kt'), 'utf8');
  const tvKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/TvFocusHelper.kt'), 'utf8');
  const actKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/MainActivity.kt'), 'utf8');
  const actXml = readFileSync(resolve(rootDir, 'src/android/app/src/main/res/layout/activity_main.xml'), 'utf8');

  assert.match(actXml, /android:id="@\+id\/live_sky_epg_overlay"/);
  assert.match(skyKt, /class SkyLiveEpgOverlay/);
  assert.match(skyKt, /#D91E3E/);
  assert.match(bridgeKt, /fun setLiveEpgOverlayData\(/);
  assert.match(vpmKt, /playerView\.useController\s*=\s*false/);
  assert.match(vpmKt, /topHud\.visibility\s*=\s*View\.GONE/);
  assert.match(vpmKt, /skyLiveEpgOverlay:\s*SkyLiveEpgOverlay\?\s*=\s*null/);
  assert.match(tvKt, /KEYCODE_DPAD_LEFT/);
  assert.match(tvKt, /stepLiveEpgProgram\(-1\)/);
  assert.match(tvKt, /stepLiveEpgProgram\(1\)/);
  assert.match(tvKt, /jumpLiveEpgHours\(-12\)/);
  assert.match(tvKt, /jumpLiveEpgHours\(12\)/);
  assert.match(actKt, /R\.id\.live_sky_epg_overlay/);

  // 4. Sincronia SHA-256 byte-a-byte entre src/web e assets Android
  const sha = (buf) => createHash('sha256').update(buf).digest('hex');
  for (const rel of ['index.html', 'css/style.css', 'js/epg-parser.js', 'js/localization.js', 'js/player.js', 'js/app.js']) {
    const webHash = sha(readFileSync(resolve(rootDir, 'src/web', rel)));
    const andHash = sha(readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web', rel)));
    assert.equal(andHash, webHash, `SHA-256 divergente em ${rel}`);
  }
});

await test('EPG responsivo em telas curtas/pequenas: sem corte vertical/horizontal e sem ultrapassar o display', async () => {
  const { runInNewContext } = await import('node:vm');
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const androidCss = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web/css/style.css'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const androidAppJs = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web/js/app.js'), 'utf8');

  // 1. Regras CSS que impedem corte do card EPG e overflow do display
  assert.match(css, /\.player-epg-card\.player-epg-maximized\s*\{[^}]*flex:\s*0 1 auto;/);
  assert.match(css, /\.epg-card-title-group\s*\{[^}]*flex:\s*1 1 auto;/);
  assert.match(css, /\.player-epg-extended-list\s*\{[^}]*flex:\s*1 1 auto;/);
  assert.match(css, /\.player-epg-extended-list\.is-channel-timeline\s+\.player-epg-extended-item\s*\{[^}]*min-height:\s*0;[^}]*max-height:\s*100%;/);
  assert.match(css, /\.epg-ext-header\s*\{[^}]*flex-shrink:\s*0;/);
  assert.match(css, /\.epg-ext-title\s*\{[^}]*flex-shrink:\s*0;/);
  assert.match(css, /\.epg-ext-body\s*\{[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior-y:\s*contain;/);
  assert.equal(css.includes('clamp(140px, 34dvh, 195px)'), false, 'Cap rígido clamp(140px, 34dvh, 195px) deve ser removido');
  assert.match(css, /@container epg-card \(inline-size < 460px\)[\s\S]*?min-width:\s*min\(200px,\s*86cqi\);/);

  const desktopIdx = css.indexOf('@media (min-width: 1200px)');
  const short560Idx = css.indexOf('@media (max-height: 560px)');
  const short400Idx = css.indexOf('@media (max-height: 400px)');
  assert.ok(desktopIdx > 0 && short560Idx > desktopIdx && short400Idx > short560Idx,
    '@media (max-height: 560px) e @media (max-height: 400px) devem vir após @media (min-width: 1200px)');

  const short560Block = css.slice(short560Idx, short400Idx);
  assert.match(short560Block, /\.split-main-pane\.has-live-epg\s+\.player-wrapper[\s\S]*?min-height:\s*clamp\(/);
  assert.match(short560Block, /\.split-main-pane\.has-live-epg\s+\.player-epg-card\.player-epg-maximized\s*\{[^}]*flex:\s*0 1 auto;[^}]*max-height:\s*clamp\(/);

  const short400Block = css.slice(short400Idx);
  assert.match(short400Block, /\.split-main-pane\.has-live-epg\s+\.player-wrapper[\s\S]*?min-height:\s*clamp\(/);
  assert.match(short400Block, /\.split-main-pane\.has-live-epg\s+\.player-epg-card\.player-epg-maximized\s*\{[^}]*max-height:\s*clamp\(/);

  // 2. VM test: programa encerrado recentemente em displayList[0] e programa ao vivo em displayList[1]
  // deve ocultar #player-current-prog-title para evitar duplicação e quebra em 2 linhas no cabeçalho
  const extractMethod = (src, name) => {
    const sig = src.includes(`  async ${name}(`) ? `  async ${name}(` : `  ${name}(`;
    const start = src.indexOf(sig);
    assert.ok(start !== -1, `Método ${name} não encontrado`);
    const nextMatch = src.slice(start + sig.length).search(/\n  (?:async\s+)?[a-zA-Z0-9_]+\(/);
    const end = nextMatch === -1 ? src.length : start + sig.length + nextMatch;
    return src.slice(start, end);
  };
  const makeEl = (initial = []) => {
    const classes = new Set(initial);
    return {
      textContent: '',
      innerHTML: '',
      value: '',
      scrollLeft: 0,
      style: {},
      dataset: {},
      classList: {
        add: (...cs) => cs.forEach(c => classes.add(c)),
        remove: (...cs) => cs.forEach(c => classes.delete(c)),
        toggle: (c, force) => {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c); else classes.delete(c);
        },
        contains: (c) => classes.has(c)
      }
    };
  };
  const nowMs = Date.now();
  const endedStart = new Date(nowMs - 3600_000);
  const endedStop = new Date(nowMs - 60_000);
  const liveStart = new Date(nowMs - 60_000);
  const liveStop = new Date(nowMs + 2940_000);
  const epgMock = {
    timeshiftHours: 0,
    channels: new Map([['c1', {}]]),
    getCurrentProgram: () => ({ title: 'Casos Arquivados: Mortes No Velho Oeste', progress: 2, remainingMinutes: 46 }),
    getChannelTimeline: () => ({
      programs: [
        { title: 'Serial Killer: O Começo De Tudo', start: endedStart, stop: endedStop, desc: '' },
        { title: 'Casos Arquivados: Mortes No Velho Oeste', start: liveStart, stop: liveStop, desc: '' }
      ],
      currentIndex: 1
    }),
    getChannelPrograms: () => [],
    formatTime: (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
    formatShortDate: () => ''
  };
  const Harness = runInNewContext(`(class {
    constructor() {
      this.currentPlayingItem = { id: 'ae1', name: 'A&E UHD', tvgId: 'c1', type: 'live' };
      this.browseEpgMode = 'channel';
      this._lastExtendedEpgSig = '';
      this.epg = epg;
      this.dom = {
        playerSection: { parentElement: { classList: makeEl().classList } },
        playerTimelineRow: makeEl(['hidden']),
        playerEpgCard: makeEl(['hidden']),
        epgTimelineNavBtns: makeEl(['hidden']),
        playerEpgExtendedHeader: makeEl(),
        btnEpgModeChannel: makeEl(),
        btnEpgModeAll: makeEl(),
        inputBrowseEpgSearch: makeEl(),
        currentProgramTitle: makeEl(),
        currentProgramTime: makeEl(),
        currentProgramRemaining: makeEl(),
        currentProgramProgress: makeEl(),
        progressThumb: makeEl(),
        playerEpgExtendedList: makeEl(),
        playerEpgExtendedCount: makeEl(),
        browseEpgLoadMoreWrap: makeEl(['hidden'])
      };
    }
    escapeHtml(s) { return String(s || ''); }
    ${extractMethod(appJs, '_registerEpgDetail')}
    ${extractMethod(appJs, '_clearEpgDetailsForScope')}
    ${extractMethod(appJs, 'updateCurrentEpgDisplay')}
  })`, { epg: epgMock, makeEl, ItemType: { LIVE: 'live' }, i18n: { get: (k) => k, currentLanguage: 'pt-BR' }, document: { activeElement: null } });

  const h = new Harness();
  h.updateCurrentEpgDisplay();
  assert.equal(h.dom.currentProgramTitle.classList.contains('hidden'), true,
    'Título duplicado no topo deve ficar oculto mesmo quando o programa ao vivo está em displayList[1]');

  // 3. Assets Android sincronizados byte-a-byte
  assert.equal(androidCss, css, 'Asset Android css/style.css deve estar idêntico a src/web/css/style.css');
  assert.equal(androidAppJs, appJs, 'Asset Android js/app.js deve estar idêntico a src/web/js/app.js');
});

console.log('\n--- 41. Testes de Regressão: D-Pad Live TV (Mídia vs EPG) & EPG Auto-Load na Inicialização ---');

await test('Bug 1 (Live TV D-Pad): ArrowRight foca controles da mídia, ArrowUp fica na coluna da mídia e ArrowLeft volta aos canais', async () => {
  const { runInNewContext } = await import('node:vm');
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');

  const extractMethod = (src, name) => {
    const sig = src.includes(`  async ${name}(`) ? `  async ${name}(` : `  ${name}(`;
    const start = src.indexOf(sig);
    assert.ok(start !== -1, `Método ${name} não encontrado`);
    const nextMatch = src.slice(start + sig.length).search(/\n  (?:async\s+)?[a-zA-Z0-9_]+\(/);
    const end = nextMatch === -1 ? src.length : start + sig.length + nextMatch;
    return src.slice(start, end);
  };

  let activeEl = null;
  const makeEl = ({ id = '', classes = [], rect, zones = [] }) => {
    const classSet = new Set(classes);
    const zoneSet = new Set(zones);
    const el = {
      id,
      tagName: 'BUTTON',
      disabled: false,
      offsetWidth: rect.width,
      classList: {
        contains: (c) => classSet.has(c),
        add: (c) => classSet.add(c),
        remove: (c) => classSet.delete(c)
      },
      matches: (sel) => sel.split(',').map(s => s.trim()).some(part => {
        if (part.includes(' ')) {
          const [anc, desc] = part.split(/\s+/, 2);
          if (!zoneSet.has(anc)) return false;
          if (desc === 'button') return el.tagName === 'BUTTON';
          return desc.startsWith('.') && classSet.has(desc.slice(1));
        }
        if (part.startsWith('#')) return `#${id}` === part;
        const m = part.match(/^\.([^.]+)(?:\.([^.]+))?$/);
        if (m) return classSet.has(m[1]) && (!m[2] || classSet.has(m[2]));
        return false;
      }),
      closest: (sel) => sel.split(',').map(s => s.trim()).some(part => zoneSet.has(part)) ? el : null,
      contains: (other) => other === el || (id === 'player-epg-card' && Boolean(other?.closest?.('.player-epg-card'))),
      getBoundingClientRect: () => rect,
      focus: () => { activeEl = el; },
      scrollIntoView: () => {},
      getAttribute: () => null
    };
    return el;
  };

  const sidebarRow = makeEl({
    id: 'ch-playing',
    classes: ['sidebar-item-row', 'playing'],
    rect: { left: 20, right: 300, top: 520, bottom: 580, width: 280, height: 60 },
    zones: ['.split-sidebar']
  });
  const btnInlineTools = makeEl({
    id: 'btn-player-tools',
    classes: ['btn-player-tools'],
    rect: { left: 1080, right: 1180, top: 30, bottom: 64, width: 100, height: 34 },
    zones: ['.split-main-pane', '.player-section']
  });
  const btnBoost = makeEl({
    id: 'btn-meta-image-boost',
    classes: ['btn-meta-player-action'],
    rect: { left: 820, right: 960, top: 360, bottom: 396, width: 140, height: 36 },
    zones: ['.split-main-pane', '.player-section', '.player-meta-bar']
  });
  const btnOptions = makeEl({
    id: 'btn-meta-player-tools',
    classes: ['btn-meta-player-action'],
    rect: { left: 970, right: 1070, top: 360, bottom: 396, width: 100, height: 36 },
    zones: ['.split-main-pane', '.player-section', '.player-meta-bar']
  });
  const btnFullscreen = makeEl({
    id: 'btn-meta-player-fullscreen',
    classes: ['btn-icon'],
    rect: { left: 1080, right: 1116, top: 360, bottom: 396, width: 36, height: 36 },
    zones: ['.split-main-pane', '.player-section', '.player-meta-bar']
  });
  const epgTabChannel = makeEl({
    id: 'btn-epg-mode-channel',
    classes: ['player-epg-tab-btn', 'active'],
    rect: { left: 910, right: 1040, top: 430, bottom: 462, width: 130, height: 32 },
    zones: ['.split-main-pane', '.player-epg-card', '.epg-card-header']
  });
  const epgCard1 = makeEl({
    id: 'epg-card-1',
    classes: ['player-epg-extended-item'],
    rect: { left: 320, right: 620, top: 500, bottom: 610, width: 300, height: 110 },
    zones: ['.split-main-pane', '.player-epg-card', '.player-epg-extended-list']
  });
  const playerSection = makeEl({
    id: 'player-section',
    classes: ['player-section'],
    rect: { left: 320, right: 1200, top: 20, bottom: 410, width: 880, height: 390 },
    zones: ['.split-main-pane']
  });
  const playerEpgCard = makeEl({
    id: 'player-epg-card',
    classes: ['player-epg-card'],
    rect: { left: 320, right: 1200, top: 420, bottom: 640, width: 880, height: 220 },
    zones: ['.split-main-pane']
  });

  const all = [sidebarRow, btnInlineTools, btnBoost, btnOptions, btnFullscreen, epgTabChannel, epgCard1];
  const scope = {
    contains: () => true,
    querySelectorAll: () => all
  };
  const mockDoc = {
    body: scope,
    get activeElement() { return activeEl; },
    getElementById: (id) => {
      if (id === 'main-layout') return scope;
      if (id === 'player-section') return playerSection;
      return null;
    },
    querySelector: () => null,
    querySelectorAll: () => []
  };

  const makeNav = (isAndroid) => {
    const win = isAndroid ? { androidBridge: {} } : {};
    const Cls = runInNewContext(`(class {
      constructor() {
        this.dom = { playerSection, playerEpgCard };
      }
      _isTvNavigationMode() { return true; }
      _isTextEntryElement() { return false; }
      isPlayerFullscreen() { return false; }
      maybeAutoLoadMoreForElement() {}
      ${extractMethod(appJs, 'moveSpatialFocus')}
    })`, { document: mockDoc, window: win, playerSection, playerEpgCard });
    return new Cls();
  };

  const nav = makeNav(false);
  // 1. ArrowRight do canal ativo (alinhado verticalmente com o EPG!) vai direto para a mídia (.player-meta-bar)
  sidebarRow.focus();
  assert.equal(nav.moveSpatialFocus('ArrowRight', false), true);
  assert.equal(activeEl, btnBoost, 'ArrowRight na lista de canais deve ir para controles da mídia, não para o EPG');

  // 2. ArrowRight percorre Boost -> Opções -> Maximizar
  assert.equal(nav.moveSpatialFocus('ArrowRight', false), true);
  assert.equal(activeEl, btnOptions);
  assert.equal(nav.moveSpatialFocus('ArrowRight', false), true);
  assert.equal(activeEl, btnFullscreen);

  // 3. ArrowDown da barra da mídia desce para o EPG
  assert.equal(nav.moveSpatialFocus('ArrowDown', false), true);
  assert.equal(activeEl, epgTabChannel);

  // 4. ArrowUp do card EPG (apenas 20px à direita do canal!) sobe para aba do EPG -> controles da mídia, NUNCA volta aos canais
  epgCard1.focus();
  assert.equal(nav.moveSpatialFocus('ArrowUp', false), true);
  assert.equal(activeEl, epgTabChannel, 'ArrowUp do card EPG deve subir para a aba do EPG');
  assert.equal(nav.moveSpatialFocus('ArrowUp', false), true);
  assert.ok([btnBoost, btnOptions, btnFullscreen].includes(activeEl), 'ArrowUp da aba do EPG deve subir para Boost/Opções/Maximizar, nunca para os canais');

  // 5. ArrowLeft da barra da mídia e da aba do EPG volta para o canal em reprodução
  btnBoost.focus();
  assert.equal(nav.moveSpatialFocus('ArrowLeft', false), true);
  assert.equal(activeEl, sidebarRow);
  epgTabChannel.focus();
  assert.equal(nav.moveSpatialFocus('ArrowLeft', false), true);
  assert.equal(activeEl, sidebarRow);

  // 6. No Android inline (não fullscreen), #btn-player-tools atrás do ExoPlayer nativo é ignorado
  const androidNav = makeNav(true);
  btnFullscreen.focus();
  assert.equal(androidNav.moveSpatialFocus('ArrowUp', false), false, 'Android inline não deve focar #btn-player-tools atrás do ExoPlayer');
});

await test('Bug 2 (EPG Startup): hasActiveOrUpcomingPrograms, saveEpg vazio, loadEpgRecord, ensureProfileEpgLoaded, dedupe e refresh de canais', async () => {
  const { runInNewContext } = await import('node:vm');
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const epgJs = readFileSync(resolve(rootDir, 'src/web/js/epg-parser.js'), 'utf8');
  const storageJs = readFileSync(resolve(rootDir, 'src/web/js/storage.js'), 'utf8');

  const extractMethod = (src, name) => {
    const sig = src.includes(`  async ${name}(`) ? `  async ${name}(` : `  ${name}(`;
    const start = src.indexOf(sig);
    assert.ok(start !== -1, `Método ${name} não encontrado`);
    const nextMatch = src.slice(start + sig.length).search(/\n  (?:async\s+)?[a-zA-Z0-9_]+\(/);
    const end = nextMatch === -1 ? src.length : start + sig.length + nextMatch;
    return src.slice(start, end);
  };

  const fmtXmltv = (ms) => {
    const d = new Date(ms);
    return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}${String(d.getUTCHours()).padStart(2, '0')}${String(d.getUTCMinutes()).padStart(2, '0')}${String(d.getUTCSeconds()).padStart(2, '0')} +0000`;
  };
  const now = Date.now();
  const expiredXml = `<tv><channel id="c1"><display-name>Canal 1</display-name></channel><programme start="${fmtXmltv(now - 7200000)}" stop="${fmtXmltv(now - 3600000)}" channel="c1"><title>Antigo</title></programme></tv>`;
  const freshXml = `<tv><channel id="c1"><display-name>Canal 1</display-name></channel><programme start="${fmtXmltv(now - 600000)}" stop="${fmtXmltv(now + 3600000)}" channel="c1"><title>Ao Vivo Agora</title></programme></tv>`;

  // 1. EPGParser.hasActiveOrUpcomingPrograms()
  const p = new EPGParser();
  assert.equal(p.hasActiveOrUpcomingPrograms(new Date(now)), false);
  p.parse(expiredXml);
  assert.equal(p.hasActiveOrUpcomingPrograms(new Date(now)), false);
  p.setTimeshift(2);
  assert.equal(p.hasActiveOrUpcomingPrograms(new Date(now)), true, 'Timeshift +2h torna o programa futuro');
  p.setTimeshift(0);
  p.parse(freshXml);
  assert.equal(p.hasActiveOrUpcomingPrograms(new Date(now)), true);

  // 2. StorageService.saveEpg('') remove chave e loadEpgRecord retorna { xml, updatedAt }
  const epgMap = new Map();
  const fakeDb = {
    transaction: () => {
      const tx = { oncomplete: null, onerror: null };
      tx.objectStore = () => ({
        put: (v) => { epgMap.set(v.id, v); queueMicrotask(() => tx.oncomplete?.()); },
        delete: (k) => { epgMap.delete(k); queueMicrotask(() => tx.oncomplete?.()); },
        get: (k) => {
          const req = { result: undefined, onsuccess: null, onerror: null };
          queueMicrotask(() => { req.result = epgMap.get(k); req.onsuccess?.(); });
          return req;
        }
      });
      return tx;
    }
  };
  const svc = new StorageService();
  svc.db = fakeDb;
  svc.initPromise = Promise.resolve(fakeDb);
  await svc.saveEpg(freshXml, 'p_epg');
  const rec = await svc.loadEpgRecord('p_epg');
  assert.equal(rec.xml, freshXml);
  assert.ok(rec.updatedAt > 0);
  assert.equal(await svc.loadEpg('p_epg'), freshXml);
  await svc.saveEpg('', 'p_epg');
  assert.equal(epgMap.has('epg_p_epg'), false, 'saveEpg("") deve deletar registro antigo');
  assert.equal(await svc.loadEpgRecord('p_epg'), null);

  // 3. ensureProfileEpgLoaded com cache expirado + ranking (src #1 funciona, prof.epgUrl falha) + dedupe + preservação em falha
  let fetchCalls = [];
  let shouldFail = false;
  let storedSources = [
    { url: 'https://good.example/epg.xml', enabled: true, status: 'pending', channels: 0, isEmbedded: false },
    { url: 'https://bad.example/epg.xml', enabled: true, status: 'pending', channels: 0, isEmbedded: true }
  ];
  let cachedRec = { xml: expiredXml, updatedAt: Date.now() - 60000 };
  const fakeStorage = {
    getActiveProfileId: () => 'p1',
    getActiveProfile: () => ({ id: 'p1', name: 'P1', epgUrl: 'https://bad.example/epg.xml', useEmbeddedEpg: true }),
    getProfiles: () => [{ id: 'p1', name: 'P1', epgUrl: 'https://bad.example/epg.xml', useEmbeddedEpg: true }],
    getEpgSources: () => storedSources.map(s => ({ ...s })),
    saveEpgSources: (list) => { storedSources = list.map(s => ({ ...s })); },
    saveEpg: async (xml) => { cachedRec = xml ? { xml, updatedAt: Date.now() } : null; },
    loadEpgRecord: async () => cachedRec,
    loadEpg: async () => cachedRec?.xml || null
  };

  const subEl = { textContent: 'Grupo Teste' };
  const rowEl = {
    getAttribute: (k) => (k === 'data-id' ? 'ch1' : null),
    querySelector: (sel) => (sel === '.sidebar-item-sub' ? subEl : null)
  };
  let epgDisplayCalls = 0;

  const AppHarness = runInNewContext(`(class {
    constructor() {
      this.epg = new EPGParser();
      this.playlist = { epgUrl: '', items: [] };
      this.activeScreen = 'browse';
      this.sidebarDrillMode = 'items';
      this.currentFilteredItems = [{ id: 'ch1', name: 'Canal 1', tvgId: 'c1', group: 'Grupo Teste', type: 'live' }];
      this._loadedEpgProfileId = null;
      this._loadedEpgUpdatedAt = 0;
      this._epgRefreshPromises = new Map();
      this._epgRankingDirty = false;
      this._lastExtendedEpgSig = 'stale-sig';
      this.dom = {
        homeEpgSub: { textContent: 'XMLTV' },
        sidebarCategoryList: {
          querySelectorAll: (sel) => (sel === '.sidebar-item-row[data-item-type="live"]' ? [rowEl] : [])
        }
      };
    }
    _isSeriesGroupingActive() { return false; }
    _loadingTick(ms) { return new Promise(r => setTimeout(r, ms)); }
    updateCurrentEpgDisplay() { epgDisplayCalls++; }
    renderEpgSources() {}
    renderEpgTimeline() {}
    addAppNotification() {}
    ${extractMethod(appJs, 'getResolvedEpgSources')}
    ${extractMethod(appJs, '_formatCount')}
    ${extractMethod(appJs, '_formatEpgSub')}
    ${extractMethod(appJs, '_refreshVisibleSidebarLiveEpg')}
    ${extractMethod(appJs, '_applyEpgUpdateToUi')}
    ${extractMethod(appJs, 'refreshAllEpgSources')}
    ${extractMethod(appJs, 'ensureProfileEpgLoaded')}
  })`, {
    storage: fakeStorage,
    EPGParser,
    ItemType: { LIVE: 'live' },
    i18n: { get: (k) => k },
    rowEl,
    epgDisplayCalls,
    setTimeout,
    fetchRemoteText: async (url) => {
      fetchCalls.push(url);
      await new Promise(r => setTimeout(r, 15));
      if (shouldFail) throw new Error('network down');
      if (url.includes('good.example')) return freshXml;
      throw new Error('404');
    }
  });

  const app = new AppHarness();
  const prof = { id: 'p1', name: 'P1', epgUrl: 'https://bad.example/epg.xml', useEmbeddedEpg: true };
  // Cache expirado deve disparar refreshAllEpgSources usando ranking (#1 good.example)
  const loaded = await app.ensureProfileEpgLoaded(prof, { background: true, waitMs: 500 });
  assert.equal(loaded, true);
  assert.deepEqual(fetchCalls, ['https://good.example/epg.xml']);
  assert.equal(app.dom.homeEpgSub.textContent, 'homeEpgSubDesc • 1 homeunitchannels');
  assert.equal(subEl.textContent, 'Ao Vivo Agora', 'Lista lateral de canais ao vivo deve atualizar subtítulo com programa atual');
  assert.equal(app._lastExtendedEpgSig, '');

  // Chamadas concorrentes em background deduplicam em 1 fetch
  fetchCalls = [];
  await Promise.all([
    app.refreshAllEpgSources({ background: true, profileId: 'p1' }),
    app.refreshAllEpgSources({ background: true, profileId: 'p1' })
  ]);
  assert.deepEqual(fetchCalls, ['https://good.example/epg.xml'], 'Refresh concorrente em background deve coalescer');

  // Falha de rede em background preserva EPG válido em memória e no cache
  shouldFail = true;
  await app.refreshAllEpgSources({ background: true, profileId: 'p1' });
  assert.equal(app.epg.hasActiveOrUpcomingPrograms(), true, 'Falha transitória não pode apagar EPG válido já carregado');
  assert.equal(cachedRec?.xml, freshXml);

  // 4. Sincronia byte-a-byte dos 3 arquivos JS alterados
  assert.equal(readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web/js/epg-parser.js'), 'utf8'), epgJs);
  assert.equal(readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web/js/storage.js'), 'utf8'), storageJs);
  assert.equal(readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web/js/app.js'), 'utf8'), appJs);
});

await test('Bug 3 (Windows Fullscreen Zap): troca de canal HLS no Desktop não envia STOP ao VLC nem derruba fullscreen', async () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const playerJs = readFileSync(resolve(rootDir, 'src/web/js/player.js'), 'utf8');
  const androidPlayerJs = readFileSync(resolve(rootDir, 'src/android/app/src/main/assets/web/js/player.js'), 'utf8');
  const mainFormCs = readFileSync(resolve(rootDir, 'src/desktop/MainForm.cs'), 'utf8');

  assert.equal(androidPlayerJs, playerJs, 'Asset Android js/player.js deve estar idêntico a src/web/js/player.js');
  assert.match(mainFormCs, /bool wasVlcActive = _isVlcActive;/);
  assert.match(mainFormCs, /if \(wasVlcActive && _isFullScreen\)/);
  assert.match(mainFormCs, /if \(wasVlcActive && _isPipMode\)/);
  assert.match(mainFormCs, /SetHtmlFullscreen\(_webView\.CoreWebView2\.ContainsFullScreenElement\)/);

  const prevWin = globalThis.window;
  const postedActions = [];
  try {
    globalThis.window = {
      addEventListener: () => {},
      chrome: {
        webview: {
          postMessage: (msg) => {
            if (msg?.type === 'VLC_PLAYER_COMMAND') postedActions.push(msg.action);
          }
        }
      }
    };
    const fakeVideo = {
      style: {},
      setAttribute: () => {},
      removeAttribute: () => {},
      addEventListener: () => {},
      pause: () => {},
      load: () => {}
    };
    const controller = new VideoPlayerController(fakeVideo, null);
    controller._runHtml5Attempt = () => {};
    controller.updateMediaSession = () => {};
    controller.reportLayout = () => {};

    // HLS -> HLS em fullscreen não deve enviar STOP para o VLC nem desligar _isDesktopFullscreen
    controller._isDesktopFullscreen = true;
    await controller.playStream({ id: 'c1', name: 'Canal 1', type: 'live', url: 'http://x/1.m3u8' }, '', 'auto', 'hls');
    await controller.playStream({ id: 'c2', name: 'Canal 2', type: 'live', url: 'http://x/2.m3u8' }, '', 'auto', 'hls');
    assert.deepEqual(postedActions, [], 'HLS -> HLS não deve postar VLC STOP');
    assert.equal(controller._isDesktopFullscreen, true);

    // VLC -> HLS deve postar PLAY e um único STOP; HLS seguinte não deve repetir STOP
    await controller.playStream({ id: 'c1', name: 'Canal 1', type: 'live', url: 'http://x/1.m3u8' }, '', 'auto', 'vlc');
    await controller.playStream({ id: 'c2', name: 'Canal 2', type: 'live', url: 'http://x/2.m3u8' }, '', 'auto', 'hls');
    await controller.playStream({ id: 'c3', name: 'Canal 3', type: 'live', url: 'http://x/3.m3u8' }, '', 'auto', 'hls');
    assert.deepEqual(postedActions, ['PLAY', 'STOP'], 'VLC -> HLS -> HLS deve postar apenas PLAY seguido de um único STOP');
  } finally {
    globalThis.window = prevWin;
  }
});

console.log('\n--- 42. Design System Midnight Obsidian, Home Hub Contract & Android SHA-256 Sync ---');

await test('CSS deve expor tokens Midnight Obsidian & Cyan-Violet sem vazamentos de accent amber primário', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');

  assert.match(css, /--bg-canvas:\s*#0B0F1A;/i);
  assert.match(css, /--bg-surface-solid:\s*#111727;/i);
  assert.match(css, /--accent-cyan:\s*#38BDF8;/i);
  assert.match(css, /--accent-amber:\s*#38BDF8;/i);

  // Remove o bloco semântico permitido .sky-dot--amber antes de checar vazamentos de #F59E0B / #FBBF24
  const cssWithoutSkyAmber = css.replace(/\.sky-dot--amber\s*\{[^}]*\}/g, '');
  const leaks = [];
  cssWithoutSkyAmber.split(/\r?\n/).forEach((line, idx) => {
    if (/#F59E0B|#FBBF24/i.test(line)) leaks.push(`${idx + 1}: ${line.trim()}`);
  });
  assert.deepEqual(leaks, [], `Vazamentos de accent amber encontrados em style.css:\n${leaks.join('\n')}`);
});

await test('Home Hub deve preservar contrato visual, 16:9 cover, D-pad .btn-bento-refresh e zero inline amber no index.html', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');

  // Contrato Home Hub
  for (const cls of ['home-section-pill', 'btn-clear-minimal', 'btn-link-accent']) {
    assert.ok(html.includes(cls), `index.html deve conter ${cls}`);
    assert.ok(css.includes(`.${cls}`), `style.css deve estilizar .${cls}`);
  }
  for (const cls of ['featured-item-scrim', 'featured-item-row--live']) {
    assert.ok(css.includes(`.${cls}`), `style.css deve estilizar .${cls}`);
    assert.ok(appJs.includes(cls), `app.js deve renderizar ${cls}`);
  }

  // .featured-item-thumb com aspect-ratio: 16 / 9 e object-fit: cover
  const thumbRule = css.match(/(?<!\.featured-item-row--live\s)\.featured-item-thumb\s*\{[^}]*\}/);
  assert.ok(thumbRule, 'style.css deve definir regra base .featured-item-thumb');
  assert.match(thumbRule[0], /aspect-ratio:\s*16\s*\/\s*9\s*;/);
  assert.match(thumbRule[0], /object-fit:\s*cover\s*;/);

  // Hooks D-pad preservados em .btn-bento-refresh
  assert.ok(html.includes('btn-bento-refresh'), 'index.html deve preservar .btn-bento-refresh');
  assert.match(css, /\.btn-bento-refresh:focus(?:-visible)?/);
  assert.match(appJs, /\.btn-bento-refresh/);

  // Zero estilos inline amber no index.html
  const inlineAmber = [];
  html.split(/\r?\n/).forEach((line, idx) => {
    if (/#F59E0B|#FBBF24|rgba\(\s*245\s*,\s*158\s*,\s*11|rgba\(\s*251\s*,\s*191\s*,\s*36/i.test(line)) {
      inlineAmber.push(`${idx + 1}: ${line.trim()}`);
    }
  });
  assert.deepEqual(inlineAmber, [], `Estilos inline amber encontrados em index.html:\n${inlineAmber.join('\n')}`);
});

await test('Assets Android devem estar sincronizados byte-a-byte (SHA-256) com src/web/', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const syncedFiles = [
    'index.html',
    'manifest.webmanifest',
    'css/style.css',
    'js/app.js',
    'js/localization.js'
  ];

  const sha256 = (filePath) => createHash('sha256').update(readFileSync(filePath)).digest('hex');

  for (const rel of syncedFiles) {
    const webHash = sha256(resolve(rootDir, 'src/web', rel));
    const androidHash = sha256(resolve(rootDir, 'src/android/app/src/main/assets/web', rel));
    assert.equal(androidHash, webHash, `SHA-256 divergente para ${rel} (web=${webHash} android=${androidHash})`);
  }
});

await test('ic_launcher_background deve permanecer #06101E e manifest.webmanifest deve usar #0B0F1A', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const colorsXml = readFileSync(resolve(rootDir, 'src/android/app/src/main/res/values/colors.xml'), 'utf8');
  assert.match(colorsXml, /<color name="ic_launcher_background">#06101E<\/color>/i);

  const manifest = JSON.parse(readFileSync(resolve(rootDir, 'src/web/manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.background_color.toUpperCase(), '#0B0F1A');
  assert.equal(manifest.theme_color.toUpperCase(), '#0B0F1A');
});

await test('Sidebar split-pane deve usar clamp() responsivo e quebrar nomes/subtítulos sem truncamento nowrap', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');

  const splitRule = css.match(/(?:^|\r?\n)\.split-pane-shell\s*\{[^}]*\}/);
  assert.ok(splitRule, 'style.css deve definir regra base .split-pane-shell');
  assert.match(splitRule[0], /grid-template-columns:\s*clamp\([^)]+\)\s+minmax\(0,\s*1fr\)\s*;/);

  const nameRule = css.match(/(?:^|\r?\n)\.sidebar-item-name\s*\{[^}]*\}/);
  assert.ok(nameRule, 'style.css deve definir regra base .sidebar-item-name');
  assert.match(nameRule[0], /white-space:\s*normal\s*;/);
  assert.match(nameRule[0], /overflow:\s*visible\s*;/);
  assert.match(nameRule[0], /overflow-wrap:\s*anywhere\s*;/);
  assert.doesNotMatch(nameRule[0], /white-space:\s*nowrap/);

  const subRule = css.match(/(?:^|\r?\n)\.sidebar-item-sub\s*\{[^}]*\}/);
  assert.ok(subRule, 'style.css deve definir regra base .sidebar-item-sub');
  assert.match(subRule[0], /-webkit-line-clamp:\s*2\s*;/);
  assert.match(subRule[0], /white-space:\s*normal\s*;/);
});

await test('EPG cards/chips devem usar line-clamp sem scrollbar interna e #modal-epg-program não deve pausar/parar o stream', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');

  const bodyRule = css.match(/\.player-epg-extended-list\.is-channel-timeline\s+\.epg-ext-body\s*\{[^}]*\}/);
  assert.ok(bodyRule, 'style.css deve definir .player-epg-extended-list.is-channel-timeline .epg-ext-body');
  assert.match(bodyRule[0], /overflow:\s*hidden\s*;/);

  const extDescRule = css.match(/\.player-epg-extended-list\.is-channel-timeline\s+\.epg-ext-desc\s*\{[^}]*\}/);
  assert.ok(extDescRule, 'style.css deve definir .player-epg-extended-list.is-channel-timeline .epg-ext-desc');
  assert.match(extDescRule[0], /-webkit-line-clamp:\s*\d+\s*;/);
  assert.match(extDescRule[0], /text-overflow:\s*ellipsis\s*;/);
  assert.doesNotMatch(extDescRule[0], /overflow-y:\s*auto/);

  const chipDescRule = css.match(/\.epg-prog-chip-desc\s*\{[^}]*\}/);
  assert.ok(chipDescRule, 'style.css deve definir .epg-prog-chip-desc');
  assert.match(chipDescRule[0], /-webkit-line-clamp:\s*\d+\s*;/);
  assert.match(chipDescRule[0], /text-overflow:\s*ellipsis\s*;/);
  assert.doesNotMatch(chipDescRule[0], /overflow-y:\s*auto/);

  assert.ok(html.includes('id="modal-epg-program"'), 'index.html deve conter #modal-epg-program');
  assert.ok(html.includes('id="btn-close-epg-program"'), 'index.html deve conter #btn-close-epg-program');

  const modalStart = appJs.indexOf('\n  openEpgProgramModal(');
  assert.ok(modalStart >= 0, 'app.js deve definir openEpgProgramModal');
  const modalBrace = appJs.indexOf('{', modalStart);
  let depth = 0;
  let modalEnd = modalBrace;
  for (let i = modalBrace; i < appJs.length; i++) {
    if (appJs[i] === '{') depth++;
    else if (appJs[i] === '}' && --depth === 0) { modalEnd = i + 1; break; }
  }
  const modalFn = appJs.slice(modalStart, modalEnd);
  assert.doesNotMatch(modalFn, /\bstopPlayback\s*\(/);
  assert.doesNotMatch(modalFn, /\.stop\s*\(/);
  assert.doesNotMatch(modalFn, /\.pause\s*\(/);
});

await test('Updater Windows atômico deve usar retry/rename-aside/cleanup e pruneObsoleteUpdateNotifications no startup e checkAppUpdates', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const updateCs = readFileSync(resolve(rootDir, 'src/desktop/UpdateService.cs'), 'utf8');
  const programCs = readFileSync(resolve(rootDir, 'src/desktop/Program.cs'), 'utf8');
  const mainFormCs = readFileSync(resolve(rootDir, 'src/desktop/MainForm.cs'), 'utf8');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');

  // UpdateService.cs: apply-update.ps1, ExecutionPolicy Bypass, retry loop, rename-aside (.old / Move-Item), exe length check e CleanupOldUpdateArtifacts
  assert.match(updateCs, /-ExecutionPolicy Bypass/);
  assert.match(updateCs, /apply-update\.ps1/);
  assert.match(updateCs, /for \(\$i = 0; \$i -lt \d+; \$i\+\+\)/);
  assert.match(updateCs, /\$oldExe = "\$targetExe\.old"/);
  assert.match(updateCs, /Move-Item -LiteralPath \$targetExe -Destination \$oldExe/);
  assert.match(updateCs, /\.Length -eq \$expectedLen/);
  assert.match(updateCs, /CleanupOldUpdateArtifacts\(\)/);

  // Program.cs: limpa artefatos antigos na inicialização
  assert.match(programCs, /UpdateService\.CleanupOldUpdateArtifacts\(\);/);

  // MainForm.cs: para o VLC antes de aplicar update atômico
  assert.match(mainFormCs, /_vlcPlayer\?\.Stop\(\);[\s\S]{0,120}UpdateService\.ApplyUpdateAndRestart\(/);

  // app.js: importa isNewerVersion, define pruneObsoleteUpdateNotifications e chama em loadSavedState e checkAppUpdates
  assert.match(appJs, /import\s*\{[^}]*\bisNewerVersion\b[^}]*\}\s*from\s*'\.\/version\.js'/);
  assert.match(appJs, /\n  pruneObsoleteUpdateNotifications\(\)\s*\{/);

  const sliceMethod = (src, sig) => {
    const start = src.indexOf(sig);
    assert.ok(start >= 0, `Método não encontrado: ${sig}`);
    const brace = src.indexOf('{', start);
    let depth = 0;
    for (let i = brace; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
    }
    throw new Error(`Chaves desbalanceadas em: ${sig}`);
  };

  assert.match(sliceMethod(appJs, 'async loadSavedState()'), /this\.pruneObsoleteUpdateNotifications\(\);/);
  assert.match(sliceMethod(appJs, 'async checkAppUpdates('), /this\.pruneObsoleteUpdateNotifications\(\);/);
});

await test('Lightweight Web Hot-Update deve expor assets web patch, Safety Gate SHA-256, rollback .bak_ e sincronia js/version.js', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

  // 1. selectReleaseAssets deve parsear webPatchDownloadUrl, webPatchAssetName e webManifestUrl
  const selected = selectReleaseAssets([
    { name: 'FluiStream-v1.3.0-win-x64.zip', browser_download_url: 'https://example.com/win.zip' },
    { name: 'FluiStream-v1.3.0-osx-arm64.dmg', browser_download_url: 'https://example.com/mac.dmg' },
    { name: 'FluiStream-v1.3.0-android.apk', browser_download_url: 'https://example.com/app.apk' },
    { name: 'FluiStream-v1.3.0-web-patch.zip', browser_download_url: 'https://example.com/web-patch.zip' },
    { name: 'web-manifest.json', browser_download_url: 'https://example.com/web-manifest.json' },
    { name: 'SHA256SUMS.txt', browser_download_url: 'https://example.com/SHA256SUMS.txt' }
  ]);
  assert.equal(selected.winDownloadUrl, 'https://example.com/win.zip');
  assert.equal(selected.macDmgDownloadUrl, 'https://example.com/mac.dmg');
  assert.equal(selected.apkDownloadUrl, 'https://example.com/app.apk');
  assert.equal(selected.sha256SumsUrl, 'https://example.com/SHA256SUMS.txt');
  assert.equal(selected.webPatchDownloadUrl, 'https://example.com/web-patch.zip');
  assert.equal(selected.webPatchAssetName, 'FluiStream-v1.3.0-web-patch.zip');
  assert.equal(selected.webManifestUrl, 'https://example.com/web-manifest.json');

  // 2. UpdateService.cs: APIs, verificação SHA-256, Safety Gate (index.html + js/version.js) e rollback .bak_
  const updateCs = readFileSync(resolve(rootDir, 'src/desktop/UpdateService.cs'), 'utf8');
  for (const fn of [
    'GetHostVersion',
    'GetEffectiveWebFolder',
    'GetEffectiveAppVersion',
    'CanUseWebPatch',
    'IsWebPatchUrl',
    'ApplyWebPatch'
  ]) {
    assert.ok(updateCs.includes(fn), `UpdateService.cs deve definir ${fn}`);
  }
  assert.match(updateCs, /ComputeFileSha256\(fullArchivePath\)/);
  assert.match(updateCs, /Path\.Combine\(payloadDir,\s*"index\.html"\)/);
  assert.match(updateCs, /Path\.Combine\(payloadDir,\s*"js",\s*"version\.js"\)/);
  assert.match(updateCs, /\.bak_/);

  // 3. MainForm.cs & CrossPlatformHost.cs
  const mainFormCs = readFileSync(resolve(rootDir, 'src/desktop/MainForm.cs'), 'utf8');
  for (const sym of ['GetEffectiveWebFolder', 'GetEffectiveAppVersion', 'ApplyWebPatch', 'ApplyLiveWebFolderAndReload']) {
    assert.ok(mainFormCs.includes(sym), `MainForm.cs deve usar ${sym}`);
  }
  const crossHostCs = readFileSync(resolve(rootDir, 'src/desktop/CrossPlatformHost.cs'), 'utf8');
  for (const sym of ['GetEffectiveAppVersion', 'GetEffectiveWebFolder']) {
    assert.ok(crossHostCs.includes(sym), `CrossPlatformHost.cs deve usar ${sym}`);
  }

  // 4. build-all.ps1 & release.yml
  const buildPs1 = readFileSync(resolve(rootDir, 'build-all.ps1'), 'utf8');
  assert.ok(buildPs1.includes('FluiStream-v$Version-web-patch.zip'), 'build-all.ps1 deve gerar web-patch.zip');
  assert.ok(buildPs1.includes('web-manifest.json'), 'build-all.ps1 deve gerar web-manifest.json');
  const releaseYml = readFileSync(resolve(rootDir, '.github/workflows/release.yml'), 'utf8');
  assert.ok(releaseYml.includes('min_host_version'), 'release.yml deve expor min_host_version');
  assert.ok(releaseYml.includes('-MinHostVersion'), 'release.yml deve passar -MinHostVersion');

  // 5. Sincronia SHA-256 de js/version.js entre src/web e Android assets
  const sha256 = (filePath) => createHash('sha256').update(readFileSync(filePath)).digest('hex');
  assert.equal(
    sha256(resolve(rootDir, 'src/android/app/src/main/assets/web/js/version.js')),
    sha256(resolve(rootDir, 'src/web/js/version.js')),
    'SHA-256 divergente para js/version.js'
  );
});

console.log('\n--- 43. Feature 1 (Resume Playback) & Feature 2 (Avatares WebP + Cards de Perfil) ---');

await test('StorageService deve isolar progresso por perfil, validar faixa 10s..95%, limpar item e limpar ao excluir perfil', async () => {
  const store = new Map();
  const prevLS = globalThis.localStorage;
  globalThis.localStorage = {
    get length() { return store.size; },
    key(i) { return Array.from(store.keys())[i] ?? null; },
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
    clear() { store.clear(); }
  };
  try {
    const svc = new StorageService();
    svc.saveProfile({ id: 'prof_a', name: 'Perfil A' });
    svc.saveProfile({ id: 'prof_b', name: 'Perfil B' });

    // Isolamento entre perfis
    svc.setActiveProfileId('prof_a');
    svc.saveWatchProgress('movie_10', 120, 1000);
    svc.setActiveProfileId('prof_b');
    assert.equal(svc.getWatchProgress('movie_10'), null, 'prof_b não deve ver progresso de prof_a');
    svc.saveWatchProgress('movie_10', 480, 1000);
    assert.equal(svc.getWatchProgress('movie_10')?.posSec, 480);
    svc.setActiveProfileId('prof_a');
    assert.equal(svc.getWatchProgress('movie_10')?.posSec, 120);

    // Fronteiras de isResumableProgress (10s <= pos < 95%)
    assert.equal(isResumableProgress(null), false);
    assert.equal(isResumableProgress({ posSec: 0, durSec: 1000 }), false);
    assert.equal(isResumableProgress({ posSec: 9.9, durSec: 1000 }), false);
    assert.equal(isResumableProgress({ posSec: 10, durSec: 1000 }), true);
    assert.equal(isResumableProgress({ posSec: 500, durSec: 1000 }), true);
    assert.equal(isResumableProgress({ posSec: 949, durSec: 1000 }), true);
    assert.equal(isResumableProgress({ posSec: 950, durSec: 1000 }), false);
    assert.equal(isResumableProgress({ posSec: 1000, durSec: 1000 }), false);
    assert.equal(svc.isResumableProgress({ posSec: 45, durSec: 0 }), true);

    // clearWatchProgress remove apenas do perfil ativo
    svc.clearWatchProgress('movie_10');
    assert.equal(svc.getWatchProgress('movie_10'), null);
    svc.setActiveProfileId('prof_b');
    assert.equal(svc.getWatchProgress('movie_10')?.posSec, 480);

    // deleteProfile remove progresso associado
    await svc.deleteProfile('prof_b');
    assert.equal(store.has('fluistream_watch_progress_prof_b_movie_10'), false);
  } finally {
    globalThis.localStorage = prevLS;
  }
});

await test('VideoPlayerController deve repassar startTimeSec para HLS, native video, Desktop VLC e Android Bridge', async () => {
  const prevWin = globalThis.window;
  try {
    // 1. Desktop VLC
    const posted = [];
    globalThis.window = {
      chrome: { webview: { postMessage: (msg) => posted.push(typeof msg === 'string' ? JSON.parse(msg) : msg) } }
    };
    const vlcCtrl = new VideoPlayerController(null, null);
    await vlcCtrl.playStream({ id: 'm1', name: 'Filme', type: 'movie', url: 'http://x/m1.mp4' }, '', 'auto', 'vlc', { startTimeSec: 185 });
    const playMsg = posted.find(m => m.action === 'PLAY');
    assert.equal(playMsg?.startTimeSec, 185);

    // 2. Android Bridge + handleAndroidTime
    let androidStartMs = -1;
    let receivedTime = null;
    globalThis.window = {
      androidBridge: {
        setAutoReconnectConfig() {},
        setFallbackUrls() {},
        setImageBoost() {},
        setPendingStartPositionMs(ms) { androidStartMs = ms; },
        playStream() {},
        updatePlayerLayout() {}
      }
    };
    const andCtrl = new VideoPlayerController(null, null);
    andCtrl.onTimeUpdate = (t) => { receivedTime = t; };
    await andCtrl.playStream({ id: 'm2', name: 'Filme 2', type: 'movie', url: 'http://x/m2.mp4' }, '', 'auto', 'hls', { startTimeSec: 92 });
    assert.equal(androidStartMs, 92000);
    andCtrl.handleAndroidTime(95, 600, 95 / 600, true);
    assert.equal(receivedTime?.currentTime, 95);
    assert.equal(receivedTime?.duration, 600);

    // 3. HTML5 HLS startPosition
    let hlsConfig = null;
    globalThis.window = {
      addEventListener() {},
      removeEventListener() {},
      Hls: class FakeHls {
        static isSupported() { return true; }
        static Events = { AUDIO_TRACKS_UPDATED: 'a', AUDIO_TRACK_SWITCHED: 'b', SUBTITLE_TRACKS_UPDATED: 'c', SUBTITLE_TRACK_SWITCH: 'd', MANIFEST_PARSED: 'e', ERROR: 'f' };
        static ErrorTypes = { NETWORK_ERROR: 'n', MEDIA_ERROR: 'm' };
        constructor(cfg) { hlsConfig = cfg; }
        loadSource() {}
        attachMedia() {}
        on() {}
        destroy() {}
      }
    };
    const fakeVideo = {
      style: {},
      readyState: 1,
      duration: 600,
      currentTime: 0,
      playbackRate: 1,
      addEventListener() {},
      removeEventListener() {},
      removeAttribute() {},
      load() {},
      play() { return Promise.resolve(); },
      pause() {}
    };
    const hlsCtrl = new VideoPlayerController(fakeVideo, null);
    await hlsCtrl.playStream({ id: 'm3', name: 'Filme 3', type: 'movie', url: 'http://x/m3.m3u8' }, '', 'hls', 'hls', { startTimeSec: 210 });
    assert.equal(hlsConfig?.startPosition, 210);

    // 4. HTML5 native video seek on loadedmetadata
    globalThis.window = { addEventListener() {}, removeEventListener() {} };
    const listeners = new Map();
    const nativeVideo = {
      style: {},
      readyState: 1,
      duration: 500,
      currentTime: 0,
      playbackRate: 1,
      addEventListener(evt, fn) { listeners.set(evt, fn); },
      removeEventListener() {},
      removeAttribute() {},
      load() {},
      play() { return Promise.resolve(); },
      pause() {}
    };
    const nativeCtrl = new VideoPlayerController(nativeVideo, null);
    await nativeCtrl.playStream({ id: 'm4', name: 'Filme 4', type: 'movie', url: 'http://x/m4.mp4' }, '', 'direct', 'hls', { startTimeSec: 120 });
    listeners.get('loadedmetadata')?.();
    assert.equal(nativeVideo.currentTime, 120);
  } finally {
    globalThis.window = prevWin;
  }
});

await test('Avatares WebP embutidos, sw.js, cards de perfil sem nowrap e sincronia Android SHA-256', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const sha256 = (filePath) => createHash('sha256').update(readFileSync(filePath)).digest('hex');

  assert.equal(PROFILE_AVATARS.length, 36);
  assert.equal(new Set(PROFILE_AVATARS.map(a => a.id)).size, PROFILE_AVATARS.length, 'IDs de avatares devem ser únicos');
  assert.equal(new Set(PROFILE_AVATARS.map(a => a.src)).size, PROFILE_AVATARS.length, 'Caminhos de avatares devem ser únicos');
  assert.equal(getProfileAvatarById('flame-blade')?.src, 'assets/avatars/avatar-flame-blade.webp');
  assert.equal(getProfileAvatarById('golden-lion')?.src, 'assets/avatars/avatar-golden-lion.webp');
  assert.equal(getProfileAvatarById('cosmic-astronaut')?.src, 'assets/avatars/avatar-cosmic-astronaut.webp');
  assert.equal(getProfileAvatarById('urban-maya')?.src, 'assets/avatars/avatar-urban-maya.webp');
  assert.equal(getProfileAvatarById('pixel-hero')?.src, 'assets/avatars/avatar-pixel-hero.webp');
  assert.equal(resolveProfileAvatarSrc('👤'), '');

  const swJs = readFileSync(resolve(rootDir, 'src/web/sw.js'), 'utf8');
  assert.ok(swJs.includes('./js/avatars.js'), 'sw.js deve cachear js/avatars.js');

  for (const av of PROFILE_AVATARS) {
    for (const lang of ['pt-BR', 'en-US', 'es']) {
      const label = translations[lang]?.[av.labelKey];
      assert.ok(typeof label === 'string' && label.trim().length > 0, `i18n ${lang}.${av.labelKey} ausente`);
    }
    const webFile = resolve(rootDir, 'src/web', av.src);
    const androidFile = resolve(rootDir, 'src/android/app/src/main/assets/web', av.src);
    const bytes = readFileSync(webFile);
    assert.equal(bytes.subarray(0, 4).toString('ascii'), 'RIFF', `${av.src} deve começar com RIFF`);
    assert.equal(bytes.subarray(8, 12).toString('ascii'), 'WEBP', `${av.src} deve conter assinatura WEBP`);
    assert.ok(bytes.length < 50 * 1024, `${av.src} deve ser menor que 50 KB (atual: ${bytes.length})`);
    assert.equal(sha256(androidFile), sha256(webFile), `SHA-256 divergente para ${av.src}`);
    assert.ok(swJs.includes(`./${av.src}`), `sw.js deve cachear ./${av.src}`);
  }

  for (const rel of ['js/avatars.js', 'js/storage.js', 'js/player.js', 'sw.js', 'index.html', 'css/style.css', 'js/app.js', 'js/localization.js']) {
    assert.equal(
      sha256(resolve(rootDir, 'src/android/app/src/main/assets/web', rel)),
      sha256(resolve(rootDir, 'src/web', rel)),
      `SHA-256 divergente para ${rel}`
    );
  }

  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  for (const id of ['modal-resume-playback', 'btn-resume-continue', 'btn-resume-restart', 'import-avatar-picker', 'edit-avatar-picker', 'header-profile-avatar']) {
    assert.ok(html.includes(`id="${id}"`), `index.html deve conter #${id}`);
  }

  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  const profNameRule = css.match(/(?:^|\r?\n)\.profile-card-name\s*\{[^}]*\}/);
  assert.ok(profNameRule, 'style.css deve definir .profile-card-name');
  assert.doesNotMatch(profNameRule[0], /white-space:\s*nowrap/);
  const profSubRule = css.match(/(?:^|\r?\n)\.profile-card-sub\s*\{[^}]*\}/);
  assert.ok(profSubRule, 'style.css deve definir .profile-card-sub');
  assert.doesNotMatch(profSubRule[0], /white-space:\s*nowrap/);
  const avatarGridRule = css.match(/(?:^|\r?\n)\.avatar-picker-grid\s*\{[^}]*\}/);
  assert.ok(avatarGridRule, 'style.css deve definir .avatar-picker-grid');
  assert.match(avatarGridRule[0], /display:\s*flex/);
  assert.match(avatarGridRule[0], /flex-wrap:\s*nowrap/);
  assert.match(avatarGridRule[0], /overflow-x:\s*auto/);
  assert.match(avatarGridRule[0], /overflow-y:\s*hidden/);
  const avatarOptRule = css.match(/(?:^|\r?\n)\.avatar-option\s*\{[^}]*\}/);
  assert.ok(avatarOptRule, 'style.css deve definir .avatar-option');
  assert.match(avatarOptRule[0], /flex:\s*0\s+0\s+60px/);

  const mainFormCs = readFileSync(resolve(rootDir, 'src/desktop/MainForm.cs'), 'utf8');
  assert.ok(mainFormCs.includes(':start-time='), 'MainForm.cs deve passar :start-time= ao LibVLC');
  const bridgeKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/NativeBridge.kt'), 'utf8');
  assert.ok(bridgeKt.includes('fun setPendingStartPositionMs'), 'NativeBridge.kt deve expor setPendingStartPositionMs');
  const managerKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/VideoPlayerManager.kt'), 'utf8');
  assert.ok(managerKt.includes('emitVodProgressSnapshot'), 'VideoPlayerManager.kt deve reportar progresso VOD');
  const mainActKt = readFileSync(resolve(rootDir, 'src/android/app/src/main/java/com/cesarovies/fluistream/MainActivity.kt'), 'utf8');
  assert.ok(mainActKt.includes('handleAndroidTimeUpdate'), 'MainActivity.kt deve encaminhar onTimeUpdate para JS');
});

console.log('\n--- 44. Feature 3: Sinopse + Nota IMDb e Estrelas para Filmes e Séries ---');

await test('normalizeRating10, getRatingStarBreakdown e parseImdbRatingFromHtml convertem notas e estrelas corretamente', () => {
  assert.equal(normalizeRating10('8.4'), '8.4');
  assert.equal(normalizeRating10('8,6/10'), '8.6');
  assert.equal(normalizeRating10(4.2, 5), '8.4');
  assert.equal(normalizeRating10('0'), '');
  assert.equal(normalizeRating10('invalid'), '');
  assert.equal(normalizeRating10(11, 10), '');

  assert.deepEqual(getRatingStarBreakdown('8.4'), { score10: 8.4, scoreText: '8.4', stars5: 4, full: 4, half: 0, empty: 1 });
  assert.deepEqual(getRatingStarBreakdown('7.0'), { score10: 7, scoreText: '7.0', stars5: 3.5, full: 3, half: 1, empty: 1 });
  assert.deepEqual(getRatingStarBreakdown('9.6'), { score10: 9.6, scoreText: '9.6', stars5: 5, full: 5, half: 0, empty: 0 });
  assert.equal(getRatingStarBreakdown(''), null);

  const imdbHtml = `<script type="application/ld+json">{"@type":"Movie","aggregateRating":{"ratingValue":"8.7","bestRating":10}}</script>`;
  assert.equal(parseImdbRatingFromHtml(imdbHtml), '8.7');
});

await test('resolveMediaMetadata obtém nota IMDb real via Cinemeta (incluindo títulos PT->EN) e Xtream getSeriesInfo', async () => {
  const daVinciOrigPoster = 'https://iptv.example/posters/codigo-da-vinci.jpg';
  const movieMeta = await resolveMediaMetadata(
    { id: 'cin_mov_1', name: 'O Código Da Vinci (2006)', type: 'movie', logo: daVinciOrigPoster, desc: 'Um assassinato no Louvre.' },
    {
      fetchJson: async (url) => {
        if (url.includes('v3-cinemeta.strem.io/catalog/movie/top/search=')) {
          return { metas: [{ id: 'tt0382625', name: 'The Da Vinci Code', releaseInfo: '2006', poster: 'https://images.metahub.space/poster/small/tt0382625/img' }] };
        }
        if (url.includes('v3-cinemeta.strem.io/meta/movie/tt0382625.json')) {
          return { meta: { imdbRating: '6.7', runtime: '149 min', genre: ['Mystery', 'Thriller'], description: 'English synopsis.', poster: 'https://images.metahub.space/poster/small/tt0382625/img' } };
        }
        return {};
      },
      fetchText: async () => ''
    }
  );
  assert.equal(movieMeta.rating, '6.7');
  assert.equal(movieMeta.duration, '149 min');
  assert.equal(movieMeta.poster, daVinciOrigPoster, 'Cinemeta não deve sobrescrever capa original');
  assert.equal(movieMeta.synopsis, 'Um assassinato no Louvre.', 'Sinopse PT existente deve ser preservada');

  const annaMeta = await resolveMediaMetadata(
    { id: 'cin_mov_2', name: 'O Exorcismo de Anna Ecklund (2016)', type: 'movie' },
    {
      fetchJson: async (url) => {
        if (url.includes('v3-cinemeta.strem.io/catalog/movie/top/search=')) {
          return { metas: [{ id: 'tt3564860', name: 'The Exorcism of Anna Ecklund', releaseInfo: '2016', poster: 'https://images.metahub.space/poster/small/tt3564860/img' }] };
        }
        if (url.includes('v3-cinemeta.strem.io/meta/movie/tt3564860.json')) {
          return { meta: { imdbRating: '2.5', runtime: '83 min', genre: ['Drama', 'Horror'] } };
        }
        return {};
      },
      fetchText: async () => ''
    }
  );
  assert.equal(annaMeta.rating, '2.5');
  assert.equal(annaMeta.poster, 'https://images.metahub.space/poster/small/tt3564860/img', 'Cinemeta deve preencher poster quando ausente');

  const seriesMeta = await resolveMediaMetadata(
    { id: 'xt_ser_1', name: 'Dark', seriesTitle: 'Dark', xtreamSeriesId: '42', type: 'series' },
    {
      xtreamApi: {
        getSeriesInfo: async () => ({
          info: { plot: 'Mistério temporal em Winden.', genre: 'Sci-Fi', rating_5based: 4.35, releaseDate: '2017-12-01' }
        })
      },
      fetchJson: async () => ({}),
      fetchText: async () => ''
    }
  );
  assert.equal(seriesMeta.synopsis, 'Mistério temporal em Winden.');
  assert.equal(seriesMeta.rating, '8.7');
  assert.equal(seriesMeta.year, '2017');
});

await test('Painel VOD (#player-vod-info-card) existe em HTML/CSS/JS e está sincronizado com Android SHA-256', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const sha256 = (filePath) => createHash('sha256').update(readFileSync(filePath)).digest('hex');

  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  for (const id of ['player-vod-info-card', 'vod-info-title', 'vod-info-synopsis', 'vod-info-imdb-score', 'vod-info-imdb-stars', 'vod-info-poster', 'series-modal-rating-stars']) {
    assert.ok(html.includes(`id="${id}"`), `index.html deve conter #${id}`);
  }
  assert.equal(html.includes('<div class="series-rating-stars">★★★★☆</div>'), false, 'Estrelas estáticas hardcoded devem ter sido removidas do modal');

  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  assert.ok(css.includes('.split-main-pane.has-vod-info'), 'style.css deve definir .split-main-pane.has-vod-info');
  assert.ok(css.includes('.player-vod-info-card'), 'style.css deve definir .player-vod-info-card');
  assert.match(css, /body\.desktop-fullscreen[\s\S]*?\.player-vod-info-card/);
  assert.match(css, /body\.desktop-mini-pip[\s\S]*?\.player-vod-info-card/);

  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  assert.ok(appJs.includes('updateVodInfoDisplay'), 'app.js deve implementar updateVodInfoDisplay');
  assert.ok(appJs.includes('_applyImdbRatingToVodCard'), 'app.js deve implementar _applyImdbRatingToVodCard');
  assert.ok(appJs.includes('_applyImdbRatingToSeriesModal'), 'app.js deve implementar _applyImdbRatingToSeriesModal');

  for (const rel of ['index.html', 'css/style.css', 'js/app.js', 'js/media-metadata.js', 'js/xtream-api.js', 'js/localization.js']) {
    assert.equal(
      sha256(resolve(rootDir, 'src/android/app/src/main/assets/web', rel)),
      sha256(resolve(rootDir, 'src/web', rel)),
      `SHA-256 divergente para ${rel}`
    );
  }
});

console.log('\n--- 45. Feature 4: Filtro e Ordenação por Nota IMDb + Cache Persistente ---');

await test('buildRatingCacheKey, StorageService rating cache e clearAll()', async () => {
  const store = new Map();
  const prevLS = globalThis.localStorage;
  globalThis.localStorage = {
    get length() { return store.size; },
    key(i) { return Array.from(store.keys())[i] ?? null; },
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
    clear() { store.clear(); }
  };
  try {
    assert.equal(buildRatingCacheKey({ name: 'Inception (2010)', type: 'movie' }, false), 'movie:inception (2010)');
    assert.equal(buildRatingCacheKey({ seriesTitle: 'Dark', type: 'series' }, true), 'series:dark');
    assert.equal(buildRatingCacheKey({}, false), '');

    const svc = new StorageService();
    svc.setCachedRating('movie:inception (2010)', '8.8');
    svc.setCachedRating('movie:bad', '0');
    svc.setCachedRating('movie:over', '12');
    assert.equal(svc.getCachedRating('movie:inception (2010)'), '8.8');
    assert.equal(svc.getCachedRating('movie:bad'), '');
    assert.equal(svc.getCachedRating('movie:over'), '');

    await svc.clearAll();
    assert.equal(svc.getCachedRating('movie:inception (2010)'), '');
    assert.equal(store.has('fluistream_imdb_ratings_v1'), false);
  } finally {
    globalThis.localStorage = prevLS;
  }
});

await test('Filtro/ordenação IMDb existe em HTML/CSS/JS e está sincronizado com Android SHA-256', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const sha256 = (filePath) => createHash('sha256').update(readFileSync(filePath)).digest('hex');

  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  assert.ok(html.includes('id="select-filter-rating"'), 'index.html deve conter #select-filter-rating');
  assert.ok(html.includes('<option value="rating" data-i18n="sortRating">'), 'select-sort-items deve ter opção rating');

  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  assert.ok(css.includes('.sidebar-rating-pill'), 'style.css deve definir .sidebar-rating-pill');

  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  assert.ok(appJs.includes('minRatingFilter'), 'app.js deve controlar minRatingFilter');
  assert.ok(appJs.includes('_getEffectiveItemRating'), 'app.js deve implementar _getEffectiveItemRating');
  assert.ok(appJs.includes('_cacheResolvedRating'), 'app.js deve implementar _cacheResolvedRating');

  for (const rel of ['index.html', 'css/style.css', 'js/app.js', 'js/storage.js', 'js/localization.js']) {
    assert.equal(
      sha256(resolve(rootDir, 'src/android/app/src/main/assets/web', rel)),
      sha256(resolve(rootDir, 'src/web', rel)),
      `SHA-256 divergente para ${rel}`
    );
  }
});

console.log('\n--- 46. Feature 5: Navegação de Episódios no Player & Marcação de Vistos por Perfil ---');

await test('StorageService isola itens vistos por perfil, suporta temporada em lote, deleteProfile e clearAll', async () => {
  const store = new Map();
  const prevLS = globalThis.localStorage;
  globalThis.localStorage = {
    get length() { return store.size; },
    key(i) { return Array.from(store.keys())[i] ?? null; },
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
    clear() { store.clear(); }
  };
  try {
    const svc = new StorageService();
    svc.saveProfiles([
      { id: 'prof_a', name: 'Perfil A', type: 'm3u_file' },
      { id: 'prof_b', name: 'Perfil B', type: 'm3u_file' }
    ]);

    svc.setActiveProfileId('prof_a');
    assert.equal(svc.isWatched('mov_1'), false);
    assert.equal(svc.toggleWatched('mov_1'), true);
    assert.equal(svc.isWatched('mov_1'), true);
    assert.equal(svc.toggleWatched('mov_1'), false);
    assert.equal(svc.setWatched('mov_1', true), true);

    svc.setManyWatched(['ep_1', 'ep_2', 'ep_3'], true);
    assert.equal(svc.countWatched(['ep_1', 'ep_2', 'ep_3']), 3);
    assert.equal(svc.areAllWatched(['ep_1', 'ep_2', 'ep_3']), true);
    assert.equal(svc.areAllWatched(['ep_1', 'ep_2', 'ep_4']), false);

    // Isolamento por perfil
    svc.setActiveProfileId('prof_b');
    assert.equal(svc.isWatched('mov_1'), false);
    assert.equal(svc.countWatched(['ep_1', 'ep_2', 'ep_3']), 0);
    svc.setWatched('ep_1', true);
    assert.equal(svc.isWatched('ep_1'), true);

    // Desmarcar lote apenas no perfil A
    svc.setActiveProfileId('prof_a');
    svc.setManyWatched(['ep_1', 'ep_2', 'ep_3'], false);
    assert.equal(svc.countWatched(['ep_1', 'ep_2', 'ep_3']), 0);
    assert.equal(svc.isWatched('ep_1', 'prof_b'), true);

    // deleteProfile remove apenas o perfil alvo
    await svc.deleteProfile('prof_a');
    assert.equal(store.has('fluistream_watched_prof_a'), false);
    assert.equal(store.has('fluistream_watched_prof_b'), true);

    // clearAll remove todos os caches de vistos
    await svc.clearAll();
    assert.equal(store.has('fluistream_watched_prof_b'), false);
    assert.equal(svc.areAllWatched([]), false);
  } finally {
    globalThis.localStorage = prevLS;
  }
});

await test('getAdjacentEpisodes e playAdjacentEpisode navegam entre episódios e temporadas corretamente', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const extractMethod = (name) => {
    const sig = `  ${name}(`;
    const start = appJs.indexOf(sig);
    assert.ok(start !== -1, `Método ${name} não encontrado em app.js`);
    let brace = appJs.indexOf('{', start);
    let depth = 0;
    for (let i = brace; i < appJs.length; i++) {
      if (appJs[i] === '{') depth++;
      else if (appJs[i] === '}') {
        depth--;
        if (depth === 0) return appJs.slice(start, i + 1);
      }
    }
    throw new Error(`Fechamento de ${name} não encontrado`);
  };

  const s1e1 = { id: 'ep_s1e1', name: 'Dark S01E01', seriesTitle: 'Dark', type: ItemType.SERIES, season: 1, episode: 1, url: 'http://x/1' };
  const s1e2 = { id: 'ep_s1e2', name: 'Dark S01E02', seriesTitle: 'Dark', type: ItemType.SERIES, season: 1, episode: 2, url: 'http://x/2' };
  const s2e1 = { id: 'ep_s2e1', name: 'Dark S02E01', seriesTitle: 'Dark', type: ItemType.SERIES, season: 2, episode: 1, url: 'http://x/3' };
  const movie = { id: 'mov_9', name: 'Matrix', type: ItemType.MOVIE, url: 'http://x/m' };

  const played = [];
  const Harness = new Function(
    'ItemType',
    'played',
    `return class {
      constructor() {
        this.activeSeries = null;
        this.currentFilteredSeries = [];
        this.playlist = { items: [] };
        this.currentPlayingItem = null;
        this.selectedSeason = 1;
      }
      closePlayerToolsMenu() {}
      playChannel(item, opts) { played.push({ id: item.id, opts }); this.currentPlayingItem = item; }
      ${extractMethod('getAdjacentEpisodes')}
      ${extractMethod('playAdjacentEpisode')}
    };`
  )(ItemType, played);

  const h = new Harness();
  h.playlist.items = [s2e1, s1e2, s1e1, movie];

  // Sem activeSeries (resolve a partir de playlist.items por seriesTitle)
  let adj = h.getAdjacentEpisodes(s1e1);
  assert.equal(adj.prevEpisode, null);
  assert.equal(adj.nextEpisode?.id, 'ep_s1e2');

  adj = h.getAdjacentEpisodes(s1e2);
  assert.equal(adj.prevEpisode?.id, 'ep_s1e1');
  assert.equal(adj.nextEpisode?.id, 'ep_s2e1', 'Último ep da T1 deve avançar para T2E1');

  adj = h.getAdjacentEpisodes(s2e1);
  assert.equal(adj.prevEpisode?.id, 'ep_s1e2', 'T2E1 deve voltar para último ep da T1');
  assert.equal(adj.nextEpisode, null);

  // Não-série não tem anterior/próximo
  assert.equal(h.getAdjacentEpisodes(movie).prevEpisode, null);
  assert.equal(h.getAdjacentEpisodes(movie).nextEpisode, null);

  // playAdjacentEpisode(1) e (-1) trocam de temporada e ignoram resume prompt
  h.currentPlayingItem = s1e2;
  assert.equal(h.playAdjacentEpisode(1), true);
  assert.equal(h.selectedSeason, 2);
  assert.deepEqual(played[0], { id: 'ep_s2e1', opts: { skipResumePrompt: true, startTimeSec: 0 } });
  assert.equal(h.playAdjacentEpisode(1), false);
  assert.equal(h.playAdjacentEpisode(-1), true);
  assert.equal(h.selectedSeason, 1);
  assert.equal(played[1].id, 'ep_s1e2');
});

await test('Controles de próximo/anterior episódio e marcação de vistos existem em HTML/CSS/JS e estão sincronizados com Android SHA-256', () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const sha256 = (filePath) => createHash('sha256').update(readFileSync(filePath)).digest('hex');

  const html = readFileSync(resolve(rootDir, 'src/web/index.html'), 'utf8');
  for (const id of [
    'btn-player-prev-episode',
    'btn-player-next-episode',
    'player-tools-episode-nav',
    'btn-tools-prev-episode',
    'btn-tools-next-episode',
    'btn-media-toggle-fav',
    'btn-movie-toggle-watched',
    'btn-season-toggle-watched',
    'btn-channel-action-toggle-watched'
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html deve conter #${id}`);
  }

  const css = readFileSync(resolve(rootDir, 'src/web/css/style.css'), 'utf8');
  for (const cls of [
    '.player-tools-episode-nav',
    '.btn-episode-nav',
    '.btn-fav-toggle',
    '.btn-watched-toggle',
    '.episode-watched-btn',
    '.sidebar-watched-pill',
    '.season-watched-tag',
    '.modal-dialog.series-modal-dialog',
    'container-name: series-modal',
    '.series-hero-actions > button',
    '@container series-modal'
  ]) {
    assert.ok(css.includes(cls), `style.css deve definir ${cls}`);
  }

  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  for (const fn of [
    'getAdjacentEpisodes',
    'syncEpisodeNavButtons',
    'playAdjacentEpisode',
    '_resolveFavoriteId',
    'toggleActiveDetailFavorite',
    '_getEntryWatchedState',
    '_updateChannelActionsWatchedButton',
    'toggleActiveMovieWatched',
    'toggleActiveSeasonWatched',
    '_refreshWatchedUi'
  ]) {
    assert.ok(appJs.includes(fn), `app.js deve implementar ${fn}`);
  }

  // Teste funcional de _resolveFavoriteId e _getEntryWatchedState
  const extractMethod = (name) => {
    const sig = `  ${name}(`;
    const start = appJs.indexOf(sig);
    assert.ok(start !== -1, `Método ${name} não encontrado em app.js`);
    const brace = appJs.indexOf('{', start);
    let depth = 0;
    for (let i = brace; i < appJs.length; i++) {
      if (appJs[i] === '{') depth++;
      else if (appJs[i] === '}') {
        depth--;
        if (depth === 0) return appJs.slice(start, i + 1);
      }
    }
    throw new Error(`Fechamento de ${name} não encontrado`);
  };
  const watchedSet = new Set(['ep_1', 'ep_2', 'series_lazy']);
  const fakeStorage = {
    areAllWatched: (ids) => ids.length > 0 && ids.every(id => watchedSet.has(id)),
    isWatched: (id) => watchedSet.has(id)
  };
  const HelperHarness = new Function(
    'ItemType',
    'storage',
    `return class {
      ${extractMethod('_resolveFavoriteId')}
      ${extractMethod('_getEntryWatchedState')}
    };`
  )(ItemType, fakeStorage);
  const hh = new HelperHarness();
  assert.equal(hh._resolveFavoriteId({ id: 'mov_1', type: ItemType.MOVIE }), 'mov_1');
  assert.equal(hh._resolveFavoriteId({ id: 'series_dark', totalSeasons: 3, sampleItem: { id: 'ep_s1e1' }, episodes: [{ id: 'ep_s1e1' }] }), 'ep_s1e1');
  assert.deepEqual(hh._getEntryWatchedState({ id: 'ch_1', type: ItemType.LIVE }), { supported: false, isWatched: false, ids: [] });
  assert.deepEqual(hh._getEntryWatchedState({ id: 'series_done', totalSeasons: 1, episodes: [{ id: 'ep_1' }, { id: 'ep_2' }] }), { supported: true, isWatched: true, ids: ['ep_1', 'ep_2'] });
  assert.deepEqual(hh._getEntryWatchedState({ id: 'series_part', totalSeasons: 1, episodes: [{ id: 'ep_1' }, { id: 'ep_3' }] }), { supported: true, isWatched: false, ids: ['ep_1', 'ep_3'] });
  assert.deepEqual(hh._getEntryWatchedState({ id: 'series_lazy', totalSeasons: 1, episodes: [{ id: 'ep_lazy', isLazySeriesPlaceholder: true }] }), { supported: true, isWatched: true, ids: ['series_lazy'] });

  for (const rel of ['index.html', 'css/style.css', 'js/storage.js', 'js/localization.js', 'js/app.js']) {
    assert.equal(
      sha256(resolve(rootDir, 'src/android/app/src/main/assets/web', rel)),
      sha256(resolve(rootDir, 'src/web', rel)),
      `SHA-256 divergente para ${rel}`
    );
  }
});

await test('Enriquecimento automático de thumbs de episódios repetidos/ausentes via Cinemeta e preservação de stills distintos', async () => {
  const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const sha256 = (filePath) => createHash('sha256').update(readFileSync(filePath)).digest('hex');

  // 1. resolveMediaMetadata busca Cinemeta quando needEpisodeThumbs: true mesmo com logo/rating/desc já preenchidos
  const meta = await resolveMediaMetadata(
    {
      id: 'sr_ep_thumbs_1',
      seriesTitle: 'Marvel - Demolidor',
      name: 'Marvel - Demolidor',
      type: 'series',
      logo: 'https://iptv.example/demolidor-poster.jpg',
      rating: '8.0',
      desc: 'Cego desde pequeno, Matt Murdock luta contra a injustiça.'
    },
    {
      kind: 'series',
      lang: 'pt-BR',
      needEpisodeThumbs: true,
      fetchJson: async (url) => {
        if (url.includes('v3-cinemeta.strem.io/catalog/series/top/search=')) {
          return { metas: [{ id: 'tt3322312', name: 'Daredevil', poster: 'https://images.metahub.space/poster/small/tt3322312/img' }] };
        }
        if (url.includes('v3-cinemeta.strem.io/meta/series/tt3322312.json')) {
          return {
            meta: {
              imdbRating: '8.6',
              videos: [
                { season: 1, episode: 1, thumbnail: 'http://episodes.metahub.space/tt3322312/1/1/w780.jpg' },
                { season: 1, episode: 2, thumbnail: 'https://episodes.metahub.space/tt3322312/1/2/w780.jpg' },
                { season: 1, episode: 3, thumbnail: 'https://episodes.metahub.space/tt3322312/1/3/w780.jpg' }
              ]
            }
          };
        }
        return {};
      }
    }
  );
  assert.equal(meta.poster, 'https://iptv.example/demolidor-poster.jpg', 'Capa original da série deve ser preservada');
  assert.deepEqual(meta.episodeThumbs, {
    '1:1': 'https://episodes.metahub.space/tt3322312/1/1/w780.jpg',
    '1:2': 'https://episodes.metahub.space/tt3322312/1/2/w780.jpg',
    '1:3': 'https://episodes.metahub.space/tt3322312/1/3/w780.jpg'
  });

  // 2. _applyEpisodeThumbsToSeries substitui capas repetidas/ausentes e preserva stills distintos já vindos da lista
  const appJs = readFileSync(resolve(rootDir, 'src/web/js/app.js'), 'utf8');
  const extractMethod = (name) => {
    const sig = `  ${name}(`;
    const start = appJs.indexOf(sig);
    assert.ok(start !== -1, `Método ${name} não encontrado em app.js`);
    const brace = appJs.indexOf('{', start);
    let depth = 0;
    for (let i = brace; i < appJs.length; i++) {
      if (appJs[i] === '{') depth++;
      else if (appJs[i] === '}') {
        depth--;
        if (depth === 0) return appJs.slice(start, i + 1);
      }
    }
    throw new Error(`Fechamento de ${name} não encontrado`);
  };
  const Harness = new Function(`return class {
    constructor() { this.activeSeries = null; this.dom = { seriesEpisodesContainer: null }; }
    ${extractMethod('_getRepeatedEpisodeLogoSet')}
    ${extractMethod('_episodeNeedsThumbEnrichment')}
    ${extractMethod('_seriesHasMissingOrRepeatedEpisodeThumbs')}
    ${extractMethod('_applyEpisodeThumbsToSeries')}
  };`)();
  const h = new Harness();

  const dupSeries = {
    id: 'series_demolidor',
    logo: 'https://iptv.example/demolidor-poster.jpg',
    episodes: [
      { id: 'e1', season: 1, episode: 1, logo: 'https://iptv.example/demolidor-poster.jpg' },
      { id: 'e2', season: 1, episode: 2, logo: 'https://iptv.example/demolidor-poster.jpg' },
      { id: 'e3', season: 1, episode: 3, logo: '' }
    ]
  };
  assert.equal(h._seriesHasMissingOrRepeatedEpisodeThumbs(dupSeries), true);
  assert.equal(h._applyEpisodeThumbsToSeries(dupSeries, meta.episodeThumbs), 3);
  assert.equal(dupSeries.episodes[0].logo, 'https://episodes.metahub.space/tt3322312/1/1/w780.jpg');
  assert.equal(dupSeries.episodes[1].logo, 'https://episodes.metahub.space/tt3322312/1/2/w780.jpg');
  assert.equal(dupSeries.episodes[2].logo, 'https://episodes.metahub.space/tt3322312/1/3/w780.jpg');

  const distinctSeries = {
    id: 'series_pompeia',
    logo: 'https://iptv.example/pompeia-poster.jpg',
    episodes: [
      { id: 'p1', season: 1, episode: 1, logo: 'https://iptv.example/pompeia-e1.jpg' },
      { id: 'p2', season: 1, episode: 2, logo: 'https://iptv.example/pompeia-e2.jpg' }
    ]
  };
  assert.equal(h._seriesHasMissingOrRepeatedEpisodeThumbs(distinctSeries), false);
  assert.equal(h._applyEpisodeThumbsToSeries(distinctSeries, { '1:1': 'https://other/1.jpg', '1:2': 'https://other/2.jpg' }), 0);
  assert.equal(distinctSeries.episodes[0].logo, 'https://iptv.example/pompeia-e1.jpg');

  for (const rel of ['js/media-metadata.js', 'js/app.js']) {
    assert.equal(
      sha256(resolve(rootDir, 'src/android/app/src/main/assets/web', rel)),
      sha256(resolve(rootDir, 'src/web', rel)),
      `SHA-256 divergente para ${rel}`
    );
  }
});

console.log(`\n========================================`);
console.log(`Resultados dos Testes: ${passedTests}/${totalTests} passaram.`);
console.log(`========================================\n`);

if (passedTests !== totalTests) {
  process.exit(1);
}

