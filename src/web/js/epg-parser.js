/**
 * FluiStream — XMLTV EPG Parser & High-Performance Program Schedule Manager
 * Parsing ultra-rápido de guias XMLTV com indexação reversa multi-apelidos (display-name).
 * Suporta canais com dezenas de variantes (FHD, HD, 4K, SD, etc.) e correspondência O(1).
 */

export class EPGParser {
  static _NAMED_ENTITIES = {
    apos: "'",
    quot: '"',
    lt: '<',
    gt: '>',
    amp: '&',
    nbsp: ' ',
    ndash: '–',
    mdash: '—',
    hellip: '…',
    lsquo: '‘',
    rsquo: '’',
    ldquo: '“',
    rdquo: '”',
    laquo: '«',
    raquo: '»',
    bull: '•',
    middot: '·',
    copy: '©',
    reg: '®',
    trade: '™',
    deg: '°',
    plusmn: '±',
    times: '×',
    divide: '÷',
    euro: '€',
    pound: '£',
    yen: '¥',
    cent: '¢',
    iexcl: '¡',
    iquest: '¿',
    ordm: 'º',
    ordf: 'ª',
    sect: '§',
    aacute: 'á', Aacute: 'Á',
    agrave: 'à', Agrave: 'À',
    acirc: 'â', Acirc: 'Â',
    atilde: 'ã', Atilde: 'Ã',
    auml: 'ä', Auml: 'Ä',
    ccedil: 'ç', Ccedil: 'Ç',
    eacute: 'é', Eacute: 'É',
    egrave: 'è', Egrave: 'È',
    ecirc: 'ê', Ecirc: 'Ê',
    euml: 'ë', Euml: 'Ë',
    iacute: 'í', Iacute: 'Í',
    igrave: 'ì', Igrave: 'Ì',
    icirc: 'î', Icirc: 'Î',
    iuml: 'ï', Iuml: 'Ï',
    ntilde: 'ñ', Ntilde: 'Ñ',
    oacute: 'ó', Oacute: 'Ó',
    ograve: 'ò', Ograve: 'Ò',
    ocirc: 'ô', Ocirc: 'Ô',
    otilde: 'õ', Otilde: 'Õ',
    ouml: 'ö', Ouml: 'Ö',
    uacute: 'ú', Uacute: 'Ú',
    ugrave: 'ù', Ugrave: 'Ù',
    ucirc: 'û', Ucirc: 'Û',
    uuml: 'ü', Uuml: 'Ü',
    yacute: 'ý', Yacute: 'Ý',
    yuml: 'ÿ', Yuml: 'Ÿ',
    szlig: 'ß'
  };

  static _WIN1252_C1 = {
    128: '€', 130: '‚', 131: 'ƒ', 132: '„', 133: '…', 134: '†', 135: '‡',
    136: 'ˆ', 137: '‰', 138: 'Š', 139: '‹', 140: 'Œ', 142: 'Ž', 145: '‘',
    146: '’', 147: '“', 148: '”', 149: '•', 150: '–', 151: '—', 152: '˜',
    153: '™', 154: 'š', 155: '›', 156: 'œ', 158: 'ž', 159: 'Ÿ'
  };

  /**
   * Decodifica entidades XML/HTML (nomeadas, decimais, hexadecimais e duplamente codificadas)
   * e remove wrappers <![CDATA[...]]> de textos vindos do XMLTV.
   */
  static decodeXmlEntities(str) {
    if (!str || typeof str !== 'string') return '';
    let text = str.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
    if (!text.includes('&')) return text;

    const entityRe = /&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g;
    for (let pass = 0; pass < 2; pass++) {
      if (!text.includes('&')) break;
      const next = text.replace(entityRe, (match, hex, dec, named) => {
        if (hex !== undefined || dec !== undefined) {
          const cp = hex !== undefined ? parseInt(hex, 16) : parseInt(dec, 10);
          if (cp >= 128 && cp <= 159) {
            return EPGParser._WIN1252_C1[cp] || '';
          }
          if (cp >= 0xD800 && cp <= 0xDFFF) {
            return '';
          }
          if (cp < 32 && cp !== 9 && cp !== 10 && cp !== 13) {
            return '';
          }
          if (cp >= 1 && cp <= 0x10FFFF) {
            try { return String.fromCodePoint(cp); } catch { return match; }
          }
          return match;
        }
        if (Object.prototype.hasOwnProperty.call(EPGParser._NAMED_ENTITIES, named)) {
          return EPGParser._NAMED_ENTITIES[named];
        }
        return match;
      });
      if (next === text) break;
      text = next;
    }
    return text;
  }

  constructor() {
    this.channels = new Map(); // id -> { id, name, icon }
    this.nameIndex = new Map(); // normalized_alias -> channelId
    this.programmes = new Map(); // channelId -> [{ title, desc, start, stop, category }]
    this.timeshiftHours = 0;
  }

  /**
   * Configura deslocamento de horário (em horas, ex: -12 a +12) aplicado nas consultas
   */
  setTimeshift(hours) {
    const parsed = Number(hours);
    this.timeshiftHours = Number.isFinite(parsed) ? parsed : 0;
    return this.timeshiftHours;
  }

  /**
   * Converte string de data XMLTV 'YYYYMMDDHHMMSS +ZZZZ' para objeto Date
   * Exemplo: '20261111220000 -0300' ou '20261111190000 +0000'
   */
  static parseXmltvDate(dateStr) {
    if (!dateStr || typeof dateStr !== 'string') return null;
    const clean = dateStr.trim();

    // Regex para YYYY MM DD HH mm ss opcionalmente com fuso (+/-HHMM)
    const match = clean.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\s*([+-]\d{4}))?/);
    if (!match) {
      const fallback = new Date(clean);
      return isNaN(fallback.getTime()) ? null : fallback;
    }

    const year = parseInt(match[1], 10);
    const month = parseInt(match[2], 10) - 1;
    const day = parseInt(match[3], 10);
    const hour = parseInt(match[4], 10);
    const min = parseInt(match[5], 10);
    const sec = parseInt(match[6], 10);
    const tz = match[7];

    if (tz) {
      const sign = tz[0] === '-' ? -1 : 1;
      const tzHours = parseInt(tz.substring(1, 3), 10);
      const tzMins = parseInt(tz.substring(3, 5), 10);
      const offsetMinutes = sign * (tzHours * 60 + tzMins);

      // Criar data UTC ajustando pelo fuso do EPG
      const utcMs = Date.UTC(year, month, day, hour, min, sec) - (offsetMinutes * 60 * 1000);
      return new Date(utcMs);
    }

    return new Date(year, month, day, hour, min, sec);
  }

  /**
   * Normaliza chave de nome para busca agnóstica a símbolos, acentos e maiúsculas
   */
  static normalizeKey(str) {
    if (!str || typeof str !== 'string') return '';
    return str
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]/g, '');
  }

  /**
   * Remove sufixos comuns de qualidade / codec de nomes de canais
   */
  static stripQuality(str) {
    if (!str || typeof str !== 'string') return '';
    return str
      .replace(/\[\s*(?:fhd|uhd|4k|hd|sd|hevc|h265|h264|1080p|720p)\s*\]/gi, ' ')
      .replace(/\(\s*(?:fhd|uhd|4k|hd|sd|hevc|h265|h264|1080p|720p)\s*\)/gi, ' ')
      .replace(/\b(?:fhd|uhd|4k|hd|sd|hevc|h265|h264|1080p|720p)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Faz o parsing ultra-rápido do XMLTV em string
   * @param {string} xmlString Conteúdo XMLTV
   * @returns {EPGParser} Instância com canais e programas populados
   */
  parse(xmlString) {
    this.channels.clear();
    this.nameIndex.clear();
    this.programmes.clear();

    this._ingestXml(xmlString);
    this._sortAndDedupeProgrammes();

    return this;
  }

  /**
   * Mescla múltiplas fontes XMLTV em uma única grade EPG
   * @param {string[]|string} xmlStrings Lista de conteúdos XMLTV
   * @returns {EPGParser} Instância com canais e programas mesclados
   */
  mergeXml(xmlStrings) {
    this.channels.clear();
    this.nameIndex.clear();
    this.programmes.clear();

    const list = Array.isArray(xmlStrings) ? xmlStrings : [xmlStrings];
    for (const xml of list) {
      this._ingestXml(xml);
    }
    this._sortAndDedupeProgrammes();

    return this;
  }

  _ingestXml(xmlString) {
    if (!xmlString || typeof xmlString !== 'string') return;

    // 1. Parsing de Canais e indexação de todos os <display-name>
    const chRegex = /<channel\s+id=["']([^"']+)["'][^>]*>([\s\S]*?)<\/channel>/gi;
    let chMatch;
    while ((chMatch = chRegex.exec(xmlString)) !== null) {
      const id = EPGParser.decodeXmlEntities(chMatch[1]);
      const body = chMatch[2];
      const iconMatch = body.match(/<icon\s+src=["']([^"']+)["']/i);
      const icon = iconMatch ? EPGParser.decodeXmlEntities(iconMatch[1]) : '';

      const names = [];
      const nameRegex = /<display-name[^>]*>([\s\S]*?)<\/display-name>/gi;
      let nm;
      while ((nm = nameRegex.exec(body)) !== null) {
        const decodedName = EPGParser.decodeXmlEntities(nm[1]).trim();
        if (decodedName) names.push(decodedName);
      }

      const existing = this.channels.get(id);
      if (existing) {
        const mergedNames = Array.from(new Set([...existing.names, ...names]));
        existing.names = mergedNames;
        if (!existing.icon && icon) existing.icon = icon;
        if (existing.name === id && names[0]) existing.name = names[0];
      } else {
        const primaryName = names[0] || id;
        this.channels.set(id, { id, name: primaryName, names, icon });
      }

      // Indexa o ID original e normalizado
      this.nameIndex.set(id.toLowerCase(), id);
      const cleanId = EPGParser.normalizeKey(id);
      if (cleanId) this.nameIndex.set(cleanId, id);

      // Indexa cada um dos display-names / aliases do canal
      for (const n of names) {
        const cleanName = EPGParser.normalizeKey(n);
        if (cleanName) {
          this.nameIndex.set(cleanName, id);
        }
        const stripped = EPGParser.normalizeKey(EPGParser.stripQuality(n));
        if (stripped && !this.nameIndex.has(stripped)) {
          this.nameIndex.set(stripped, id);
        }
      }
    }

    // 2. Parsing de Programas (<programme start="..." stop="..." channel="...">)
    const isLargeXml = xmlString.length > 4_000_000;
    const nowMs = isLargeXml ? Date.now() : 0;
    const minWindowMs = nowMs - (14 * 3600 * 1000);
    const maxWindowMs = nowMs + (36 * 3600 * 1000);
    const prRegex = /<programme\s+([^>]*?)>([\s\S]*?)<\/programme>/gi;
    let prMatch;
    while ((prMatch = prRegex.exec(xmlString)) !== null) {
      const attrs = prMatch[1];
      const body = prMatch[2];

      const startM = attrs.match(/start=["']([^"']+)["']/i);
      const stopM = attrs.match(/stop=["']([^"']+)["']/i);
      const chM = attrs.match(/channel=["']([^"']+)["']/i);
      if (!startM || !stopM || !chM) continue;

      const channelId = EPGParser.decodeXmlEntities(chM[1]);
      const start = EPGParser.parseXmltvDate(startM[1]);
      const stop = EPGParser.parseXmltvDate(stopM[1]);
      if (!start || !stop) continue;

      if (isLargeXml) {
        if (stop.getTime() < minWindowMs || start.getTime() > maxWindowMs) continue;
      }

      const titleMatch = body.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const descMatch = body.match(/<desc[^>]*>([\s\S]*?)<\/desc>/i);
      const catMatch = body.match(/<category[^>]*>([\s\S]*?)<\/category>/i);

      const title = titleMatch ? (EPGParser.decodeXmlEntities(titleMatch[1]).trim() || 'Sem Título') : 'Sem Título';
      let desc = descMatch ? EPGParser.decodeXmlEntities(descMatch[1]).trim() : '';
      if (isLargeXml && desc.length > 240) {
        let end = 240;
        const lastCode = desc.charCodeAt(end - 1);
        if (lastCode >= 0xD800 && lastCode <= 0xDBFF) end -= 1;
        desc = `${desc.slice(0, end).trimEnd()}…`;
      }
      const category = catMatch ? EPGParser.decodeXmlEntities(catMatch[1]).trim() : '';

      if (!this.programmes.has(channelId)) {
        this.programmes.set(channelId, []);
      }

      this.programmes.get(channelId).push({
        title,
        desc,
        category,
        start,
        stop
      });
    }
  }

  _sortAndDedupeProgrammes() {
    for (const [channelId, progs] of this.programmes.entries()) {
      progs.sort((a, b) => a.start.getTime() - b.start.getTime());
      const seen = new Set();
      const deduped = [];
      for (const p of progs) {
        const key = `${p.start.getTime()}|${p.stop.getTime()}|${p.title}`;
        if (!seen.has(key)) {
          seen.add(key);
          deduped.push(p);
        }
      }
      this.programmes.set(channelId, deduped);
    }
  }

  /**
   * Resolve o ID canônico de canal pelo tvgId ou nome
   */
  resolveChannelId(tvgId, channelName = '') {
    // 1. tvgId exato em programmes
    if (tvgId && this.programmes.has(tvgId)) {
      return tvgId;
    }

    // 2. tvgId no índice de nomes
    if (tvgId) {
      const cleanTvg = EPGParser.normalizeKey(tvgId);
      if (this.nameIndex.has(cleanTvg)) {
        const id = this.nameIndex.get(cleanTvg);
        if (this.programmes.has(id)) return id;
      }
    }

    // 3. channelName direto no índice
    if (channelName) {
      const cleanName = EPGParser.normalizeKey(channelName);
      if (this.nameIndex.has(cleanName)) {
        const id = this.nameIndex.get(cleanName);
        if (this.programmes.has(id)) return id;
      }

      // 4. channelName sem tags de resolução (ex: FHD, HD, 4K)
      const strippedClean = EPGParser.normalizeKey(EPGParser.stripQuality(channelName));
      if (strippedClean && this.nameIndex.has(strippedClean)) {
        const id = this.nameIndex.get(strippedClean);
        if (this.programmes.has(id)) return id;
      }

      // 5. Varredura com prefixo/substring se necessário
      for (const [alias, id] of this.nameIndex.entries()) {
        if (alias.length >= 4 && (cleanName.includes(alias) || alias.includes(cleanName))) {
          if (this.programmes.has(id)) return id;
        }
      }
    }

    return null;
  }

  /**
   * Extrai selo de qualidade (4K, UHD, FHD, HD, SD) do nome do canal
   */
  static extractQualityBadge(channelName = '') {
    if (!channelName || typeof channelName !== 'string') return '';
    const match = channelName.match(/[\[(]?\b(4K|UHD|FHD|HD|SD)\b[\])]?/i);
    return match ? match[1].toUpperCase() : '';
  }

  /**
   * Obtém o ícone (<icon src="...">) do canal a partir do XMLTV por tvg-id ou nome
   */
  getChannelIcon(tvgId, channelName = '') {
    if (tvgId && this.channels.has(tvgId)) {
      const icon = this.channels.get(tvgId)?.icon;
      if (icon) return icon;
    }

    if (tvgId) {
      const cleanTvg = EPGParser.normalizeKey(tvgId);
      const id = this.nameIndex.get(cleanTvg);
      const icon = id ? this.channels.get(id)?.icon : '';
      if (icon) return icon;
    }

    if (channelName) {
      const cleanName = EPGParser.normalizeKey(channelName);
      const id = this.nameIndex.get(cleanName);
      if (id && this.channels.get(id)?.icon) {
        return this.channels.get(id).icon;
      }

      const strippedClean = EPGParser.normalizeKey(EPGParser.stripQuality(channelName));
      const strippedId = strippedClean ? this.nameIndex.get(strippedClean) : null;
      if (strippedId && this.channels.get(strippedId)?.icon) {
        return this.channels.get(strippedId).icon;
      }
    }

    return '';
  }

  /**
   * Encontra a lista de programas para um canal buscando por tvg-id ou nome
   */
  getChannelPrograms(tvgId, channelName = '') {
    const matchedId = this.resolveChannelId(tvgId, channelName);
    if (matchedId && this.programmes.has(matchedId)) {
      const progs = this.programmes.get(matchedId);
      if (!this.timeshiftHours) return progs;
      const shiftMs = this.timeshiftHours * 3600000;
      return progs.map(p => ({
        ...p,
        start: new Date(p.start.getTime() + shiftMs),
        stop: new Date(p.stop.getTime() + shiftMs)
      }));
    }
    return [];
  }

  /**
   * Obtém o programa em exibição no momento
   */
  getCurrentProgram(tvgId, channelName = '', now = new Date()) {
    const progs = this.getChannelPrograms(tvgId, channelName);
    if (!progs || progs.length === 0) return null;

    const nowTime = now.getTime();
    for (const p of progs) {
      if (nowTime >= p.start.getTime() && nowTime < p.stop.getTime()) {
        const totalDuration = p.stop.getTime() - p.start.getTime();
        const elapsed = nowTime - p.start.getTime();
        const progress = totalDuration > 0 ? Math.min(100, Math.max(0, Math.round((elapsed / totalDuration) * 100))) : 0;
        const remainingMinutes = Math.max(0, Math.round((p.stop.getTime() - nowTime) / 60000));

        return {
          ...p,
          progress,
          remainingMinutes,
          formattedStart: this.formatTime(p.start),
          formattedStop: this.formatTime(p.stop)
        };
      }
    }

    return null;
  }

  /**
   * Obtém linha do tempo do canal em janela [-pastHours, +futureHours] ao redor de `now`
   */
  getChannelTimeline(tvgId, channelName = '', now = new Date(), options = {}) {
    const progs = this.getChannelPrograms(tvgId, channelName);
    if (!progs || progs.length === 0) return { programs: [], currentIndex: -1 };

    const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
    const pastHours = Number.isFinite(Number(options.pastHours)) ? Number(options.pastHours) : 12;
    const futureHours = Number.isFinite(Number(options.futureHours)) ? Number(options.futureHours) : 36;
    const minMs = nowMs - pastHours * 3600000;
    const maxMs = nowMs + futureHours * 3600000;

    const filtered = progs.filter(p => p.stop.getTime() >= minMs && p.start.getTime() <= maxMs);
    const source = filtered.length > 0 ? filtered : progs;

    let liveIdx = -1;
    let firstFutureIdx = -1;
    const programs = source.map((p, index) => {
      const startMs = p.start.getTime();
      const stopMs = p.stop.getTime();
      const totalDuration = Math.max(0, stopMs - startMs);
      const isNow = nowMs >= startMs && nowMs < stopMs;
      const isPast = stopMs <= nowMs;
      const isFuture = startMs > nowMs;
      if (isNow && liveIdx === -1) liveIdx = index;
      if (isFuture && firstFutureIdx === -1) firstFutureIdx = index;

      const progress = isNow
        ? (totalDuration > 0 ? Math.min(100, Math.max(0, Math.round(((nowMs - startMs) / totalDuration) * 100))) : 0)
        : (isPast ? 100 : 0);
      const remainingMinutes = isNow ? Math.max(0, Math.round((stopMs - nowMs) / 60000)) : 0;

      return {
        ...p,
        index,
        startMs,
        stopMs,
        formattedStart: this.formatTime(p.start),
        formattedStop: this.formatTime(p.stop),
        durationMinutes: Math.max(1, Math.round(totalDuration / 60000)),
        isNow,
        isPast,
        isFuture,
        progress,
        remainingMinutes
      };
    });

    const currentIndex = liveIdx !== -1
      ? liveIdx
      : (firstFutureIdx !== -1 ? firstFutureIdx : Math.max(0, programs.length - 1));
    return { programs, currentIndex };
  }

  /**
   * Obtém os próximos programas agendados
   */
  getUpcomingPrograms(tvgId, channelName = '', limit = 5, now = new Date()) {
    const progs = this.getChannelPrograms(tvgId, channelName);
    if (!progs || progs.length === 0) return [];

    const nowTime = now.getTime();
    const upcoming = [];

    for (const p of progs) {
      if (p.start.getTime() > nowTime) {
        upcoming.push({
          ...p,
          formattedStart: this.formatTime(p.start),
          formattedStop: this.formatTime(p.stop)
        });
        if (upcoming.length >= limit) break;
      }
    }

    return upcoming;
  }

  /**
   * Verifica se há algum programa ativo ou futuro considerando o timeshift configurado
   */
  hasActiveOrUpcomingPrograms(now = new Date()) {
    const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
    if (!Number.isFinite(nowMs)) return false;
    const shiftMs = (this.timeshiftHours || 0) * 3600000;
    for (const progs of this.programmes.values()) {
      for (let i = progs.length - 1; i >= 0; i--) {
        if ((progs[i].stop.getTime() + shiftMs) > nowMs) {
          return true;
        }
      }
    }
    return false;
  }

  formatTime(date) {
    if (!date) return '';
    const h = String(date.getHours()).padStart(2, '0');
    const m = String(date.getMinutes()).padStart(2, '0');
    return `${h}:${m}`;
  }

  /**
   * Formata data curta estilo guia de TV (ex: "Qua 20/3")
   */
  formatShortDate(date, lang = 'pt-BR') {
    if (!date) return '';
    const d = date instanceof Date ? date : new Date(date);
    if (isNaN(d.getTime())) return '';
    let weekday = '';
    try {
      weekday = new Intl.DateTimeFormat(lang, { weekday: 'short' }).format(d).replace(/\.+$/, '');
      if (weekday) weekday = weekday.charAt(0).toUpperCase() + weekday.slice(1);
    } catch {
      const days = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
      weekday = days[d.getDay()] || '';
    }
    return `${weekday} ${d.getDate()}/${d.getMonth() + 1}`.trim();
  }
}
