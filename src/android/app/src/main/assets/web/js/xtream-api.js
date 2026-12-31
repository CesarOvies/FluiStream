/**
 * FluiStream — Xtream Codes API Connector
 * Autenticação e consumo da API do player (player_api.php, get.php, xmltv.php)
 */

import { fetchRemoteText, applyCorsProxy } from './network.js';
import { M3UParser, ItemType } from './m3u-parser.js';

export class XtreamApi {
  constructor(serverUrl, username, password, corsProxy = '') {
    this.serverUrl = this.normalizeUrl(serverUrl);
    this.username = (username || '').trim();
    this.password = (password || '').trim();
    this.corsProxy = (corsProxy || '').trim();
  }

  normalizeUrl(url) {
    if (!url) return '';
    let clean = url.trim();
    if (!clean.startsWith('http://') && !clean.startsWith('https://')) {
      clean = 'http://' + clean;
    }
    return clean.replace(/\/+$/, '');
  }

  applyProxy(targetUrl) {
    if (!this.corsProxy || !targetUrl) return targetUrl;
    return applyCorsProxy(this.corsProxy, targetUrl);
  }

  getM3uUrl() {
    return `${this.serverUrl}/get.php?username=${encodeURIComponent(this.username)}&password=${encodeURIComponent(this.password)}&type=m3u_plus&output=m3u8`;
  }

  getEpgUrl() {
    return `${this.serverUrl}/xmltv.php?username=${encodeURIComponent(this.username)}&password=${encodeURIComponent(this.password)}`;
  }

  getPlayerApiUrl(action = '') {
    let url = `${this.serverUrl}/player_api.php?username=${encodeURIComponent(this.username)}&password=${encodeURIComponent(this.password)}`;
    if (action) {
      url += `&action=${encodeURIComponent(action)}`;
    }
    return url;
  }

  /**
   * Autentica com o servidor Xtream Codes e valida status da conta
   */
  async authenticate() {
    const directUrl = this.getPlayerApiUrl();
    const finalUrl = this.corsProxy ? this.applyProxy(directUrl) : directUrl;

    try {
      const text = await fetchRemoteText(finalUrl);
      let data;
      try {
        data = JSON.parse(text);
      } catch (jsonErr) {
        throw new Error('Servidor não retornou JSON válido ao autenticar');
      }

      const userInfo = data?.user_info;

      if (!userInfo || userInfo.auth === 0 || userInfo.status !== 'Active') {
        const msg = userInfo?.message || 'Credenciais inválidas ou conta inativa';
        throw new Error(msg);
      }

      const serverInfo = data?.server_info || null;
      const parsedExp = userInfo.exp_date ? parseInt(userInfo.exp_date, 10) : NaN;
      const expDateTimestamp = Number.isFinite(parsedExp) && parsedExp > 0 ? parsedExp * 1000 : null;
      const parsedCreated = userInfo.created_at ? parseInt(userInfo.created_at, 10) : NaN;
      const createdAtTimestamp = Number.isFinite(parsedCreated) && parsedCreated > 0 ? parsedCreated * 1000 : null;

      const accountInfo = {
        username: userInfo.username || this.username,
        status: userInfo.status || 'Active',
        expDate: expDateTimestamp ? new Date(expDateTimestamp) : null,
        expDateRaw: userInfo.exp_date,
        expDateTimestamp,
        isTrial: (userInfo.is_trial === '1' || userInfo.is_trial === 1) ? 'Yes' : 'No',
        activeCons: userInfo.active_cons || '0',
        createdAt: createdAtTimestamp ? new Date(createdAtTimestamp) : null,
        createdAtRaw: userInfo.created_at,
        maxConnections: userInfo.max_connections || '1',
        allowedOutputFormats: Array.isArray(userInfo.allowed_output_formats) ? userInfo.allowed_output_formats : [],
        message: String(userInfo.message || '').trim(),
        serverHost: serverInfo?.url || '',
        serverProtocol: serverInfo?.server_protocol || '',
        serverPort: serverInfo?.port != null && serverInfo?.port !== '' ? String(serverInfo.port) : '',
        serverHttpsPort: serverInfo?.https_port != null && serverInfo?.https_port !== '' ? String(serverInfo.https_port) : '',
        serverTimezone: serverInfo?.timezone || '',
        serverTimeNow: serverInfo?.time_now || '',
        serverPanel: serverInfo?.xui ? `XUI ${serverInfo.version || ''}`.trim() : String(serverInfo?.version || '').trim()
      };

      return {
        success: true,
        user: accountInfo,
        accountInfo,
        server: serverInfo || {},
        serverInfo,
        m3uUrl: this.getM3uUrl(),
        epgUrl: this.getEpgUrl()
      };
    } catch (err) {
      return {
        success: false,
        error: err.message || 'Falha de comunicação com o servidor Xtream Codes'
      };
    }
  }

  /**
   * URL para consulta de metadados e sinopse de filme VOD (action=get_vod_info)
   */
  getVodInfoUrl(vodId) {
    return `${this.serverUrl}/player_api.php?username=${encodeURIComponent(this.username)}&password=${encodeURIComponent(this.password)}&action=get_vod_info&vod_id=${encodeURIComponent(String(vodId))}`;
  }

  getSeriesInfoUrl(seriesId) {
    return `${this.serverUrl}/player_api.php?username=${encodeURIComponent(this.username)}&password=${encodeURIComponent(this.password)}&action=get_series_info&series_id=${encodeURIComponent(String(seriesId))}`;
  }

  buildSeriesEpisodeUrl(episodeId, ext = 'mp4') {
    const safeExt = String(ext || 'mp4').replace(/^\./, '') || 'mp4';
    return `${this.serverUrl}/series/${encodeURIComponent(this.username)}/${encodeURIComponent(this.password)}/${encodeURIComponent(String(episodeId))}.${safeExt}`;
  }

  async _fetchJsonEndpoint(directUrl, timeoutMs = 45000) {
    const finalUrl = this.corsProxy ? this.applyProxy(directUrl) : directUrl;
    const text = await fetchRemoteText(finalUrl, timeoutMs);
    return JSON.parse(text);
  }

  /**
   * Obtém detalhes, temporadas e episódios de uma série no servidor Xtream (action=get_series_info)
   */
  async getSeriesInfo(seriesId) {
    if (!seriesId) return null;
    try {
      const data = await this._fetchJsonEndpoint(this.getSeriesInfoUrl(seriesId), 45000);
      return data && typeof data === 'object' ? data : null;
    } catch {
      return null;
    }
  }

  /**
   * Obtém detalhes, sinopse e trailer de um filme VOD no servidor Xtream
   */
  async getVodInfo(vodId) {
    if (!vodId) return null;
    try {
      const data = await this._fetchJsonEndpoint(this.getVodInfoUrl(vodId), 45000);
      return data && typeof data === 'object' ? data : null;
    } catch {
      return null;
    }
  }

  async _fetchCategoryMap(action, timeoutMs = 30000) {
    const map = new Map();
    try {
      const list = await this._fetchJsonEndpoint(this.getPlayerApiUrl(action), timeoutMs);
      if (Array.isArray(list)) {
        for (let i = 0; i < list.length; i++) {
          const cat = list[i];
          if (!cat || cat.category_id === undefined || cat.category_id === null) continue;
          const label = String(cat.category_name || '').trim();
          if (label) map.set(String(cat.category_id), label);
        }
      }
    } catch {
      // Categories are optional metadata; continue with fallback names
    }
    return map;
  }

  /**
   * Carrega catálogo Xtream via endpoints JSON leves (evita get.php gigantes em TVs com pouca RAM).
   * Episódios de séries são carregados sob demanda via getSeriesInfo(seriesId).
   */
  async fetchStructuredCatalog({ sectionType = null, onProgress = null, maxItems = 0, liveExtension = 'm3u8', timeoutMs = 45000 } = {}) {
    const items = [];
    let liveCount = 0;
    let movieCount = 0;
    let seriesCount = 0;
    let truncated = false;
    let succeededSections = 0;
    const limit = Number.isFinite(maxItems) && maxItems > 0 ? maxItems : 0;
    const wantAll = !sectionType;
    const safeUser = encodeURIComponent(this.username);
    const safePass = encodeURIComponent(this.password);

    const canPushMore = () => !(limit > 0 && items.length >= limit);

    if ((wantAll || sectionType === ItemType.LIVE) && canPushMore()) {
      onProgress?.({ stage: 'live', count: items.length });
      const catMap = await this._fetchCategoryMap('get_live_categories', timeoutMs);
      try {
        const list = await this._fetchJsonEndpoint(this.getPlayerApiUrl('get_live_streams'), timeoutMs);
        if (Array.isArray(list)) {
          succeededSections++;
          for (let i = 0; i < list.length; i++) {
            if (!canPushMore()) { truncated = true; break; }
            const entry = list[i];
            const streamId = entry?.stream_id ?? entry?.id;
            if (!streamId) continue;
            const name = String(entry.name || 'Sem Nome').trim() || 'Sem Nome';
            const group = catMap.get(String(entry.category_id ?? '')) || String(entry.category_name || '').trim() || 'Ao Vivo';
            const catchupDays = parseInt(entry.tv_archive_duration, 10);
            const hasCatchup = Boolean(Number(entry.tv_archive) > 0) || (Number.isFinite(catchupDays) && catchupDays > 0);
            items.push({
              id: '',
              name,
              tvgId: entry.epg_channel_id ? String(entry.epg_channel_id) : '',
              tvgName: name,
              tvgLogo: entry.stream_icon ? String(entry.stream_icon) : '',
              logo: M3UParser.normalizeLogoUrl(entry.stream_icon || ''),
              group,
              url: `${this.serverUrl}/live/${safeUser}/${safePass}/${encodeURIComponent(String(streamId))}.${liveExtension}`,
              type: ItemType.LIVE,
              hasCatchup,
              catchupDays: Number.isFinite(catchupDays) && catchupDays > 0 ? catchupDays : 0
            });
            liveCount++;
          }
        }
      } catch {
        // Ignore single section error so fallback can run if needed
      }
    }

    if ((wantAll || sectionType === ItemType.MOVIE) && canPushMore()) {
      onProgress?.({ stage: 'movie', count: items.length });
      const catMap = await this._fetchCategoryMap('get_vod_categories', timeoutMs);
      try {
        const list = await this._fetchJsonEndpoint(this.getPlayerApiUrl('get_vod_streams'), timeoutMs);
        if (Array.isArray(list)) {
          succeededSections++;
          for (let i = 0; i < list.length; i++) {
            if (!canPushMore()) { truncated = true; break; }
            const entry = list[i];
            const streamId = entry?.stream_id ?? entry?.id;
            if (!streamId) continue;
            const name = String(entry.name || 'Filme').trim() || 'Filme';
            const group = catMap.get(String(entry.category_id ?? '')) || String(entry.category_name || '').trim() || 'Filmes';
            const ext = String(entry.container_extension || 'mp4').replace(/^\./, '') || 'mp4';
            items.push({
              id: '',
              name,
              tvgId: '',
              tvgName: name,
              tvgLogo: entry.stream_icon ? String(entry.stream_icon) : '',
              logo: M3UParser.normalizeLogoUrl(entry.stream_icon || ''),
              group,
              url: `${this.serverUrl}/movie/${safeUser}/${safePass}/${encodeURIComponent(String(streamId))}.${ext}`,
              type: ItemType.MOVIE,
              duration: parseInt(entry.duration, 10) || 0,
              rating: (() => {
                const r = Number(entry.rating);
                if (Number.isFinite(r) && r > 0) return String(r);
                const r5 = Number(entry.rating_5based);
                if (Number.isFinite(r5) && r5 > 0) return (r5 * 2).toFixed(1);
                return '';
              })()
            });
            movieCount++;
          }
        }
      } catch {
        // Ignore single section error
      }
    }

    if ((wantAll || sectionType === ItemType.SERIES) && canPushMore()) {
      onProgress?.({ stage: 'series', count: items.length });
      const catMap = await this._fetchCategoryMap('get_series_categories', timeoutMs);
      try {
        const list = await this._fetchJsonEndpoint(this.getPlayerApiUrl('get_series'), timeoutMs);
        if (Array.isArray(list)) {
          succeededSections++;
          for (let i = 0; i < list.length; i++) {
            if (!canPushMore()) { truncated = true; break; }
            const entry = list[i];
            const seriesId = entry?.series_id ?? entry?.id;
            if (!seriesId) continue;
            const name = String(entry.name || 'Série').trim() || 'Série';
            const group = catMap.get(String(entry.category_id ?? '')) || String(entry.category_name || '').trim() || 'Séries';
            items.push({
              id: '',
              name,
              seriesTitle: name,
              tvgId: '',
              tvgName: name,
              tvgLogo: entry.cover ? String(entry.cover) : '',
              logo: M3UParser.normalizeLogoUrl(entry.cover || ''),
              group,
              url: '',
              season: 1,
              episode: 1,
              xtreamSeriesId: String(seriesId),
              desc: entry.plot ? String(entry.plot).trim().slice(0, 320) : '',
              genre: entry.genre ? String(entry.genre).trim() : '',
              rating: (() => {
                const r = Number(entry.rating);
                if (Number.isFinite(r) && r > 0) return String(r);
                const r5 = Number(entry.rating_5based);
                if (Number.isFinite(r5) && r5 > 0) return (r5 * 2).toFixed(1);
                return '';
              })(),
              isLazySeriesPlaceholder: true,
              type: ItemType.SERIES
            });
            seriesCount++;
          }
        }
      } catch {
        // Ignore single section error
      }
    }

    if (succeededSections === 0 || items.length === 0) {
      return null;
    }

    M3UParser.ensureUniqueItemIds(items);
    return {
      epgUrl: this.getEpgUrl(),
      items,
      truncated,
      structured: true,
      summary: {
        total: items.length,
        live: liveCount,
        movies: movieCount,
        series: seriesCount
      }
    };
  }

  /**
   * Busca catálogo leve de séries (action=get_series) e indexa capa oficial da série
   * por chave normalizada, evitando stills de episódio vindos de listas M3U.
   */
  async fetchSeriesCoverMap(timeoutMs = 30000) {
    try {
      const list = await this._fetchJsonEndpoint(this.getPlayerApiUrl('get_series'), timeoutMs);
      if (!Array.isArray(list)) return null;
      const map = new Map();
      for (let i = 0; i < list.length; i++) {
        const entry = list[i];
        const name = String(entry?.name || '').trim();
        if (!name) continue;
        const cover = M3UParser.normalizeLogoUrl(entry.cover || '');
        const rawSeriesId = entry?.series_id ?? entry?.id;
        const seriesId = rawSeriesId !== undefined && rawSeriesId !== null && rawSeriesId !== ''
          ? String(rawSeriesId)
          : '';
        const r = Number(entry?.rating);
        const r5 = Number(entry?.rating_5based);
        const rating = (Number.isFinite(r) && r > 0)
          ? String(r)
          : ((Number.isFinite(r5) && r5 > 0) ? (r5 * 2).toFixed(1) : '');
        const plot = entry?.plot ? String(entry.plot).trim().slice(0, 320) : '';
        const record = { cover, seriesId, rating, plot };

        const normKey = name.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (normKey && !map.has(normKey)) map.set(normKey, record);

        const strippedKey = name
          .replace(/\[[^\]]*\]|\(\d{4}\)/g, ' ')
          .toLowerCase()
          .replace(/[^a-z0-9]/g, '');
        if (strippedKey && strippedKey !== normKey && !map.has(strippedKey)) {
          map.set(strippedKey, record);
        }
      }
      return map;
    } catch {
      return null;
    }
  }

  /**
   * Extrai credenciais Xtream de um perfil ou de URLs M3U (sem nunca registrar senha em log).
   */
  static extractCredentialsFromM3u(profile, playlistItems = []) {
    if (!profile || typeof profile !== 'object') return null;
    const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };

    if (profile.type === 'xtream') {
      const server = (profile.url || profile.serverUrl || profile.xtreamServer || profile.accountInfo?.serverUrl || '').trim().replace(/\/+$/, '');
      const user = (profile.username || profile.xtreamUser || profile.accountInfo?.username || '').trim();
      const pass = (profile.password || profile.xtreamPass || '').trim();
      if (server && user && pass) return { server, user, pass };
      return null;
    }

    if (profile.type === 'm3u_url') {
      const m3uUrl = (profile.url || profile.m3uUrl || '').trim();
      if (m3uUrl) {
        try {
          const parsed = new URL(m3uUrl);
          if (/^https?:$/i.test(parsed.protocol) && /\/get\.php$/i.test(parsed.pathname)) {
            const user = (parsed.searchParams.get('username') || '').trim();
            const pass = (parsed.searchParams.get('password') || '').trim();
            if (user && pass) return { server: parsed.origin, user, pass };
          }
        } catch {
          // Invalid URL; fall through to inspecting playlistItems
        }
      }
    }

    if (profile.type === 'm3u_file' || profile.type === 'm3u_url') {
      const items = Array.isArray(playlistItems) ? playlistItems : [];
      const limit = Math.min(items.length, 50);
      const XTREAM_STREAM_RE = /^(https?:\/\/[^/]+)\/(?:(?:live|movie|series)\/)?([^/]+)\/([^/]+)\/\d+(?:\.[a-z0-9]+)?$/i;
      for (let i = 0; i < limit; i++) {
        const entry = items[i];
        const rawUrl = typeof entry === 'string' ? entry.trim() : String(entry?.url || '').trim();
        if (!rawUrl) continue;
        const match = XTREAM_STREAM_RE.exec(rawUrl);
        if (!match) continue;
        const server = match[1].replace(/\/+$/, '');
        const user = safeDecode(match[2]).trim();
        const pass = safeDecode(match[3]).trim();
        if (server && user && pass) return { server, user, pass };
      }
    }

    return null;
  }

  /**
   * Baixa a lista M3U Plus completa gerada pelo servidor Xtream
   */
  async fetchM3uContent(timeoutMs = 120000) {
    const directUrl = this.getM3uUrl();
    const finalUrl = this.corsProxy ? this.applyProxy(directUrl) : directUrl;
    return await fetchRemoteText(finalUrl, timeoutMs);
  }
}

