/**
 * FluiStream — Storage Service (IndexedDB + LocalStorage)
 * Persistência local multi-perfil de listas, EPG, favoritos, histórico e configurações
 */

const DB_NAME = 'FluiStreamDB';
const DB_VERSION = 1;
const STORE_PLAYLIST = 'playlist';
const STORE_EPG = 'epg';
const PLAYLIST_CHUNK_SIZE = 15000;

export class StorageService {
  constructor() {
    this.db = null;
    this.initPromise = this.initDB();
  }

  async initDB() {
    if (typeof window === 'undefined' || !window.indexedDB) {
      return null;
    }

    return new Promise((resolve) => {
      const request = window.indexedDB.open(DB_NAME, DB_VERSION);

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        if (!db.objectStoreNames.contains(STORE_PLAYLIST)) {
          db.createObjectStore(STORE_PLAYLIST, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_EPG)) {
          db.createObjectStore(STORE_EPG, { keyPath: 'id' });
        }
      };

      request.onsuccess = (event) => {
        this.db = event.target.result;
        resolve(this.db);
      };

      request.onerror = (event) => {
        console.warn('IndexedDB unavailable, falling back to localStorage', event.target.error);
        resolve(null);
      };
    });
  }

  // --- PERFIS (MULTI-PLAYLIST) ---
  getProfiles() {
    try {
      const data = localStorage.getItem('fluistream_profiles');
      return data ? JSON.parse(data) : [];
    } catch {
      return [];
    }
  }

  saveProfiles(profiles) {
    try {
      localStorage.setItem('fluistream_profiles', JSON.stringify(profiles));
    } catch {
      // Ignore
    }
  }

  getActiveProfileId() {
    try {
      return localStorage.getItem('fluistream_active_profile_id') || null;
    } catch {
      return null;
    }
  }

  setActiveProfileId(id) {
    try {
      if (id) {
        localStorage.setItem('fluistream_active_profile_id', id);
      } else {
        localStorage.removeItem('fluistream_active_profile_id');
      }
    } catch {
      // Ignore
    }
  }

  getActiveProfile() {
    const profiles = this.getProfiles();
    const activeId = this.getActiveProfileId();
    if (activeId) {
      const found = profiles.find(p => p.id === activeId);
      if (found) return found;
    }
    return profiles[0] || null;
  }

  saveProfile(profile) {
    if (!profile || !profile.id) return;
    const profiles = this.getProfiles();
    const idx = profiles.findIndex(p => p.id === profile.id);
    const existing = idx >= 0 ? profiles[idx] : null;
    const normalized = { ...profile };

    if (normalized.type === 'xtream') {
      const server = (normalized.serverUrl !== existing?.serverUrl ? normalized.serverUrl : undefined)
        ?? (normalized.url !== existing?.url ? normalized.url : undefined)
        ?? (normalized.xtreamServer !== existing?.xtreamServer ? normalized.xtreamServer : undefined)
        ?? normalized.serverUrl
        ?? normalized.url
        ?? normalized.xtreamServer
        ?? normalized.accountInfo?.serverUrl
        ?? '';
      const user = (normalized.username !== existing?.username ? normalized.username : undefined)
        ?? (normalized.xtreamUser !== existing?.xtreamUser ? normalized.xtreamUser : undefined)
        ?? normalized.username
        ?? normalized.xtreamUser
        ?? normalized.accountInfo?.username
        ?? '';
      const pass = (normalized.password !== existing?.password ? normalized.password : undefined)
        ?? (normalized.xtreamPass !== existing?.xtreamPass ? normalized.xtreamPass : undefined)
        ?? normalized.password
        ?? normalized.xtreamPass
        ?? normalized.accountInfo?.password
        ?? '';

      normalized.url = server;
      normalized.serverUrl = server;
      normalized.xtreamServer = server;
      normalized.username = user;
      normalized.xtreamUser = user;
      normalized.password = pass;
      normalized.xtreamPass = pass;

      if (normalized.accountInfo || server || user) {
        normalized.accountInfo = {
          ...(normalized.accountInfo || {}),
          username: user || normalized.accountInfo?.username || '',
          serverUrl: server || normalized.accountInfo?.serverUrl || ''
        };
      }
    }

    if (normalized.epgUrl === undefined && normalized.externalEpgUrl !== undefined) {
      normalized.epgUrl = normalized.externalEpgUrl;
    }
    normalized.useEmbeddedEpg = normalized.useEmbeddedEpg !== undefined
      ? Boolean(normalized.useEmbeddedEpg)
      : (existing?.useEmbeddedEpg !== undefined ? Boolean(existing.useEmbeddedEpg) : true);
    if (normalized.embeddedEpgUrl === undefined && existing?.embeddedEpgUrl !== undefined) {
      normalized.embeddedEpgUrl = existing.embeddedEpgUrl;
    }

    const rawInterval = normalized.autoRefreshIntervalHours ?? existing?.autoRefreshIntervalHours ?? 24;
    const parsedInterval = parseInt(rawInterval, 10);
    normalized.autoRefreshIntervalHours = Number.isFinite(parsedInterval)
      ? Math.max(1, Math.min(168, parsedInterval))
      : 24;
    normalized.autoRefresh = normalized.autoRefresh !== undefined
      ? Boolean(normalized.autoRefresh)
      : Boolean(existing?.autoRefresh ?? false);

    const nowTs = Date.now();
    const nextUpdatedAt = profile.updatedAt !== undefined ? profile.updatedAt : nowTs;
    const nextPlaylistUpdatedAt = profile.playlistUpdatedAt !== undefined
      ? profile.playlistUpdatedAt
      : (existing?.playlistUpdatedAt ?? existing?.updatedAt ?? nextUpdatedAt);

    if (idx >= 0) {
      profiles[idx] = { ...existing, ...normalized, updatedAt: nextUpdatedAt, playlistUpdatedAt: nextPlaylistUpdatedAt };
    } else {
      profiles.push({ ...normalized, createdAt: normalized.createdAt || nowTs, updatedAt: nextUpdatedAt, playlistUpdatedAt: nextPlaylistUpdatedAt });
    }
    this.saveProfiles(profiles);
    if (!this.getActiveProfileId() || profiles.length === 1) {
      this.setActiveProfileId(profile.id);
    }
  }

  async deleteProfile(profileId) {
    const profiles = this.getProfiles().filter(p => p.id !== profileId);
    this.saveProfiles(profiles);

    if (this.getActiveProfileId() === profileId) {
      const nextActive = profiles[0] ? profiles[0].id : null;
      this.setActiveProfileId(nextActive);
    }

    await this.initPromise;
    if (this.db) {
      await new Promise((resolve) => {
        const tx = this.db.transaction([STORE_PLAYLIST, STORE_EPG], 'readwrite');
        const plStore = tx.objectStore(STORE_PLAYLIST);
        const getReq = plStore.get(profileId);
        getReq.onsuccess = () => {
          const prevChunkCount = Number(getReq.result?.chunkCount) || 0;
          for (let i = 0; i < prevChunkCount; i++) {
            plStore.delete(`${profileId}__chunk_${i}`);
          }
          plStore.delete(profileId);
          tx.objectStore(STORE_EPG).delete(`epg_${profileId}`);
        };
        getReq.onerror = () => {
          plStore.delete(profileId);
          tx.objectStore(STORE_EPG).delete(`epg_${profileId}`);
        };
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    }

    try {
      if (profileId && typeof localStorage !== 'undefined') {
        localStorage.removeItem(`fluistream_watched_${profileId}`);
        const prefix = `fluistream_watch_progress_${profileId}_`;
        const keysToRemove = [];
        if (typeof localStorage.length === 'number' && typeof localStorage.key === 'function') {
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k.startsWith(prefix)) keysToRemove.push(k);
          }
        } else {
          for (const k of Object.keys(localStorage)) {
            if (k.startsWith(prefix)) keysToRemove.push(k);
          }
        }
        for (const k of keysToRemove) localStorage.removeItem(k);
      }
    } catch {
      // Ignore
    }
  }

  _touchProfilePlaylistTimestamp(profileId, ts = Date.now()) {
    if (!profileId || profileId === 'active') return;
    const profiles = this.getProfiles();
    const idx = profiles.findIndex(p => p.id === profileId);
    if (idx >= 0) {
      profiles[idx] = { ...profiles[idx], updatedAt: ts, playlistUpdatedAt: ts };
      this.saveProfiles(profiles);
    }
  }

  // --- PLAYLIST CACHE (POR PERFIL) ---
  async savePlaylist(playlistData, profileId = null) {
    await this.initPromise;
    const targetKey = profileId || this.getActiveProfileId() || 'active';
    const nowTs = Date.now();

    if (this.db) {
      const allItems = Array.isArray(playlistData?.items) ? playlistData.items : [];
      const useChunking = allItems.length > PLAYLIST_CHUNK_SIZE;
      return new Promise((resolve) => {
        const tx = this.db.transaction([STORE_PLAYLIST], 'readwrite');
        const store = tx.objectStore(STORE_PLAYLIST);
        const writeRecords = (prevChunkCount = 0) => {
          if (useChunking) {
            const chunkCount = Math.ceil(allItems.length / PLAYLIST_CHUNK_SIZE);
            store.put({
              id: targetKey,
              ...playlistData,
              items: [],
              chunkCount,
              totalItems: allItems.length,
              updatedAt: nowTs
            });
            for (let i = 0; i < chunkCount; i++) {
              const start = i * PLAYLIST_CHUNK_SIZE;
              store.put({
                id: `${targetKey}__chunk_${i}`,
                parentId: targetKey,
                index: i,
                items: allItems.slice(start, start + PLAYLIST_CHUNK_SIZE)
              });
            }
            for (let i = chunkCount; i < prevChunkCount; i++) {
              store.delete(`${targetKey}__chunk_${i}`);
            }
          } else {
            store.put({ id: targetKey, ...playlistData, chunkCount: 0, updatedAt: nowTs });
            for (let i = 0; i < prevChunkCount; i++) {
              store.delete(`${targetKey}__chunk_${i}`);
            }
          }
        };

        const prevReq = store.get(targetKey);
        prevReq.onsuccess = () => writeRecords(Number(prevReq.result?.chunkCount) || 0);
        prevReq.onerror = () => writeRecords(0);
        tx.oncomplete = () => {
          this._touchProfilePlaylistTimestamp(targetKey, nowTs);
          resolve(true);
        };
        tx.onerror = () => resolve(false);
      });
    }

    try {
      const light = {
        name: playlistData.name,
        epgUrl: playlistData.epgUrl,
        summary: playlistData.summary,
        itemsCount: playlistData.items?.length || 0
      };
      localStorage.setItem(`fluistream_playlist_meta_${targetKey}`, JSON.stringify(light));
      this._touchProfilePlaylistTimestamp(targetKey, nowTs);
    } catch {
      // Quota exceeded
    }
  }

  async loadPlaylist(profileId = null) {
    await this.initPromise;
    const targetKey = profileId || this.getActiveProfileId() || 'active';

    if (this.db) {
      return new Promise((resolve) => {
        const tx = this.db.transaction([STORE_PLAYLIST], 'readonly');
        const store = tx.objectStore(STORE_PLAYLIST);
        const resolveRecord = (record, keyUsed) => {
          if (!record) {
            resolve(null);
            return;
          }
          const chunkCount = Number(record.chunkCount) || 0;
          if (chunkCount <= 0) {
            resolve(record);
            return;
          }
          const loadedChunks = new Array(chunkCount);
          let remaining = chunkCount;
          let failed = false;
          for (let i = 0; i < chunkCount; i++) {
            const cReq = store.get(`${keyUsed}__chunk_${i}`);
            cReq.onsuccess = () => {
              if (failed) return;
              loadedChunks[i] = Array.isArray(cReq.result?.items) ? cReq.result.items : [];
              remaining--;
              if (remaining === 0) {
                const mergedItems = [];
                for (let j = 0; j < chunkCount; j++) {
                  const part = loadedChunks[j];
                  for (let k = 0; k < part.length; k++) {
                    mergedItems.push(part[k]);
                  }
                }
                resolve({ ...record, items: mergedItems });
              }
            };
            cReq.onerror = () => {
              if (failed) return;
              failed = true;
              resolve({ ...record, items: [] });
            };
          }
        };

        const req = store.get(targetKey);
        req.onsuccess = () => {
          if (req.result) {
            resolveRecord(req.result, targetKey);
          } else if (targetKey !== 'active') {
            // Fallback para chave 'active'
            const fallbackReq = store.get('active');
            fallbackReq.onsuccess = () => resolveRecord(fallbackReq.result || null, 'active');
            fallbackReq.onerror = () => resolve(null);
          } else {
            resolve(null);
          }
        };
        req.onerror = () => resolve(null);
      });
    }
    return null;
  }

  // --- EPG CACHE (POR PERFIL) ---
  async saveEpg(rawXml, profileId = null) {
    await this.initPromise;
    if (rawXml === null || rawXml === undefined) return;
    if (
      typeof rawXml === 'string' &&
      rawXml.length > 8_000_000 &&
      typeof window !== 'undefined' &&
      window.androidBridge?.isLowMemoryDevice?.()
    ) {
      return false;
    }
    const targetKey = profileId ? `epg_${profileId}` : (this.getActiveProfileId() ? `epg_${this.getActiveProfileId()}` : 'active_xml');

    if (this.db) {
      return new Promise((resolve) => {
        const tx = this.db.transaction([STORE_EPG], 'readwrite');
        const store = tx.objectStore(STORE_EPG);
        if (rawXml === '') {
          store.delete(targetKey);
        } else {
          store.put({ id: targetKey, xml: rawXml, updatedAt: Date.now() });
        }
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
      });
    }
  }

  async loadEpgRecord(profileId = null) {
    await this.initPromise;
    const targetKey = profileId ? `epg_${profileId}` : (this.getActiveProfileId() ? `epg_${this.getActiveProfileId()}` : 'active_xml');

    if (this.db) {
      return new Promise((resolve) => {
        const tx = this.db.transaction([STORE_EPG], 'readonly');
        const store = tx.objectStore(STORE_EPG);
        const req = store.get(targetKey);
        req.onsuccess = () => {
          if (req.result && req.result.xml) {
            resolve({ xml: req.result.xml, updatedAt: Number(req.result.updatedAt) || 0 });
          } else if (targetKey !== 'active_xml') {
            const fb = store.get('active_xml');
            fb.onsuccess = () => resolve(fb.result && fb.result.xml ? { xml: fb.result.xml, updatedAt: Number(fb.result.updatedAt) || 0 } : null);
            fb.onerror = () => resolve(null);
          } else {
            resolve(null);
          }
        };
        req.onerror = () => resolve(null);
      });
    }
    return null;
  }

  async loadEpg(profileId = null) {
    const rec = await this.loadEpgRecord(profileId);
    return rec ? rec.xml : null;
  }

  // --- FAVORITOS (LocalStorage) ---
  getFavorites() {
    try {
      const activeId = this.getActiveProfileId() || 'default';
      const data = localStorage.getItem(`fluistream_favorites_${activeId}`) || localStorage.getItem('fluistream_favorites');
      return data ? JSON.parse(data) : [];
    } catch {
      return [];
    }
  }

  saveFavorites(favorites) {
    try {
      const activeId = this.getActiveProfileId() || 'default';
      localStorage.setItem(`fluistream_favorites_${activeId}`, JSON.stringify(favorites));
    } catch {
      // Ignore
    }
  }

  toggleFavorite(itemId) {
    const list = this.getFavorites();
    const idx = list.indexOf(itemId);
    if (idx >= 0) {
      list.splice(idx, 1);
    } else {
      list.push(itemId);
    }
    this.saveFavorites(list);
    return list.includes(itemId);
  }

  isFavorite(itemId) {
    const list = this.getFavorites();
    return list.includes(itemId);
  }

  // --- VISTOS / ASSISTIDOS (POR PERFIL) ---
  _getWatchedKey(profileId = null) {
    const activeId = profileId || this.getActiveProfileId() || 'default';
    return `fluistream_watched_${activeId}`;
  }

  getWatched(profileId = null) {
    try {
      const data = localStorage.getItem(this._getWatchedKey(profileId));
      const parsed = data ? JSON.parse(data) : [];
      return Array.isArray(parsed) ? parsed.filter(id => id !== null && id !== undefined && String(id) !== '').map(String) : [];
    } catch {
      return [];
    }
  }

  saveWatched(watchedList, profileId = null) {
    try {
      const deduped = Array.from(new Set(
        (Array.isArray(watchedList) ? watchedList : [])
          .filter(id => id !== null && id !== undefined && String(id) !== '')
          .map(String)
      ));
      localStorage.setItem(this._getWatchedKey(profileId), JSON.stringify(deduped));
      return deduped;
    } catch {
      return [];
    }
  }

  isWatched(itemId, profileId = null) {
    if (!itemId) return false;
    return this.getWatched(profileId).includes(String(itemId));
  }

  setWatched(itemId, watched = true, profileId = null) {
    if (!itemId) return false;
    const idStr = String(itemId);
    const set = new Set(this.getWatched(profileId));
    if (watched) set.add(idStr);
    else set.delete(idStr);
    this.saveWatched(Array.from(set), profileId);
    return Boolean(watched);
  }

  toggleWatched(itemId, profileId = null) {
    if (!itemId) return false;
    const next = !this.isWatched(itemId, profileId);
    return this.setWatched(itemId, next, profileId);
  }

  setManyWatched(itemIds, watched = true, profileId = null) {
    const set = new Set(this.getWatched(profileId));
    const list = Array.isArray(itemIds) ? itemIds : [];
    for (let i = 0; i < list.length; i++) {
      const raw = list[i];
      if (raw === null || raw === undefined || String(raw) === '') continue;
      if (watched) set.add(String(raw));
      else set.delete(String(raw));
    }
    return this.saveWatched(Array.from(set), profileId);
  }

  areAllWatched(itemIds, profileId = null) {
    const valid = (Array.isArray(itemIds) ? itemIds : [])
      .filter(id => id !== null && id !== undefined && String(id) !== '')
      .map(String);
    if (valid.length === 0) return false;
    const watchedSet = new Set(this.getWatched(profileId));
    return valid.every(id => watchedSet.has(id));
  }

  countWatched(itemIds, profileId = null) {
    const valid = (Array.isArray(itemIds) ? itemIds : [])
      .filter(id => id !== null && id !== undefined && String(id) !== '')
      .map(String);
    if (valid.length === 0) return 0;
    const watchedSet = new Set(this.getWatched(profileId));
    let count = 0;
    for (let i = 0; i < valid.length; i++) {
      if (watchedSet.has(valid[i])) count++;
    }
    return count;
  }

  // --- RECENTES ---
  getHistoryLimit() {
    const raw = parseInt(this.getSettings()?.historyLimit, 10);
    return Number.isFinite(raw) ? Math.max(0, Math.min(500, raw)) : 30;
  }

  getRecents() {
    try {
      const limit = this.getHistoryLimit();
      if (limit <= 0) return [];
      const activeId = this.getActiveProfileId() || 'default';
      const data = localStorage.getItem(`fluistream_recents_${activeId}`) || localStorage.getItem('fluistream_recents');
      const list = data ? JSON.parse(data) : [];
      if (!Array.isArray(list)) return [];
      return list.slice(0, limit);
    } catch {
      return [];
    }
  }

  addRecent(item) {
    if (!item || !item.url) return;
    try {
      const limit = this.getHistoryLimit();
      if (limit <= 0) return;
      const activeId = this.getActiveProfileId() || 'default';
      const raw = localStorage.getItem(`fluistream_recents_${activeId}`) || localStorage.getItem('fluistream_recents');
      let recents = [];
      try { recents = raw ? JSON.parse(raw) : []; } catch { recents = []; }
      if (!Array.isArray(recents)) recents = [];
      recents = recents.filter(x => x.url !== item.url);
      recents.unshift({
        id: item.id,
        name: item.name,
        logo: item.logo,
        group: item.group,
        type: item.type,
        url: item.url,
        playedAt: Date.now()
      });
      if (recents.length > limit) recents = recents.slice(0, limit);
      localStorage.setItem(`fluistream_recents_${activeId}`, JSON.stringify(recents));
    } catch {
      // Ignore
    }
  }

  clearRecents(includeProgress = true) {
    try {
      const activeId = this.getActiveProfileId() || 'default';
      localStorage.removeItem(`fluistream_recents_${activeId}`);
      localStorage.removeItem('fluistream_recents_default');
      localStorage.removeItem('fluistream_recents');
      if (typeof localStorage !== 'undefined') {
        const keys = [];
        if (typeof localStorage.length === 'number' && typeof localStorage.key === 'function') {
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && (k.startsWith('fluistream_recents') || (includeProgress && k.startsWith('fluistream_watch_progress_')))) {
              keys.push(k);
            }
          }
        } else {
          for (const k of Object.keys(localStorage)) {
            if (k.startsWith('fluistream_recents') || (includeProgress && k.startsWith('fluistream_watch_progress_'))) {
              keys.push(k);
            }
          }
        }
        for (const k of keys) localStorage.removeItem(k);
      }
    } catch {
      // Ignore
    }
  }

  // --- FONTES EPG (MULTI-SOURCE POR PERFIL) ---
  getEpgSources(profileId = null) {
    try {
      const targetId = profileId || this.getActiveProfileId() || 'default';
      const data = localStorage.getItem(`fluistream_epg_sources_${targetId}`);
      return data ? JSON.parse(data) : [];
    } catch {
      return [];
    }
  }

  saveEpgSources(sources, profileId = null) {
    try {
      const targetId = profileId || this.getActiveProfileId() || 'default';
      localStorage.setItem(`fluistream_epg_sources_${targetId}`, JSON.stringify(Array.isArray(sources) ? sources : []));
    } catch {
      // Ignore
    }
  }

  // --- NOTIFICAÇÕES ---
  getNotifications() {
    try {
      const data = localStorage.getItem('fluistream_notifications');
      return data ? JSON.parse(data) : [];
    } catch {
      return [];
    }
  }

  addNotification(n) {
    if (!n || typeof n !== 'object') return null;
    try {
      const list = this.getNotifications();
      const entry = {
        id: n.id || `notif_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        type: n.type || 'info',
        title: n.title || '',
        message: n.message || '',
        read: Boolean(n.read),
        createdAt: n.createdAt || Date.now(),
        ...n
      };
      list.unshift(entry);
      if (list.length > 50) list.length = 50;
      localStorage.setItem('fluistream_notifications', JSON.stringify(list));
      return entry;
    } catch {
      return null;
    }
  }

  clearNotifications() {
    try {
      localStorage.removeItem('fluistream_notifications');
    } catch {
      // Ignore
    }
  }

  // --- PROGRESSO DE REPRODUÇÃO (CONTINUAR ASSISTINDO POR PERFIL) ---
  _getWatchProgressKey(itemId, profileId = null) {
    const pid = profileId || this.getActiveProfileId() || 'default';
    return `fluistream_watch_progress_${pid}_${itemId}`;
  }

  getWatchProgress(itemId, profileId = null) {
    if (!itemId) return null;
    try {
      const pid = profileId || this.getActiveProfileId() || 'default';
      const data = localStorage.getItem(this._getWatchProgressKey(itemId, pid));
      if (data) return JSON.parse(data);
      if (pid === 'default') {
        const legacy = localStorage.getItem(`fluistream_watch_progress_${itemId}`);
        return legacy ? JSON.parse(legacy) : null;
      }
      return null;
    } catch {
      return null;
    }
  }

  saveWatchProgress(itemId, posSec, durSec, profileId = null) {
    if (!itemId) return null;
    try {
      const pos = Math.max(0, Number(posSec) || 0);
      const dur = Math.max(0, Number(durSec) || 0);
      const percent = dur > 0 ? Math.min(100, Math.round((pos / dur) * 100)) : 0;
      const entry = {
        itemId,
        posSec: pos,
        durSec: dur,
        percent,
        updatedAt: Date.now()
      };
      localStorage.setItem(this._getWatchProgressKey(itemId, profileId), JSON.stringify(entry));
      return entry;
    } catch {
      return null;
    }
  }

  clearWatchProgress(itemId, profileId = null) {
    if (!itemId) return;
    try {
      const pid = profileId || this.getActiveProfileId() || 'default';
      localStorage.removeItem(this._getWatchProgressKey(itemId, pid));
      if (pid === 'default') {
        localStorage.removeItem(`fluistream_watch_progress_${itemId}`);
      }
    } catch {
      // Ignore
    }
  }

  // --- CACHE PERSISTENTE DE NOTAS IMDb (FILMES/SÉRIES) ---
  _loadRatingsMap() {
    try {
      const raw = localStorage.getItem('fluistream_imdb_ratings_v1');
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
    } catch {
      return {};
    }
  }

  getCachedRating(key) {
    if (!key) return '';
    try {
      const map = this._loadRatingsMap();
      return typeof map[key] === 'string' ? map[key] : '';
    } catch {
      return '';
    }
  }

  setCachedRating(key, rating) {
    if (!key) return;
    const num = Number(String(rating ?? '').trim().replace(',', '.'));
    if (!Number.isFinite(num) || num <= 0 || num > 10) return;
    const formatted = Math.min(10, num).toFixed(1);
    try {
      const map = this._loadRatingsMap();
      if (key in map) delete map[key];
      map[key] = formatted;
      const keys = Object.keys(map);
      if (keys.length > 2000) {
        for (let i = 0; i < keys.length - 2000; i++) {
          delete map[keys[i]];
        }
      }
      localStorage.setItem('fluistream_imdb_ratings_v1', JSON.stringify(map));
    } catch {
      // Ignore quota errors
    }
  }

  isResumableProgress(progress) {
    return isResumableProgress(progress);
  }

  // --- CONFIGURAÇÕES DO PERFIL / APLICAÇÃO ---
  getSettings() {
    const defaults = {
      corsProxy: '',
      volume: 0.8,
      aspectRatio: 'auto',
      imageBoost: 'off',
      streamMode: 'auto',
      playerEngine: 'vlc',
      preferEmbeddedEpg: true,
      timeFormat: '24h',
      deviceMode: 'auto',
      autoRefresh: false,
      autoRefreshIntervalHours: 24,
      onboardingCompleted: false,
      autoPlayNext: true,
      autoReconnect: true,
      autoReconnectMaxRetries: 0,
      epgTimeshift: 0,
      historyLimit: 30,
      parentalPinHash: ''
    };
    try {
      const activeProfile = this.getActiveProfile();
      const globalData = localStorage.getItem('fluistream_settings');
      const globalCfg = globalData ? JSON.parse(globalData) : {};
      const parsedLimit = parseInt(globalCfg.historyLimit, 10);
      const rawInterval = activeProfile?.autoRefreshIntervalHours ?? globalCfg.autoRefreshIntervalHours;
      const parsedInterval = parseInt(rawInterval, 10);
      const parsedMaxRetries = parseInt(globalCfg.autoReconnectMaxRetries, 10);

      return {
        corsProxy: activeProfile?.corsProxy ?? globalCfg.corsProxy ?? defaults.corsProxy,
        volume: globalCfg.volume ?? defaults.volume,
        aspectRatio: globalCfg.aspectRatio ?? defaults.aspectRatio,
        imageBoost: activeProfile?.imageBoost ?? globalCfg.imageBoost ?? defaults.imageBoost,
        streamMode: activeProfile?.streamMode ?? globalCfg.streamMode ?? defaults.streamMode,
        playerEngine: activeProfile?.playerEngine ?? globalCfg.playerEngine ?? defaults.playerEngine,
        preferEmbeddedEpg: activeProfile?.preferEmbeddedEpg ?? globalCfg.preferEmbeddedEpg ?? defaults.preferEmbeddedEpg,
        timeFormat: globalCfg.timeFormat ?? defaults.timeFormat,
        deviceMode: globalCfg.deviceMode ?? defaults.deviceMode,
        autoRefresh: activeProfile?.autoRefresh ?? globalCfg.autoRefresh ?? defaults.autoRefresh,
        autoRefreshIntervalHours: Number.isFinite(parsedInterval) ? Math.max(1, Math.min(168, parsedInterval)) : defaults.autoRefreshIntervalHours,
        onboardingCompleted: Boolean(globalCfg.onboardingCompleted ?? defaults.onboardingCompleted),
        autoPlayNext: globalCfg.autoPlayNext ?? defaults.autoPlayNext,
        autoReconnect: globalCfg.autoReconnect !== undefined ? Boolean(globalCfg.autoReconnect) : defaults.autoReconnect,
        autoReconnectMaxRetries: Number.isFinite(parsedMaxRetries) ? Math.max(0, Math.min(999, parsedMaxRetries)) : defaults.autoReconnectMaxRetries,
        epgTimeshift: globalCfg.epgTimeshift ?? defaults.epgTimeshift,
        historyLimit: Number.isFinite(parsedLimit) ? Math.max(0, Math.min(500, parsedLimit)) : defaults.historyLimit,
        parentalPinHash: globalCfg.parentalPinHash ?? defaults.parentalPinHash
      };
    } catch {
      return defaults;
    }
  }

  shouldRefreshProfile(profile, now = Date.now()) {
    if (!profile || (profile.type !== 'xtream' && profile.type !== 'm3u_url')) {
      return false;
    }
    const cfg = this.getSettings();
    const autoRefreshEnabled = profile.autoRefresh !== undefined ? Boolean(profile.autoRefresh) : Boolean(cfg.autoRefresh);
    if (!autoRefreshEnabled) return false;
    const rawHours = profile.autoRefreshIntervalHours ?? cfg.autoRefreshIntervalHours ?? 24;
    const parsedHours = parseInt(rawHours, 10);
    const intervalHours = Number.isFinite(parsedHours) ? Math.max(1, Math.min(168, parsedHours)) : 24;
    const intervalMs = intervalHours * 3600 * 1000;
    const rawTs = profile.playlistUpdatedAt ?? profile.updatedAt;
    let updatedAtMs = NaN;
    if (typeof rawTs === 'number') {
      updatedAtMs = rawTs;
    } else if (typeof rawTs === 'string' && rawTs.trim() !== '') {
      updatedAtMs = /^\d+$/.test(rawTs.trim()) ? Number(rawTs.trim()) : Date.parse(rawTs);
    }
    if (!Number.isFinite(updatedAtMs)) return true;
    return (now - updatedAtMs) >= intervalMs;
  }

  saveSettings(settings) {
    try {
      const merged = { ...this.getSettings(), ...(settings || {}) };
      if (merged.historyLimit !== undefined) {
        const n = parseInt(merged.historyLimit, 10);
        merged.historyLimit = Number.isFinite(n) ? Math.max(0, Math.min(500, n)) : 30;
      }
      if (merged.autoRefreshIntervalHours !== undefined) {
        const hrs = parseInt(merged.autoRefreshIntervalHours, 10);
        merged.autoRefreshIntervalHours = Number.isFinite(hrs) ? Math.max(1, Math.min(168, hrs)) : 24;
      }
      merged.autoReconnect = Boolean(merged.autoReconnect);
      if (merged.autoReconnectMaxRetries !== undefined) {
        const retries = parseInt(merged.autoReconnectMaxRetries, 10);
        merged.autoReconnectMaxRetries = Number.isFinite(retries) ? Math.max(0, Math.min(999, retries)) : 0;
      }
      localStorage.setItem('fluistream_settings', JSON.stringify(merged));
      if (settings?.historyLimit !== undefined) {
        if (merged.historyLimit === 0) {
          this.clearRecents(false);
        } else {
          const activeId = this.getActiveProfileId() || 'default';
          const raw = localStorage.getItem(`fluistream_recents_${activeId}`);
          if (raw) {
            try {
              const list = JSON.parse(raw);
              if (Array.isArray(list) && list.length > merged.historyLimit) {
                localStorage.setItem(`fluistream_recents_${activeId}`, JSON.stringify(list.slice(0, merged.historyLimit)));
              }
            } catch {}
          }
        }
      }
      // Se há perfil ativo, sincroniza configurações individuais do perfil
      const activeProfile = this.getActiveProfile();
      if (activeProfile) {
        if (settings?.streamMode) activeProfile.streamMode = settings.streamMode;
        if (settings?.playerEngine) activeProfile.playerEngine = settings.playerEngine;
        if (settings?.imageBoost) activeProfile.imageBoost = settings.imageBoost;
        if (settings?.corsProxy !== undefined) activeProfile.corsProxy = settings.corsProxy;
        if (settings?.autoRefresh !== undefined) activeProfile.autoRefresh = Boolean(merged.autoRefresh);
        if (settings?.autoRefreshIntervalHours !== undefined) activeProfile.autoRefreshIntervalHours = merged.autoRefreshIntervalHours;
        this.saveProfile(activeProfile);
      }
      return merged;
    } catch {
      return null;
    }
  }

  // --- LIMPAR TUDO ---
  async clearAll() {
    await this.initPromise;
    if (this.db) {
      const tx = this.db.transaction([STORE_PLAYLIST, STORE_EPG], 'readwrite');
      tx.objectStore(STORE_PLAYLIST).clear();
      tx.objectStore(STORE_EPG).clear();
    }

    const profileIds = this.getProfiles().map(p => p.id).filter(Boolean);
    const activeId = this.getActiveProfileId();
    if (activeId && !profileIds.includes(activeId)) profileIds.push(activeId);
    profileIds.push('default', 'active');

    for (const id of profileIds) {
      localStorage.removeItem(`fluistream_favorites_${id}`);
      localStorage.removeItem(`fluistream_watched_${id}`);
      localStorage.removeItem(`fluistream_recents_${id}`);
      localStorage.removeItem(`fluistream_playlist_meta_${id}`);
      localStorage.removeItem(`fluistream_epg_sources_${id}`);
    }

    localStorage.removeItem('fluistream_profiles');
    localStorage.removeItem('fluistream_active_profile_id');
    localStorage.removeItem('fluistream_favorites');
    localStorage.removeItem('fluistream_recents');
    localStorage.removeItem('fluistream_playlist_meta');
    localStorage.removeItem('fluistream_settings');
    localStorage.removeItem('fluistream_notifications');
    localStorage.removeItem('fluistream_image_boost');
    localStorage.removeItem('fluistream_imdb_ratings_v1');

    if (typeof localStorage !== 'undefined' && typeof localStorage.length === 'number' && typeof localStorage.key === 'function') {
      const dynamicPrefixes = [
        'fluistream_favorites_',
        'fluistream_watched_',
        'fluistream_recents_',
        'fluistream_playlist_meta_',
        'fluistream_epg_sources_',
        'fluistream_watch_progress_'
      ];
      const toRemove = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && dynamicPrefixes.some(prefix => key.startsWith(prefix))) {
          toRemove.push(key);
        }
      }
      for (const key of toRemove) {
        localStorage.removeItem(key);
      }
    }
  }
}

export function buildRatingCacheKey(entry, isSeries = false) {
  if (!entry || typeof entry !== 'object') return '';
  const kind = (isSeries || entry.type === 'series') ? 'series' : 'movie';
  const rawTitle = (isSeries ? (entry.seriesTitle || entry.name) : (entry.name || entry.seriesTitle)) || '';
  const norm = String(rawTitle).toLowerCase().trim();
  return norm ? `${kind}:${norm}` : '';
}

export function isResumableProgress(progress) {
  if (!progress || typeof progress !== 'object') return false;
  const posSec = Number(progress.posSec) || 0;
  const durSec = Number(progress.durSec) || 0;
  if (posSec < 10) return false;
  if (durSec > 0 && (posSec / durSec) >= 0.95) return false;
  return true;
}

export const storage = new StorageService();
