/**
 * FluiStream — Main Application Controller (v2.0 Midnight Amber & Steel)
 * Coordena interface (8 telas), navegação espacial D-Pad, importação, EPG multi-fonte,
 * player, multi-screen, controle parental, notificações, perfis e séries.
 * Padrão Cesar Ovies Engineering Standards (PT/EN/ES, DWM Dark Mode, User-space)
 */

import { i18n } from './localization.js';
import { M3UParser, ItemType } from './m3u-parser.js';
import { EPGParser } from './epg-parser.js';
import { XtreamApi } from './xtream-api.js';
import { storage, buildRatingCacheKey } from './storage.js';
import { PROFILE_AVATARS, resolveProfileAvatarSrc } from './avatars.js';
import { VideoPlayerController, MultiScreenController, IMAGE_BOOST_MODES } from './player.js';
import { fetchRemoteText, probeImageUrlStatus } from './network.js';
import { UpdateChecker, getCurrentVersion, isNewerVersion } from './version.js';
import {
  resolveMediaMetadata,
  resolveOfficialCinemetaPoster,
  classifyImageLoadFailure,
  resolveTrailerPlayback,
  resolveKnownChannelLogo,
  normalizeLiveChannelKey,
  buildProxyLogoFallbackUrl,
  normalizeRating10,
  getRatingStarBreakdown
} from './media-metadata.js';

const PARENTAL_CATEGORY_RE = /(?:adult|xxx|18\+|\+18|porn|erotic|sexy|hentai|nsfw)/i;

class FluiStreamApp {
  constructor() {
    this.activeScreen = 'empty'; // 'empty' | 'home' | 'browse' | 'settings' | 'epg' | 'notifications' | 'multiscreen'
    this.previousScreen = 'home';
    this.currentView = ItemType.LIVE; // 'live' | 'movie' | 'series' | 'favorites' | 'history'
    this.playlist = {
      items: [],
      epgUrl: null,
      summary: { total: 0, live: 0, movies: 0, series: 0 },
      name: ''
    };
    this.epg = new EPGParser();
    this.multiScreen = new MultiScreenController();
    this.multiScreen.onSlotStateChange = (idx, state, detail) => this.handleMultiScreenSlotState(idx, state, detail);
    this.multiScreenLayout = '2x2';
    this.multiScreenSlots = [null, null, null, null];
    this.activeMultiSlot = 0;
    this.pendingSlotIndex = 0;
    this._activeMsRenderSig = '';

    this.selectedGroup = null;
    this.sidebarDrillMode = 'categories';
    this.sidebarSearchQuery = '';
    this.searchQuery = '';
    this.sortOrder = 'default';
    this.minRatingFilter = 0;
    this.currentPlayingItem = null;
    this.browseEpgMode = 'all';
    this.browseEpgAllLimit = 60;
    this._lastExtendedEpgSig = '';
    this.epgTimelineLimit = 60;
    this._indexedPlaylistRef = null;
    this._indexedPlaylistLen = -1;
    this._seriesCache = new Map();
    this._epgItemByChannelKey = new Map();
    this._epgDetailLookup = new Map();
    this._epgDetailSeq = 0;
    this._posterCacheMap = this._loadPosterCache();
    this._posterPreloadQueue = [];
    this._posterPreloadQueuedKeys = new Set();
    this._posterPreloadInFlight = 0;
    this._xtreamSeriesCoverMap = null;
    this._xtreamSeriesCoverProfileId = null;
    this._xtreamSeriesCoverPromise = null;
    this.PAGE_SIZE = 60;
    this.renderedCount = 0;
    this.currentFilteredItems = [];
    this.currentFilteredSeries = [];
    this.activeSeries = null;
    this.activeMovie = null;
    this.activeMovieMeta = null;
    this.selectedSeason = 1;
    this.isScrubbing = false;
    this.currentDuration = 0;
    this.lastProgressSaveAt = 0;
    this.parentalUnlocked = false;
    this.lastFocusedElement = null;
    this._playerIdleTimer = null;
    this._isPlayerPlaying = false;
    this._syncingProfileIds = new Set();
    this._loadedProfileId = null;
    this._loadedEpgProfileId = null;
    this._loadedEpgUpdatedAt = 0;
    this._epgRefreshPromises = new Map();
    this._preloadActiveProfilePromise = null;
    this._activeUpdateToastInfo = null;
    this._pendingUpdateToastInfo = null;
    this._dismissedUpdateVersion = null;
    this._updateToastReturnFocus = null;
    this._lastNonToastFocus = null;
    this._updateToastFlushTimer = null;
    this._hidingUpdateToast = false;
    this._pressedSidebarRow = null;
    this._detailModalLoadToken = 0;
    this._playerToolsReturnFocus = null;
    this._epgRankingDirty = false;
    this._skyEpgPrograms = [];
    this._skyEpgCurrentIndex = -1;
    this._skyEpgFocusIdx = 0;
    this._skyEpgChannelId = null;
    this._skyEpgHovering = false;
    this._skyEpgManualHidden = false;
    this._lastAndroidSkySig = '';

    this.init();
  }

  isNativeApp() {
    return typeof window !== 'undefined' && Boolean(window.chrome?.webview || window.androidBridge);
  }

  syncViewportCssVars() {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const vv = window.visualViewport;
    const width = Math.max(320, Math.round((vv && vv.width) || window.innerWidth || document.documentElement?.clientWidth || 1280));
    const height = Math.max(240, Math.round((vv && vv.height) || window.innerHeight || document.documentElement?.clientHeight || 720));
    const rootStyle = document.documentElement?.style;
    if (rootStyle) {
      rootStyle.setProperty('--app-vw', `${width}px`);
      rootStyle.setProperty('--app-vh', `${height}px`);
    }
  }

  isLowMemoryDevice() {
    try {
      if (typeof window !== 'undefined' && window.androidBridge?.isLowMemoryDevice?.()) {
        return true;
      }
      if (typeof navigator !== 'undefined' && Number(navigator.deviceMemory) > 0 && Number(navigator.deviceMemory) <= 2) {
        return true;
      }
    } catch (_) { /* ignore */ }
    return false;
  }

  async init() {
    this.syncViewportCssVars();
    this.bindDomElements();
    if (typeof document !== 'undefined' && window.androidBridge) {
      document.body.classList.add('is-android-app');
    }
    if (this.isNativeApp() && this.dom.importWebCorsNotice) {
      this.dom.importWebCorsNotice.classList.add('hidden');
    }
    this.initPlayer();
    this.initI18n();
    this.bindEvents();
    this.startClock();
    await this.loadSavedState();
    this.applyDeviceMode();
    this.updateNotificationBadge();

    const profiles = storage.getProfiles();
    const cfg = storage.getSettings();
    if (profiles.length === 0 && !cfg.onboardingCompleted) {
      this.navigateToScreen('empty');
      this.openOnboardingModal();
    } else if (profiles.length > 0) {
      this.navigateToScreen('empty');
      this.openProfilesModal({ isStartup: true });
    } else {
      this.navigateToScreen('empty');
    }

    this.checkAppUpdates();
    if (!window.androidBridge) {
      this.ensureLocalProxyStarted();
    }
  }

  bindDomElements() {
    this.dom = {
      appHeader: document.getElementById('app-header'),
      mainLayout: document.getElementById('main-layout'),
      headerClockTime: document.getElementById('header-clock-time'),
      headerClockDate: document.getElementById('header-clock-date'),
      btnMasterSearch: document.getElementById('btn-master-search'),
      btnBrandHome: document.getElementById('btn-brand-home'),

      // Quick Header Icons
      btnQuickMultiscreen: document.getElementById('btn-quick-multiscreen'),
      btnQuickNotifications: document.getElementById('btn-quick-notifications'),
      notifBadge: document.getElementById('notif-badge'),
      btnOpenProfiles: document.getElementById('btn-open-profiles'),
      headerProfileAvatar: document.getElementById('header-profile-avatar'),
      headerProfileName: document.getElementById('header-profile-name'),
      btnOpenSettings: document.getElementById('btn-open-settings'),

      // Top-level Views
      emptyState: document.getElementById('empty-state-view'),
      homeHubView: document.getElementById('home-hub-view'),
      contentView: document.getElementById('main-content-view'),
      settingsHubView: document.getElementById('settings-hub-view'),
      epgSettingsView: document.getElementById('epg-settings-view'),
      notificationsView: document.getElementById('notifications-view'),
      multiscreenView: document.getElementById('multiscreen-view'),

      // Empty State
      btnLoadDemo: document.getElementById('btn-load-demo'),
      btnEmptyImport: document.getElementById('btn-empty-import'),
      btnEmptyAbout: document.getElementById('btn-empty-about'),

      // Home Hub
      bentoCards: document.querySelectorAll('.bento-card'),
      homeCountLive: document.getElementById('home-count-live'),
      homeCountMovies: document.getElementById('home-count-movies'),
      homeCountSeries: document.getElementById('home-count-series'),
      homeUpdatedLive: document.getElementById('home-updated-live'),
      homeUpdatedMovies: document.getElementById('home-updated-movies'),
      homeUpdatedSeries: document.getElementById('home-updated-series'),
      btnRefreshLive: document.getElementById('btn-refresh-live'),
      btnRefreshMovies: document.getElementById('btn-refresh-movies'),
      btnRefreshSeries: document.getElementById('btn-refresh-series'),
      btnHomeLiveEpg: document.getElementById('btn-home-live-epg'),
      btnHomeFavourite: document.getElementById('btn-home-favourite'),
      homeEpgSub: document.getElementById('home-epg-sub'),
      homeCountFav: document.getElementById('home-count-fav'),
      homeFeaturedList: document.getElementById('home-featured-list'),
      btnHomeHistory: document.getElementById('btn-home-history'),
      btnHomeClearHistory: document.getElementById('btn-home-clear-history'),

      // Split-Pane Browser
      splitPaneShell: document.querySelector('#main-content-view .split-pane-shell'),
      splitSidebar: document.getElementById('split-sidebar'),
      sidebarBackdrop: document.getElementById('sidebar-backdrop'),
      splitSidebarTitle: document.getElementById('split-sidebar-title'),
      btnSidebarHome: document.getElementById('btn-sidebar-home'),
      btnSidebarClose: document.getElementById('btn-sidebar-close'),
      sidebarCategorySearch: document.getElementById('sidebar-category-search'),
      sidebarItemsToolbar: document.getElementById('sidebar-items-toolbar'),
      btnSidebarClearHistory: document.getElementById('btn-sidebar-clear-history'),
      sidebarCategoryList: document.getElementById('sidebar-category-list'),
      selectSortItems: document.getElementById('select-sort-items'),
      selectFilterRating: document.getElementById('select-filter-rating'),
      itemCountBadge: document.getElementById('items-count-badge'),
      loadMoreWrap: document.getElementById('load-more-wrap'),
      btnLoadMore: document.getElementById('btn-load-more'),

      // Player
      playerSection: document.getElementById('player-section'),
      playerIdleOverlay: document.getElementById('player-idle-overlay'),
      playerCenterHit: document.getElementById('player-center-hit'),
      btnPlayerCenterToggle: document.getElementById('btn-player-center-toggle'),
      iconCenterPause: document.getElementById('icon-center-pause'),
      iconCenterPlay: document.getElementById('icon-center-play'),
      playerTimelineRow: document.getElementById('player-timeline-row'),
      playerEpgCard: document.getElementById('player-epg-card'),
      epgTimelineNavBtns: document.getElementById('epg-timeline-nav-btns'),
      btnEpgTimelinePrev: document.getElementById('btn-epg-timeline-prev'),
      btnEpgTimelineNext: document.getElementById('btn-epg-timeline-next'),
      liveSkyEpgOverlay: document.getElementById('live-sky-epg-overlay'),
      skyEpgDate: document.getElementById('sky-epg-date'),
      skyEpgTimeMarkers: document.getElementById('sky-epg-time-markers'),
      skyEpgNowTick: document.getElementById('sky-epg-now-tick'),
      skyEpgClock: document.getElementById('sky-epg-clock'),
      btnSkyEpgTools: document.getElementById('btn-sky-epg-tools'),
      btnSkyEpgExitFs: document.getElementById('btn-sky-epg-exit-fs'),
      skyEpgChNum: document.getElementById('sky-epg-ch-num'),
      skyEpgChLogo: document.getElementById('sky-epg-ch-logo'),
      skyEpgChName: document.getElementById('sky-epg-ch-name'),
      btnSkyChPrev: document.getElementById('btn-sky-ch-prev'),
      btnSkyChNext: document.getElementById('btn-sky-ch-next'),
      skyEpgTrack: document.getElementById('sky-epg-track'),
      btnSkyJumpBack: document.getElementById('btn-sky-jump-back'),
      btnSkyJumpFwd: document.getElementById('btn-sky-jump-fwd'),
      btnSkyJumpNow: document.getElementById('btn-sky-jump-now'),
      skyEpgFocusTime: document.getElementById('sky-epg-focus-time'),
      skyEpgFocusBadge: document.getElementById('sky-epg-focus-badge'),
      skyEpgFocusDesc: document.getElementById('sky-epg-focus-desc'),
      btnEpgModeChannel: document.getElementById('btn-epg-mode-channel'),
      btnEpgModeAll: document.getElementById('btn-epg-mode-all'),
      inputBrowseEpgSearch: document.getElementById('input-browse-epg-search'),
      playerEpgExtendedCount: document.getElementById('player-epg-extended-count'),
      playerEpgExtendedList: document.getElementById('player-epg-extended-list'),
      playerEpgExtendedHeader: document.querySelector('#player-epg-card .player-epg-extended-header'),
      browseEpgLoadMoreWrap: document.getElementById('browse-epg-load-more-wrap'),
      btnBrowseEpgLoadMore: document.getElementById('btn-browse-epg-load-more'),
      playerVodInfoCard: document.getElementById('player-vod-info-card'),
      vodInfoTypeBadge: document.getElementById('vod-info-type-badge'),
      vodInfoTitle: document.getElementById('vod-info-title'),
      vodInfoMeta: document.getElementById('vod-info-meta'),
      vodInfoSpinner: document.getElementById('vod-info-spinner'),
      vodInfoImdbBadge: document.getElementById('vod-info-imdb-badge'),
      vodInfoImdbScore: document.getElementById('vod-info-imdb-score'),
      vodInfoImdbStars: document.getElementById('vod-info-imdb-stars'),
      vodInfoPoster: document.getElementById('vod-info-poster'),
      vodInfoSynopsis: document.getElementById('vod-info-synopsis'),
      video: document.getElementById('main-video'),
      playerContainer: document.getElementById('player-wrapper'),
      playerLoadingOverlay: document.getElementById('player-loading-spinner'),
      playerLoadingText: document.getElementById('player-loading-text'),
      playerErrorOverlay: document.getElementById('player-error-overlay'),
      playerErrorMsg: document.getElementById('player-error-msg'),
      playerErrorHint: document.getElementById('player-error-hint'),
      btnPlayerRetry: document.getElementById('btn-player-retry'),
      btnPlayerOpenSettings: document.getElementById('btn-player-open-settings'),
      btnPlayerTools: document.getElementById('btn-player-tools'),
      btnMetaPlayerTools: document.getElementById('btn-meta-player-tools'),
      btnMetaPlayerFullscreen: document.getElementById('btn-meta-player-fullscreen'),
      btnPlayerPrevEpisode: document.getElementById('btn-player-prev-episode'),
      btnPlayerNextEpisode: document.getElementById('btn-player-next-episode'),
      playerToolsEpisodeNav: document.getElementById('player-tools-episode-nav'),
      btnToolsPrevEpisode: document.getElementById('btn-tools-prev-episode'),
      btnToolsNextEpisode: document.getElementById('btn-tools-next-episode'),
      playerToolsMenu: document.getElementById('player-tools-menu'),
      btnPlayerToolsClose: document.getElementById('btn-player-tools-close'),
      btnPlayerPlayPause: document.getElementById('btn-player-playpause'),
      iconPlayerPause: document.getElementById('icon-player-pause'),
      iconPlayerPlay: document.getElementById('icon-player-play'),
      btnPlayerStop: document.getElementById('btn-player-stop'),
      btnPlayerClose: document.getElementById('btn-player-close'),
      btnPlayerFullscreen: document.getElementById('btn-player-fullscreen'),
      btnPlayerPip: document.getElementById('btn-player-pip'),
      selectPlayerAudio: document.getElementById('select-player-audio'),
      selectPlayerSubtitles: document.getElementById('select-player-subtitles'),
      currentChannelName: document.getElementById('player-channel-title'),
      currentChannelGroup: document.getElementById('player-channel-group'),
      currentChannelLogo: document.getElementById('player-channel-logo'),
      currentProgramTitle: document.getElementById('player-current-prog-title'),
      currentProgramTime: document.getElementById('player-current-prog-time'),
      currentProgramProgress: document.getElementById('player-prog-progress-bar'),
      currentProgramRemaining: document.getElementById('player-current-prog-remaining'),
      epgStatusBadge: document.getElementById('epg-status-badge'),
      timeCurrent: document.getElementById('player-time-current'),
      timeTotal: document.getElementById('player-time-total'),
      progressBarWrap: document.getElementById('player-progress-bar-wrap'),
      progressThumb: document.getElementById('player-prog-thumb'),
      inputVolume: document.getElementById('input-player-volume'),
      btnMute: document.getElementById('btn-player-mute'),
      iconVolumeHigh: document.getElementById('icon-volume-high'),
      iconVolumeMuted: document.getElementById('icon-volume-muted'),
      aspectSelect: document.getElementById('select-aspect-ratio'),
      imageBoostSelect: document.getElementById('select-image-boost'),
      btnMetaImageBoost: document.getElementById('btn-meta-image-boost'),
      metaImageBoostLabel: document.getElementById('meta-image-boost-label'),
      playerBoostOsd: document.getElementById('player-boost-osd'),
      streamModeSelect: document.getElementById('select-stream-mode'),
      playerEngineSelect: document.getElementById('select-player-engine'),

      // Settings Hub & Sub-modals
      btnSettingsBack: document.getElementById('btn-settings-back'),
      settingsTileGrid: document.getElementById('settings-tile-grid'),
      tileTimeFormatSub: document.getElementById('tile-time-format-sub'),
      tileStreamFormatSub: document.getElementById('tile-stream-format-sub'),
      tileAutomationSub: document.getElementById('tile-automation-sub'),
      tileParentalSub: document.getElementById('tile-parental-sub'),
      tileDeviceModeSub: document.getElementById('tile-device-mode-sub'),
      tileSpeedtestSub: document.getElementById('tile-speedtest-sub'),
      modalSettings: document.getElementById('modal-settings'),
      modalSettingsTitle: document.getElementById('modal-settings-title'),
      btnCloseSettings: document.getElementById('btn-close-settings'),
      langSelect: document.getElementById('settings-lang-select'),
      settingsAdvancedDetails: document.getElementById('settings-advanced-details'),
      corsInput: document.getElementById('settings-cors-input'),
      btnUseLocalProxy: document.getElementById('btn-use-local-proxy'),
      localProxyDetectStatus: document.getElementById('local-proxy-detect-status'),
      settingsPlayerEngineSelect: document.getElementById('settings-player-engine-select'),
      settingsPlayerEngineNotice: document.getElementById('settings-player-engine-notice'),
      settingsHistoryLimitSelect: document.getElementById('settings-history-limit-select'),
      settingsAutoRefreshCheck: document.getElementById('settings-auto-refresh'),
      settingsRefreshIntervalGroup: document.getElementById('settings-refresh-interval-group'),
      settingsRefreshIntervalSelect: document.getElementById('settings-refresh-interval-select'),
      settingsAutoReconnectCheck: document.getElementById('settings-auto-reconnect'),
      settingsAutoReconnectRetriesGroup: document.getElementById('settings-auto-reconnect-retries-group'),
      settingsAutoReconnectRetriesSelect: document.getElementById('settings-auto-reconnect-retries-select'),
      btnSaveSettings: document.getElementById('btn-save-settings'),
      btnClearHistory: document.getElementById('btn-clear-history'),
      settingsHistoryStatus: document.getElementById('settings-history-status'),
      btnClearAllData: document.getElementById('btn-clear-all-data'),
      btnCheckUpdatesManual: document.getElementById('btn-check-updates-manual'),
      settingsUpdateStatus: document.getElementById('settings-update-status'),

      modalSettingsSub: document.getElementById('modal-settings-sub'),
      modalSettingsSubTitle: document.getElementById('modal-settings-sub-title'),
      modalSettingsSubBody: document.getElementById('modal-settings-sub-body'),
      modalSettingsSubFooter: document.getElementById('modal-settings-sub-footer'),
      btnCloseSettingsSub: document.getElementById('btn-close-settings-sub'),
      btnCancelSettingsSub: document.getElementById('btn-cancel-settings-sub'),
      btnSaveSettingsSub: document.getElementById('btn-save-settings-sub'),

      // Parental PIN Prompt
      modalParentalPin: document.getElementById('modal-parental-pin'),
      btnCloseParentalPin: document.getElementById('btn-close-parental-pin'),
      btnCancelParentalPin: document.getElementById('btn-cancel-parental-pin'),
      btnConfirmParentalPin: document.getElementById('btn-confirm-parental-pin'),
      inputParentalPinVerify: document.getElementById('input-parental-pin-verify'),
      parentalPinError: document.getElementById('parental-pin-error'),

      // EPG Subscreen
      btnEpgBack: document.getElementById('btn-epg-back'),
      btnEpgRefreshAll: document.getElementById('btn-epg-refresh-all'),
      epgRailBtns: document.querySelectorAll('.epg-rail-btn'),
      epgPanelSources: document.getElementById('epg-panel-sources'),
      epgPanelTimeline: document.getElementById('epg-panel-timeline'),
      epgPanelTimeshift: document.getElementById('epg-panel-timeshift'),
      inputEpgSourceUrl: document.getElementById('input-epg-source-url'),
      btnEpgAddSource: document.getElementById('btn-epg-add-source'),
      epgSourcesList: document.getElementById('epg-sources-list'),
      inputEpgTimelineSearch: document.getElementById('input-epg-timeline-search'),
      epgTimelineStats: document.getElementById('epg-timeline-stats'),
      epgTimelineContainer: document.getElementById('epg-timeline-container'),
      epgTimelineLoadMoreWrap: document.getElementById('epg-timeline-load-more-wrap'),
      btnEpgTimelineLoadMore: document.getElementById('btn-epg-timeline-load-more'),
      inputEpgTimeshift: document.getElementById('input-epg-timeshift'),
      epgTimeshiftValue: document.getElementById('epg-timeshift-value'),
      btnTimeshiftMinus: document.getElementById('btn-timeshift-minus'),
      btnTimeshiftPlus: document.getElementById('btn-timeshift-plus'),

      // Notifications
      btnNotifBack: document.getElementById('btn-notif-back'),
      btnNotifClear: document.getElementById('btn-notif-clear'),
      notificationsList: document.getElementById('notifications-list'),
      toastRegion: document.getElementById('toast-region'),
      toastLiveRegion: document.getElementById('toast-live-region'),
      updateToast: document.getElementById('update-toast'),
      updateToastTitle: document.getElementById('update-toast-title'),
      updateToastDesc: document.getElementById('update-toast-desc'),
      updateToastPrompt: document.getElementById('update-toast-prompt'),
      btnToastUpdate: document.getElementById('btn-toast-update'),
      btnToastDismiss: document.getElementById('btn-toast-dismiss'),
      btnToastClose: document.getElementById('btn-toast-close'),

      // Multi-Screen
      modalMultiscreen: document.getElementById('modal-multiscreen'),
      btnCloseMultiscreen: document.getElementById('btn-close-multiscreen'),
      multiscreenLayoutOptions: document.getElementById('multiscreen-layout-options'),
      btnMultiscreenBack: document.getElementById('btn-multiscreen-back'),
      btnMultiscreenChooseLayout: document.getElementById('btn-multiscreen-choose-layout'),
      multiscreenNativeNote: document.getElementById('multiscreen-native-note'),
      multiscreenGrid: document.getElementById('multiscreen-grid'),
      modalSlotPicker: document.getElementById('modal-slot-picker'),
      btnCloseSlotPicker: document.getElementById('btn-close-slot-picker'),
      inputSlotPickerSearch: document.getElementById('input-slot-picker-search'),
      slotPickerResults: document.getElementById('slot-picker-results'),

      // Master Search
      modalMasterSearch: document.getElementById('modal-master-search'),
      btnCloseMasterSearch: document.getElementById('btn-close-master-search'),
      inputMasterSearch: document.getElementById('input-master-search'),
      masterSearchResults: document.getElementById('master-search-results'),

      // Onboarding & Import & About
      modalOnboarding: document.getElementById('modal-onboarding'),
      btnCloseOnboarding: document.getElementById('btn-close-onboarding'),
      onboardingCards: document.querySelectorAll('.onboarding-device-card'),
      modalImport: document.getElementById('modal-import'),
      btnImportBackDevice: document.getElementById('btn-import-back-device'),
      btnCloseImport: document.getElementById('btn-close-import'),
      importTabs: document.querySelectorAll('.import-tab-btn'),
      importPanels: document.querySelectorAll('.import-panel'),
      profileNameInput: document.getElementById('input-profile-name'),
      importAvatarPicker: document.getElementById('import-avatar-picker'),
      fileInput: document.getElementById('input-m3u-file'),
      urlInput: document.getElementById('input-m3u-url'),
      externalEpgInput: document.getElementById('input-external-epg'),
      useEmbeddedEpgCheck: document.getElementById('check-use-embedded-epg'),
      xtreamServerInput: document.getElementById('input-xtream-server'),
      xtreamUserInput: document.getElementById('input-xtream-user'),
      xtreamPassInput: document.getElementById('input-xtream-pass'),
      btnImportDemo: document.getElementById('btn-import-demo'),
      btnSubmitImport: document.getElementById('btn-submit-import'),
      btnCancelImport: document.getElementById('btn-cancel-import'),
      importStatusMsg: document.getElementById('import-status-text'),
      importWebCorsNotice: document.getElementById('import-web-cors-notice'),
      modalAbout: document.getElementById('modal-about'),
      btnCloseAbout: document.getElementById('btn-close-about'),

      // Profiles & Edit Profile
      modalProfiles: document.getElementById('modal-profiles'),
      modalProfilesTitle: document.getElementById('modal-profiles-title'),
      btnCloseProfiles: document.getElementById('btn-close-profiles'),
      btnProfilesAdd: document.getElementById('btn-profiles-add'),
      profilesGrid: document.getElementById('profiles-grid-list'),
      modalEditProfile: document.getElementById('modal-edit-profile'),
      btnCloseEditProfile: document.getElementById('btn-close-edit-profile'),
      btnCancelEditProfile: document.getElementById('btn-cancel-edit-profile'),
      btnSaveEditProfile: document.getElementById('btn-save-edit-profile'),
      btnReloadEditProfile: document.getElementById('btn-reload-edit-profile'),
      editProfileId: document.getElementById('edit-profile-id'),
      editProfileType: document.getElementById('edit-profile-type'),
      inputEditProfileName: document.getElementById('input-edit-profile-name'),
      editAvatarPicker: document.getElementById('edit-avatar-picker'),
      editSectionXtream: document.getElementById('edit-section-xtream'),
      inputEditXtreamServer: document.getElementById('input-edit-xtream-server'),
      inputEditXtreamUser: document.getElementById('input-edit-xtream-user'),
      inputEditXtreamPass: document.getElementById('input-edit-xtream-pass'),
      editSectionM3uUrl: document.getElementById('edit-section-m3u-url'),
      inputEditM3uUrl: document.getElementById('input-edit-m3u-url'),
      inputEditExternalEpg: document.getElementById('input-edit-external-epg'),
      chkEditUseEmbeddedEpg: document.getElementById('chk-edit-use-embedded-epg'),
      selectEditStreamMode: document.getElementById('select-edit-stream-mode'),
      selectEditPlayerEngine: document.getElementById('select-edit-player-engine'),
      chkEditAutoRefresh: document.getElementById('chk-edit-auto-refresh'),
      editRefreshIntervalGroup: document.getElementById('edit-refresh-interval-group'),
      selectEditRefreshInterval: document.getElementById('select-edit-refresh-interval'),
      editPlayerEngineNotice: document.getElementById('edit-player-engine-notice'),
      editProfileAdvancedDetails: document.getElementById('edit-profile-advanced-details'),
      inputEditCorsProxy: document.getElementById('input-edit-cors-proxy'),
      editProfileStatus: document.getElementById('edit-profile-status'),

      // Profile Loading Screen
      profileLoadingScreen: document.getElementById('profile-loading-screen'),
      profileLoadingAvatar: document.getElementById('profile-loading-avatar'),
      profileLoadingName: document.getElementById('profile-loading-name'),
      profileLoadingProgressBar: document.getElementById('profile-loading-progress-bar'),
      profileLoadingStatus: document.getElementById('profile-loading-status'),

      // Resume Playback Modal
      modalResumePlayback: document.getElementById('modal-resume-playback'),
      btnCloseResumeModal: document.getElementById('btn-close-resume-modal'),
      resumeModalLogo: document.getElementById('resume-modal-logo'),
      resumeModalItemName: document.getElementById('resume-modal-item-name'),
      resumeModalTimeInfo: document.getElementById('resume-modal-time-info'),
      resumeModalProgressBar: document.getElementById('resume-modal-progress-bar'),
      resumeModalTimePill: document.getElementById('resume-modal-time-pill'),
      btnResumeContinue: document.getElementById('btn-resume-continue'),
      btnResumeRestart: document.getElementById('btn-resume-restart'),

      // Account Info
      modalAccount: document.getElementById('modal-account'),
      btnCloseAccount: document.getElementById('btn-close-account'),
      btnAccBack: document.getElementById('btn-acc-back'),
      btnAccEdit: document.getElementById('btn-acc-edit'),
      btnAccLogout: document.getElementById('btn-acc-logout'),
      accRefreshSpinner: document.getElementById('acc-refresh-spinner'),
      accUsername: document.getElementById('acc-info-username'),
      accStatus: document.getElementById('acc-info-status'),
      accExpDate: document.getElementById('acc-info-exp-date'),
      accTrial: document.getElementById('acc-info-trial'),
      accActiveCons: document.getElementById('acc-info-active-cons'),
      accCreatedAt: document.getElementById('acc-info-created-at'),
      accMaxCons: document.getElementById('acc-info-max-cons'),
      accRowFormats: document.getElementById('acc-row-formats'),
      accFormats: document.getElementById('acc-info-formats'),
      accRowServer: document.getElementById('acc-row-server'),
      accServer: document.getElementById('acc-info-server'),
      accRowTimezone: document.getElementById('acc-row-timezone'),
      accTimezone: document.getElementById('acc-info-timezone'),
      accRowPanel: document.getElementById('acc-row-panel'),
      accPanel: document.getElementById('acc-info-panel'),
      accRowCatalog: document.getElementById('acc-row-catalog'),
      accCatalog: document.getElementById('acc-info-catalog'),
      accRowMessage: document.getElementById('acc-row-message'),
      accMessage: document.getElementById('acc-info-message'),

      // Series & Movie Detail
      modalSeries: document.getElementById('modal-series'),
      seriesModalHeading: document.getElementById('series-modal-heading'),
      seriesModalRatingStars: document.getElementById('series-modal-rating-stars'),
      btnCloseSeries: document.getElementById('btn-close-series'),
      seriesPoster: document.getElementById('series-modal-poster'),
      seriesTitle: document.getElementById('series-modal-title'),
      seriesGenre: document.getElementById('series-modal-genre'),
      seriesStats: document.getElementById('series-modal-stats'),
      seriesDesc: document.getElementById('series-modal-desc'),
      seriesDescLoading: document.getElementById('series-modal-desc-loading'),
      btnSeriesWatchNow: document.getElementById('btn-series-watch-now'),
      btnMovieTrailer: document.getElementById('btn-movie-trailer'),
      btnMediaToggleFav: document.getElementById('btn-media-toggle-fav'),
      btnMediaFavLabel: document.getElementById('btn-media-fav-label'),
      btnMovieToggleWatched: document.getElementById('btn-movie-toggle-watched'),
      btnMovieWatchedLabel: document.getElementById('btn-movie-watched-label'),
      movieTrailerBox: document.getElementById('movie-trailer-box'),
      btnCloseMovieTrailer: document.getElementById('btn-close-movie-trailer'),
      movieTrailerFrameWrap: document.getElementById('movie-trailer-frame-wrap'),
      btnSeriesSeasonSelect: document.getElementById('btn-series-season-select'),
      btnSeasonToggleWatched: document.getElementById('btn-season-toggle-watched'),
      btnSeasonWatchedLabel: document.getElementById('btn-season-watched-label'),
      seasonsPopup: document.getElementById('seasons-popup'),
      btnCloseSeasonsPopup: document.getElementById('btn-close-seasons-popup'),
      seasonsPopupList: document.getElementById('seasons-popup-list'),

      // EPG Program Detail Fullscreen Modal
      modalEpgProgram: document.getElementById('modal-epg-program'),
      btnCloseEpgProgram: document.getElementById('btn-close-epg-program'),
      epgProgramModalChannel: document.getElementById('epg-program-modal-channel'),
      epgProgramModalTitle: document.getElementById('epg-program-modal-title'),
      epgProgramModalMeta: document.getElementById('epg-program-modal-meta'),
      epgProgramModalProgress: document.getElementById('epg-program-modal-progress'),
      epgProgramModalProgressFill: document.getElementById('epg-program-modal-progress-fill'),
      epgProgramModalDesc: document.getElementById('epg-program-modal-desc'),
      seriesTabsBar: document.getElementById('series-tabs-bar'),
      seriesEpisodesContainer: document.getElementById('series-episodes-container'),

      // Channel Context Options
      modalChannelActions: document.getElementById('modal-channel-actions'),
      btnCloseChannelActions: document.getElementById('btn-close-channel-actions'),
      btnChannelActionCancel: document.getElementById('btn-channel-action-cancel'),
      btnChannelActionToggleFav: document.getElementById('btn-channel-action-toggle-fav'),
      btnChannelActionToggleWatched: document.getElementById('btn-channel-action-toggle-watched'),
      channelActionWatchedText: document.getElementById('channel-action-watched-text'),
      btnChannelActionPlay: document.getElementById('btn-channel-action-play'),
      channelActionsLogo: document.getElementById('channel-actions-logo'),
      channelActionsName: document.getElementById('channel-actions-name'),
      channelActionsSub: document.getElementById('channel-actions-sub'),
      channelActionFavStar: document.getElementById('channel-action-fav-star'),
      channelActionFavText: document.getElementById('channel-action-fav-text')
    };
  }

  _syncPlayerAutoReconnect(cfg = storage.getSettings()) {
    this.player?.setAutoReconnectConfig({
      enabled: cfg.autoReconnect !== false,
      maxRetries: cfg.autoReconnectMaxRetries ?? 0
    });
  }

  initPlayer() {
    this.player = new VideoPlayerController(this.dom.video, this.dom.playerContainer);
    this._syncPlayerAutoReconnect();
    this.player.onChannelChange = (delta) => this.navigateChannel(delta);
    this.player.onStateChange = (state, details) => this.handlePlayerState(state, details);

    this.player.onTimeUpdate = ({ currentTime, duration, position, isSeekable }) => {
      if (this.isScrubbing) return;
      this.currentDuration = duration;
      if (Number.isFinite(currentTime) && currentTime > 0) {
        this._lastPlaybackTime = currentTime;
      }
      if (Number.isFinite(duration) && duration > 0) {
        this._lastPlaybackDuration = duration;
      }
      this.updateTimelineDisplay(currentTime, duration, position, isSeekable);

      // Salva progresso de VOD/Séries a cada 5s (por perfil)
      if (
        this.currentPlayingItem &&
        this.currentPlayingItem.type !== ItemType.LIVE &&
        duration > 10 &&
        currentTime > 0 &&
        Date.now() - this.lastProgressSaveAt > 5000
      ) {
        this.lastProgressSaveAt = Date.now();
        storage.saveWatchProgress(this.currentPlayingItem.id, currentTime, duration);
      }
    };

    if (this.dom.video) {
      this.dom.video.addEventListener('ended', () => this.handleMediaEnded());
    }

    if (this.dom.progressBarWrap) {
      const wrap = this.dom.progressBarWrap;
      const calcPct = (clientX) => {
        const rect = wrap.getBoundingClientRect();
        if (rect.width <= 0) return 0;
        return Math.max(0, Math.min(rect.width, clientX - rect.left)) / rect.width;
      };
      const onPointerMove = (e) => {
        if (!this.isScrubbing) return;
        const pct = calcPct(e.clientX);
        const pct100 = (pct * 100).toFixed(2) + '%';
        if (this.dom.currentProgramProgress) this.dom.currentProgramProgress.style.width = pct100;
        if (this.dom.progressThumb) this.dom.progressThumb.style.left = pct100;
        if (this.currentDuration > 0 && this.dom.timeCurrent) {
          this.dom.timeCurrent.textContent = this.formatDuration(pct * this.currentDuration);
        }
      };
      const onPointerUp = (e) => {
        if (!this.isScrubbing) return;
        this.isScrubbing = false;
        wrap.classList.remove('dragging');
        try {
          if (typeof wrap.releasePointerCapture === 'function' && e.pointerId != null) {
            wrap.releasePointerCapture(e.pointerId);
          }
        } catch (_) {}
        const pct = calcPct(e.clientX);
        wrap.setAttribute('aria-valuenow', String(Math.round(pct * 100)));
        const targetSec = this.currentDuration > 0 ? pct * this.currentDuration : null;
        this.player.seek(pct, targetSec);
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerUp);
      };
      wrap.addEventListener('pointerdown', (e) => {
        if (this.currentPlayingItem?.type === ItemType.LIVE) return;
        this.isScrubbing = true;
        wrap.classList.add('dragging');
        try {
          if (typeof wrap.setPointerCapture === 'function' && e.pointerId != null) {
            wrap.setPointerCapture(e.pointerId);
          }
        } catch (_) {}
        onPointerMove(e);
        window.addEventListener('pointermove', onPointerMove);
        window.addEventListener('pointerup', onPointerUp);
        window.addEventListener('pointercancel', onPointerUp);
      });
    }

    if (this.dom.btnPlayerRetry) {
      this.dom.btnPlayerRetry.addEventListener('click', () => {
        if (this.currentPlayingItem) {
          this.playChannel(this.currentPlayingItem, {
            skipResumePrompt: true,
            startTimeSec: Math.floor(this._lastPlaybackTime || 0)
          });
        }
      });
    }
    if (this.dom.btnPlayerOpenSettings) {
      this.dom.btnPlayerOpenSettings.addEventListener('click', () => {
        this.openSettingsModal(true);
      });
    }

    window.fluiStreamApp = this;
    this.player.onTracksUpdated = (tracksInfo) => this.updateTrackSelectors(tracksInfo);
    if (this.dom.video) {
      this.dom.video.addEventListener('volumechange', () => this.syncVolumeUi());
    }
    this.syncVolumeUi();
    this.handleVlcTimeUpdate = (curSec, durSec, pos, isSeekable) => {
      this.currentDuration = durSec;
      this.player.handleVlcTime(curSec, durSec, pos, isSeekable);
    };
    this.handleAndroidTimeUpdate = (curSec, durSec, pos, isSeekable) => {
      this.currentDuration = durSec;
      this.player.handleAndroidTime(curSec, durSec, pos, isSeekable);
    };
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', () => this._flushCurrentWatchProgress());
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) this._flushCurrentWatchProgress();
      });
    }
    this.handleNativeTracks = (data) => {
      if (this.player && data) {
        this.player.audioTracks = (data.audioTracks || []).map(t => ({ id: t.id, name: t.name || `Faixa ${t.id}` }));
        this.player.subtitleTracks = (data.subtitleTracks || []).map(t => ({ id: t.id, name: t.name || `Legenda ${t.id}` }));
        this.player.currentAudioTrack = data.currentAudioTrack ?? -1;
        this.player.currentSubtitleTrack = data.currentSubtitleTrack ?? -1;
        this.player.notifyTracks();
      }
    };
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('android-player-stopped', () => {
        if (!this.currentPlayingItem) return;
        if (this.player && !this.player.isStopped) {
          this.stopPlayback();
        } else {
          this._flushCurrentWatchProgress();
          this.currentPlayingItem = null;
          this._isPlayerPlaying = false;
          this.clearPlayerIdleTimer();
          this.updatePlayPauseUi(false);
          if (this.activeScreen === 'browse') this.syncBrowseViewLayout();
        }
      });
      window.addEventListener('android-fullscreen-changed', (e) => {
        const isFs = Boolean(e?.detail?.fullscreen);
        if (this.player) {
          this.player._isDesktopFullscreen = isFs;
        }
        this._skyEpgManualHidden = false;
        this.syncLiveSkyEpgOverlay?.({ resetFocus: isFs, wake: isFs });
        this.wakePlayerControls();
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => this.updateNativeOverlayVisibility());
        }
        setTimeout(() => {
          if (this.currentPlayingItem) this.updateNativeOverlayVisibility();
        }, 120);
      });
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('fluistream-fullscreen-changed', (e) => {
        const isFs = Boolean(e?.detail?.fullscreen);
        this._skyEpgManualHidden = false;
        this.syncLiveSkyEpgOverlay?.({ resetFocus: isFs, wake: isFs });
        if (this.currentPlayingItem) this.wakePlayerControls();
      });
    }
  }

  syncVolumeUi() {
    const vid = this.player?.video;
    const rawVol = vid && typeof vid.volume === 'number' ? vid.volume : parseFloat(this.dom.inputVolume?.value || '0.8');
    const vol = Math.max(0, Math.min(1, Number.isFinite(rawVol) ? rawVol : 0.8));
    const muted = Boolean(vid?.muted);
    const isSilent = muted || vol === 0;
    const pct = `${isSilent ? 0 : Math.round(vol * 100)}%`;

    if (this.dom.inputVolume) {
      this.dom.inputVolume.value = String(vol);
      this.dom.inputVolume.style.setProperty('--vol-pct', pct);
    }
    if (this.dom.btnMute) {
      this.dom.btnMute.classList.toggle('is-muted', isSilent);
    }
    if (this.dom.iconVolumeHigh && this.dom.iconVolumeMuted) {
      this.dom.iconVolumeHigh.classList.toggle('hidden', isSilent);
      this.dom.iconVolumeMuted.classList.toggle('hidden', !isSilent);
    }
  }

  handleHardwareVolume(normVolume, isMuted) {
    const vol = Math.max(0, Math.min(1, Number(normVolume) || 0));
    const muted = Boolean(isMuted);
    if (this.player?.video) {
      this.player.video.volume = vol;
      this.player.video.muted = muted;
    }
    this.syncVolumeUi();
  }

  handleNativeAspectRatio(ratio) {
    if (this.dom.aspectSelect && ratio) {
      this.dom.aspectSelect.value = ratio;
    }
  }

  setImageBoostMode(mode, persist = true) {
    const norm = IMAGE_BOOST_MODES.includes(mode) ? mode : 'off';
    this.player?.setImageBoost?.(norm);
    this.multiScreen?.setImageBoost?.(norm);
    this.syncImageBoostUi(norm);
    if (persist) {
      storage.saveSettings({ imageBoost: norm });
      this.showImageBoostOsd(norm);
    }
    return norm;
  }

  syncImageBoostUi(mode) {
    const norm = IMAGE_BOOST_MODES.includes(mode) ? mode : 'off';
    const labelKey = norm === 'hd_plus'
      ? 'playerBoostHdPlus'
      : (norm === 'ultra_2k' ? 'playerBoostUltra2k' : 'playerBoostOff');

    if (this.dom.imageBoostSelect) {
      this.dom.imageBoostSelect.value = norm;
    }
    if (this.dom.btnMetaImageBoost) {
      this.dom.btnMetaImageBoost.classList.toggle('is-boost-hd', norm === 'hd_plus');
      this.dom.btnMetaImageBoost.classList.toggle('is-boost-2k', norm === 'ultra_2k');
      this.dom.btnMetaImageBoost.setAttribute('aria-pressed', String(norm !== 'off'));
      this.dom.btnMetaImageBoost.setAttribute('data-image-boost', norm);
    }
    if (this.dom.metaImageBoostLabel) {
      this.dom.metaImageBoostLabel.setAttribute('data-i18n', labelKey);
      this.dom.metaImageBoostLabel.textContent = i18n.get(labelKey);
    }
  }

  showImageBoostOsd(mode) {
    const el = this.dom?.playerBoostOsd;
    if (!el) return;
    const norm = IMAGE_BOOST_MODES.includes(mode) ? mode : 'off';
    const labelKey = norm === 'hd_plus'
      ? 'playerBoostHdPlus'
      : (norm === 'ultra_2k' ? 'playerBoostUltra2k' : 'playerBoostOff');
    const icon = norm === 'off' ? '○' : '⚡';
    el.textContent = `${icon} ${i18n.get(labelKey)}`;
    el.setAttribute('data-image-boost', norm);
    el.classList.remove('hidden');
    if (this._boostOsdTimer) {
      clearTimeout(this._boostOsdTimer);
    }
    this._boostOsdTimer = setTimeout(() => {
      el.classList.add('hidden');
      this._boostOsdTimer = null;
    }, 2200);
  }

  handleNativeImageBoost(mode) {
    const norm = IMAGE_BOOST_MODES.includes(mode) ? mode : 'off';
    if (this.player) {
      this.player.imageBoost = norm;
      try {
        localStorage.setItem('fluistream_image_boost', norm);
      } catch {
        // Ignore
      }
      this.player._applyVideoElementBoost(this.player.video, norm);
      if (this.player.hls && norm !== 'off') {
        this.player.hls.capLevelToPlayerSize = false;
      }
      this.player._syncWebGlUpscaler?.(true);
    }
    if (this.multiScreen) {
      this.multiScreen.imageBoost = norm;
      for (const slot of this.multiScreen.slots.values()) {
        if (slot.video) {
          this.multiScreen.urlHelper._applyVideoElementBoost(slot.video, norm);
        }
      }
    }
    this.syncImageBoostUi(norm);
    this.showImageBoostOsd(norm);
    storage.saveSettings({ imageBoost: norm });
    return norm;
  }

  handleNativeBack() {
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    if (activeEl && activeEl.dataset?.tvEditing === 'true') {
      this._setTvInputEditing(activeEl, false);
      return 'handled';
    }
    if (this.dom.seasonsPopup && !this.dom.seasonsPopup.classList.contains('hidden')) {
      this.dom.seasonsPopup.classList.add('hidden');
      return 'handled';
    }
    if (this.dom.playerToolsMenu && !this.dom.playerToolsMenu.classList.contains('hidden')) {
      this.closePlayerToolsMenu(true);
      return 'handled';
    }
    const openModals = Array.from(document.querySelectorAll('.modal-backdrop:not(.hidden)'));
    if (openModals.length > 0) {
      this.closeModal(openModals[openModals.length - 1]);
      return 'handled';
    }
    if (this.isUpdateToastVisible?.() && activeEl && this.dom?.updateToast?.contains?.(activeEl)) {
      this.dismissUpdateToast({ rememberDismissal: true });
      return 'handled';
    }
    if (this.isPlayerFullscreen()) {
      this.player?.toggleFullscreen();
      return 'handled';
    }
    if (['settings', 'epg', 'notifications', 'multiscreen'].includes(this.activeScreen)) {
      const target = this.previousScreen && this.previousScreen !== this.activeScreen ? this.previousScreen : 'home';
      this.navigateToScreen(this.playlist.items.length > 0 ? target : 'empty');
      return 'handled';
    }
    if (this.activeScreen === 'browse') {
      if (this.dom.splitSidebar?.classList.contains('open-mobile')) {
        this.setMobileSidebarOpen(false);
        return 'handled';
      }
      if (this.sidebarDrillMode === 'items') {
        this.closeEnteredCategory();
        return 'handled';
      }
      this.navigateToScreen('home');
      return 'handled';
    }
    if (this.isUpdateToastVisible?.()) {
      this.dismissUpdateToast({ rememberDismissal: true });
      return 'handled';
    }
    return 'root';
  }

  handleMediaEnded() {
    this._flushCurrentWatchProgress(true);
    const finished = this.currentPlayingItem;
    if (finished && finished.type !== ItemType.LIVE && finished.id) {
      storage.setWatched(finished.id, true);
      this._refreshWatchedUi();
    }
    const cfg = storage.getSettings();
    if (!cfg.autoPlayNext || !finished) return;
    if (finished.type === ItemType.SERIES) {
      this.playAdjacentEpisode(1);
    }
  }

  _flushCurrentWatchProgress(forceEnded = false) {
    const item = this.currentPlayingItem;
    if (!item || item.type === ItemType.LIVE) return;
    const isHtml5 = !window.androidBridge && this.player?.currentEngine !== 'vlc';
    let cur = Number(this._lastPlaybackTime) || 0;
    let dur = Number(this._lastPlaybackDuration) || Number(this.currentDuration) || 0;
    if (isHtml5 && this.dom.video) {
      const vCur = Number(this.dom.video.currentTime);
      const vDur = Number(this.dom.video.duration);
      if (Number.isFinite(vDur) && vDur > 0) dur = vDur;
      if (Number.isFinite(vCur) && vCur > 0) cur = vCur;
    }
    if (dur <= 10) return;
    if (forceEnded) {
      storage.saveWatchProgress(item.id, dur, dur);
    } else if (cur > 0) {
      storage.saveWatchProgress(item.id, cur, dur);
    }
  }

  startClock() {
    this.updateClock();
    setInterval(() => this.updateClock(), 15000);
  }

  updateClock() {
    const now = new Date();
    const cfg = storage.getSettings();
    const lang = i18n.currentLanguage || 'pt-BR';
    const hour12 = cfg.timeFormat === '12h';
    if (this.dom.headerClockTime) {
      try {
        this.dom.headerClockTime.textContent = new Intl.DateTimeFormat(lang, {
          hour: '2-digit',
          minute: '2-digit',
          hour12
        }).format(now);
      } catch {
        this.dom.headerClockTime.textContent = now.toTimeString().slice(0, 5);
      }
    }
    if (this.dom.headerClockDate) {
      try {
        this.dom.headerClockDate.textContent = new Intl.DateTimeFormat(lang, {
          weekday: 'short',
          day: '2-digit',
          month: 'short'
        }).format(now);
      } catch {
        this.dom.headerClockDate.textContent = now.toLocaleDateString();
      }
    }
    if (this.dom.skyEpgClock) {
      this.dom.skyEpgClock.textContent = this.dom.headerClockTime?.textContent || this.epg.formatTime(now);
    }
    if (this.isLiveTvPlaybackActive?.() && this.isPlayerFullscreen?.()) {
      this.syncLiveSkyEpgOverlay?.({ resetFocus: false, wake: false });
    }
  }

  resolveEffectiveDeviceMode(mode = storage.getSettings().deviceMode || 'auto') {
    if (mode === 'tv' || mode === 'mobile' || mode === 'desktop') return mode;
    if (typeof window === 'undefined') return 'desktop';
    try {
      if (window.androidBridge && typeof window.androidBridge.isTv === 'function' && window.androidBridge.isTv()) {
        return 'tv';
      }
    } catch (_) { /* ignore */ }
    const ua = navigator?.userAgent || '';
    const isTvUa = /(android tv|smarttv|googletv|aft[a-z0-9]|bravia|mibox|tizen|webos)/i.test(ua);
    const hasCoarse = typeof window.matchMedia === 'function' && window.matchMedia('(hover: none) and (pointer: coarse)').matches;
    const hasNoPointer = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: none)').matches;
    if (isTvUa || hasNoPointer) return 'tv';
    const hasMobileUa = /android.*mobile|iphone|ipod|blackberry|iemobile|opera mini|mobile/i.test(ua);
    const minViewportSide = Math.min(window.innerWidth || 0, window.innerHeight || 0);
    if (hasCoarse || hasMobileUa || (('ontouchstart' in window) && minViewportSide <= 900)) return 'mobile';
    return 'desktop';
  }

  setMobileSidebarOpen(open) {
    const isOpen = Boolean(open);
    this.dom.splitSidebar?.classList.toggle('open-mobile', isOpen);
    this.dom.sidebarBackdrop?.classList.toggle('hidden', !isOpen);
    if (typeof document !== 'undefined') {
      document.body.classList.toggle('mobile-drawer-open', isOpen);
    }
    this.updateNativeOverlayVisibility();
  }

  updateNativeOverlayVisibility() {
    if (this.player) {
      const hasOpenModal = typeof document !== 'undefined' && Boolean(document.querySelector('.modal-backdrop:not(.hidden)'));
      const toolsMenuOpen = Boolean(this.dom.playerToolsMenu && !this.dom.playerToolsMenu.classList.contains('hidden'));
      const isAndroidNative = typeof window !== 'undefined' && Boolean(window.androidBridge?.updatePlayerLayout);
      const canShowSingle = this.activeScreen === 'browse' && Boolean(this.currentPlayingItem) && !(isAndroidNative && (toolsMenuOpen || hasOpenModal));
      this.player.setOverlayVisible(canShowSingle);
      if (canShowSingle) {
        this.player.reportLayout();
      }
    }
    this.multiScreen?.reportLayout();
  }

  isPlayerFullscreen() {
    if (typeof document === 'undefined') return Boolean(this.player?._isDesktopFullscreen);
    return Boolean(
      this.player?._isDesktopFullscreen ||
      document.fullscreenElement ||
      document.webkitFullscreenElement ||
      document.body?.classList?.contains('desktop-fullscreen') ||
      this.dom?.playerContainer?.classList?.contains('is-fullscreen')
    );
  }

  isSingleClickFullscreenMode() {
    const effective = this.resolveEffectiveDeviceMode();
    return effective === 'tv'
      || (typeof window !== 'undefined' && Boolean(window.androidBridge))
      || (typeof document !== 'undefined' && document.body.classList.contains('is-android-app'));
  }

  applyDeviceMode() {
    const cfg = storage.getSettings();
    const mode = cfg.deviceMode || 'auto';
    const effective = this.resolveEffectiveDeviceMode(mode);
    const rootEl = typeof document !== 'undefined' ? document.documentElement : null;
    if (mode === 'auto') {
      document.body.removeAttribute('data-device-mode');
      rootEl?.removeAttribute('data-device-mode');
    } else {
      document.body.setAttribute('data-device-mode', mode);
      rootEl?.setAttribute('data-device-mode', mode);
    }
    document.body.setAttribute('data-effective-device-mode', effective);
    rootEl?.setAttribute('data-effective-device-mode', effective);
    const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : '';
    const chromeMatch = ua.match(/Chrome\/(\d+)/);
    const isOldWebView = Boolean(chromeMatch && Number(chromeMatch[1]) > 0 && Number(chromeMatch[1]) < 88);
    const perfTier = (this.isLowMemoryDevice() || isOldWebView) ? 'low' : 'standard';
    document.body.setAttribute('data-perf-tier', perfTier);
    rootEl?.setAttribute('data-perf-tier', perfTier);
    document.body.setAttribute('data-orientation-lock', 'landscape');
    document.body.classList.add('force-horizontal-layout');
    this.syncViewportCssVars?.();
    try {
      if (window.screen?.orientation?.lock) {
        window.screen.orientation.lock('landscape').catch(() => {});
      }
    } catch (_) {}
    this.updateSettingsTileSubtitles();
  }

  updateSettingsTileSubtitles() {
    const cfg = storage.getSettings();
    if (this.dom.tileTimeFormatSub) {
      this.dom.tileTimeFormatSub.textContent = cfg.timeFormat === '12h' ? i18n.get('timeFormat12h') : i18n.get('timeFormat24h');
    }
    if (this.dom.tileParentalSub) {
      this.dom.tileParentalSub.textContent = cfg.parentalPinHash ? 'PIN Active' : 'Off';
    }
    if (this.dom.tileStreamFormatSub) {
      const modeMap = {
        auto: i18n.get('playerStreamAuto'),
        hls: i18n.get('playerStreamHls'),
        ts: i18n.get('playerStreamTs'),
        direct: i18n.get('playerStreamDirect')
      };
      this.dom.tileStreamFormatSub.textContent = modeMap[cfg.streamMode || 'auto'] || modeMap.auto;
    }
    if (this.dom.tileAutomationSub) {
      const intervalHrs = cfg.autoRefreshIntervalHours || 24;
      const refreshText = cfg.autoRefresh ? `${intervalHrs}h` : 'Off';
      const reconnectEnabled = cfg.autoReconnect !== false;
      const maxRetries = Number(cfg.autoReconnectMaxRetries ?? 0);
      const reconnectText = reconnectEnabled
        ? (maxRetries === 0 ? '∞' : `${maxRetries}x`)
        : 'Off';
      this.dom.tileAutomationSub.textContent = `${refreshText} • ${i18n.get('autoPlayNextLabel')} • Retry: ${reconnectText}`;
    }
    if (this.dom.tileDeviceModeSub) {
      const mode = cfg.deviceMode || 'auto';
      const effective = this.resolveEffectiveDeviceMode(mode);
      const map = {
        auto: i18n.get('deviceModeAuto'),
        tv: i18n.get('deviceModeTv'),
        desktop: i18n.get('deviceModeDesktop'),
        mobile: i18n.get('deviceModeMobile')
      };
      this.dom.tileDeviceModeSub.textContent = mode === 'auto'
        ? `${map.auto} (${map[effective] || effective})`
        : (map[mode] || map.auto);
    }
  }

  goHome() {
    this.navigateToScreen(this.playlist.items.length > 0 ? 'home' : 'empty');
  }

  // Browse (categories + player) hides the top header; back arrow returns home.
  // Header height is measured (class briefly removed, no paint) so panes reclaim exactly that space.
  syncAppHeaderVisibility() {
    const body = document.body;
    body.classList.remove('app-header-hidden');
    if (this.activeScreen !== 'browse') {
      body.style.removeProperty('--hidden-header-h');
      return;
    }
    body.style.setProperty('--hidden-header-h', `${this.dom.appHeader?.offsetHeight || 0}px`);
    body.classList.add('app-header-hidden');
  }

  navigateToScreen(screenName) {
    this.setMobileSidebarOpen(false);
    if (this.activeScreen === 'multiscreen' && screenName !== 'multiscreen') {
      this.multiScreen.clearAll();
      this._activeMsRenderSig = '';
    }
    if (this.activeScreen === 'epg' && screenName !== 'epg' && this._epgRankingDirty) {
      this._epgRankingDirty = false;
      this.refreshAllEpgSources({ background: true });
    }
    if (['home', 'browse', 'empty'].includes(this.activeScreen) && screenName !== this.activeScreen) {
      this.previousScreen = this.activeScreen;
    }

    this.activeScreen = screenName;

    const views = {
      empty: this.dom.emptyState,
      home: this.dom.homeHubView,
      browse: this.dom.contentView,
      settings: this.dom.settingsHubView,
      epg: this.dom.epgSettingsView,
      notifications: this.dom.notificationsView,
      multiscreen: this.dom.multiscreenView
    };
    Object.entries(views).forEach(([key, el]) => {
      if (el) el.classList.toggle('hidden', key !== screenName);
    });
    this.syncAppHeaderVisibility();

    if (screenName === 'home') this.renderHomeHub();
    if (screenName === 'browse') this.renderBrowseView();
    if (screenName === 'settings') this.updateSettingsTileSubtitles();
    if (screenName === 'epg') this.renderEpgSubscreen();
    if (screenName === 'notifications') this.renderNotifications();

    this._ensureScreenFocus(screenName);
    this.updateNativeOverlayVisibility();
  }

  _isTvNavigationMode() {
    if (typeof window === 'undefined') return false;
    return this.resolveEffectiveDeviceMode() === 'tv' || Boolean(window.androidBridge?.isAndroid?.());
  }

  _isTextEntryElement(el) {
    if (!el) return false;
    const tag = el.tagName;
    if (tag === 'TEXTAREA') return true;
    if (tag !== 'INPUT') return false;
    const inputType = (el.type || 'text').toLowerCase();
    return !['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'file', 'color', 'hidden'].includes(inputType);
  }

  _setTvInputEditing(el, editing, moveFocusDirection = null) {
    if (!el || !this._isTextEntryElement(el)) return;
    if (editing) {
      el.readOnly = false;
      el.dataset.tvEditing = 'true';
      if (typeof document !== 'undefined' && document.activeElement === el && typeof el.blur === 'function') {
        el.blur();
      }
      el.focus({ preventScroll: false });
      try {
        if (typeof el.value === 'string' && typeof el.setSelectionRange === 'function') {
          const len = el.value.length;
          el.setSelectionRange(len, len);
        }
      } catch (_) { /* ignore non-selectable input types */ }
      try {
        if (typeof el.scrollIntoView === 'function') {
          el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
      } catch (_) {}
      try { window.androidBridge?.showKeyboard?.(); } catch (_) { /* ignore */ }
      return;
    }

    el.dataset.tvEditing = 'false';
    if (this._isTvNavigationMode()) {
      el.readOnly = true;
    }
    try { window.androidBridge?.hideKeyboard?.(); } catch (_) { /* ignore */ }
    if (moveFocusDirection) {
      const isModalOpen = Boolean(document.querySelector('.modal-backdrop:not(.hidden)'));
      this.moveSpatialFocus(moveFocusDirection, isModalOpen);
    }
  }

  _ensureScreenFocus(screenName) {
    if (typeof document === 'undefined' || !this._isTvNavigationMode()) return;
    if (document.querySelector('.modal-backdrop:not(.hidden)')) return;
    const active = document.activeElement;
    if (active && active !== document.body && !active.closest('.hidden') && active.offsetWidth > 0) return;

    let target = null;
    if (screenName === 'empty') {
      target = this.dom.btnEmptyImport || this.dom.emptyState?.querySelector('button');
    } else if (screenName === 'settings') {
      target = this.dom.settingsHubView?.querySelector('.settings-tile, button');
    } else if (screenName === 'epg') {
      target = this.dom.epgSettingsView?.querySelector('button, select, input');
    } else if (screenName === 'notifications') {
      target = this.dom.notificationsView?.querySelector('button');
    } else if (screenName === 'multiscreen') {
      target = this.dom.multiscreenView?.querySelector('.multiscreen-slot-actions button, .multiscreen-slot-empty, #btn-multiscreen-back, button');
    } else if (screenName === 'home') {
      target = this.dom.homeHubView?.querySelector('.gradient-tile, .bento-card, button')
        || this.dom.btnMasterSearch;
    } else {
      target = document.querySelector('#main-content-view .sidebar-cat-btn, #main-content-view button')
        || this.dom.btnMasterSearch;
    }

    if (target && typeof target.focus === 'function' && target.offsetWidth > 0) {
      target.focus();
    }
  }

  initI18n() {
    i18n.subscribe(() => {
      i18n.applyToDOM();
      this.updateClock();
      this.updateSettingsTileSubtitles();
      this.syncImageBoostUi(this.player?.imageBoost || storage.getSettings().imageBoost || 'off');
      if (this.dom.settingsPlayerEngineSelect && this.dom.settingsPlayerEngineNotice) {
        const effective = this._syncPlayerEngineSelect(this.dom.settingsPlayerEngineSelect, this.dom.settingsPlayerEngineSelect.value);
        this.updatePlayerEngineNotice(effective, this.dom.settingsPlayerEngineNotice);
      }
      if (this.dom.selectEditPlayerEngine && this.dom.editPlayerEngineNotice) {
        const effective = this._syncPlayerEngineSelect(this.dom.selectEditPlayerEngine, this.dom.selectEditPlayerEngine.value);
        this.updatePlayerEngineNotice(effective, this.dom.editPlayerEngineNotice);
      }
      if (this.activeScreen === 'home') this.renderHomeHub();
      if (this.activeScreen === 'browse') this.renderBrowseView();
      if (this.activeScreen === 'epg') this.renderEpgSubscreen();
      if (this.activeScreen === 'notifications') this.renderNotifications();
      if (this.isUpdateToastVisible() && this._activeUpdateToastInfo) {
        this.renderUpdateToastContent(this._activeUpdateToastInfo);
      }
      if (this.activeSeries && !this.dom.modalSeries?.classList.contains('hidden')) {
        this.openSeriesDetailModal(this.activeSeries);
      } else if (this.activeMovie && !this.dom.modalSeries?.classList.contains('hidden')) {
        this.openMovieDetailModal(this.activeMovie);
      }
      if (this._activeAccountModalProfile && !this.dom.modalAccount?.classList.contains('hidden')) {
        this.renderAccountModalFields(this._activeAccountModalProfile);
      }
    });
    i18n.applyToDOM();

    if (this.dom.langSelect) {
      this.dom.langSelect.value = i18n.currentLanguage;
      this.dom.langSelect.addEventListener('change', (e) => {
        i18n.setLanguage(e.target.value);
      });
    }
  }

  bindEvents() {
    // Brand Home
    if (this.dom.btnBrandHome) {
      const goHome = () => this.goHome();
      this.dom.btnBrandHome.addEventListener('click', goHome);
      this.dom.btnBrandHome.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          goHome();
        }
      });
    }

    // Header Quick Actions
    if (this.dom.btnMasterSearch) {
      this.dom.btnMasterSearch.addEventListener('click', () => this.openMasterSearchModal());
    }
    if (this.dom.btnQuickMultiscreen) {
      this.dom.btnQuickMultiscreen.addEventListener('click', () => this.openModal(this.dom.modalMultiscreen));
    }
    if (this.dom.btnQuickNotifications) {
      this.dom.btnQuickNotifications.addEventListener('click', () => this.navigateToScreen('notifications'));
    }

    // Home Hub Events
    this.dom.bentoCards.forEach(card => {
      const open = () => {
        const view = card.getAttribute('data-bento');
        if (view) this.openBrowseView(view);
      };
      card.addEventListener('click', (e) => {
        if (e.target.closest('.btn-bento-refresh')) return;
        open();
      });
      card.addEventListener('keydown', (e) => {
        if (e.target.closest('.btn-bento-refresh')) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          open();
        }
      });
    });

    [this.dom.btnRefreshLive, this.dom.btnRefreshMovies, this.dom.btnRefreshSeries].forEach(btn => {
      if (!btn) return;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.refreshHomePlaylist(btn);
      });
      btn.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          this.refreshHomePlaylist(btn);
        }
      });
    });

    if (this.dom.btnHomeLiveEpg) {
      this.dom.btnHomeLiveEpg.addEventListener('click', () => {
        this.navigateToScreen('epg');
        this.switchEpgTab('timeline');
      });
    }
    if (this.dom.btnHomeFavourite) {
      this.dom.btnHomeFavourite.addEventListener('click', () => this.openBrowseView('favorites'));
    }
    if (this.dom.btnHomeHistory) {
      this.dom.btnHomeHistory.addEventListener('click', () => this.openBrowseView('history'));
    }
    if (this.dom.btnHomeClearHistory) {
      this.dom.btnHomeClearHistory.addEventListener('click', () => this.clearWatchHistory());
    }
    if (this.dom.btnSidebarClearHistory) {
      this.dom.btnSidebarClearHistory.addEventListener('click', () => this.clearWatchHistory());
    }

    // Split-Pane Sidebar & Browser
    if (this.dom.btnSidebarHome) {
      this.dom.btnSidebarHome.addEventListener('click', () => {
        this.setMobileSidebarOpen(false);
        if (this.sidebarDrillMode === 'items') {
          this.closeEnteredCategory();
        } else {
          this.goHome();
        }
      });
    }
    if (this.dom.sidebarBackdrop) {
      this.dom.sidebarBackdrop.addEventListener('click', () => {
        this.setMobileSidebarOpen(false);
      });
    }
    if (this.dom.btnSidebarClose) {
      this.dom.btnSidebarClose.addEventListener('click', () => {
        if (this.dom.splitSidebar?.classList.contains('open-mobile')) {
          this.setMobileSidebarOpen(false);
          return;
        }
        if (this.sidebarDrillMode === 'items') {
          this.closeEnteredCategory();
        } else {
          this.goHome();
        }
      });
    }

    let sidebarSearchTimer;
    if (this.dom.sidebarCategorySearch) {
      this.dom.sidebarCategorySearch.addEventListener('input', (e) => {
        const val = e.target.value.trim().toLowerCase();
        this.sidebarSearchQuery = val;
        if (this.sidebarDrillMode === 'items') {
          clearTimeout(sidebarSearchTimer);
          sidebarSearchTimer = setTimeout(() => {
            this.renderSidebarItems();
          }, 150);
        } else {
          this.renderSidebarCategories();
        }
      });
    }
    if (this.dom.selectSortItems) {
      this.dom.selectSortItems.addEventListener('change', (e) => {
        this.sortOrder = e.target.value;
        if (this.sidebarDrillMode === 'items') this.renderSidebarItems();
      });
    }
    if (this.dom.selectFilterRating) {
      this.dom.selectFilterRating.addEventListener('change', (e) => {
        this.minRatingFilter = parseFloat(e.target.value) || 0;
        if (this.sidebarDrillMode === 'items') this.renderSidebarItems();
      });
    }

    // Browse EPG Panel (Maximized below player for Live TV)
    if (this.dom.btnEpgModeChannel) {
      this.dom.btnEpgModeChannel.addEventListener('click', () => {
        if (!this.currentPlayingItem || this.currentPlayingItem.type !== ItemType.LIVE) return;
        this.browseEpgMode = 'channel';
        this._lastExtendedEpgSig = '';
        this.updateCurrentEpgDisplay();
      });
    }
    if (this.dom.btnEpgModeAll) {
      this.dom.btnEpgModeAll.addEventListener('click', () => {
        this.browseEpgMode = 'all';
        this._lastExtendedEpgSig = '';
        this.updateCurrentEpgDisplay();
      });
    }
    let browseEpgSearchTimer;
    if (this.dom.inputBrowseEpgSearch) {
      this.dom.inputBrowseEpgSearch.addEventListener('input', () => {
        clearTimeout(browseEpgSearchTimer);
        browseEpgSearchTimer = setTimeout(() => {
          this.browseEpgAllLimit = 60;
          this.browseEpgMode = 'all';
          this._lastExtendedEpgSig = '';
          this.updateCurrentEpgDisplay();
        }, 180);
      });
    }
    if (this.dom.btnBrowseEpgLoadMore) {
      this.dom.btnBrowseEpgLoadMore.addEventListener('click', () => {
        this.browseEpgAllLimit += this.PAGE_SIZE;
        this._lastExtendedEpgSig = '';
        this.updateCurrentEpgDisplay();
      });
    }
    const scrollChannelTimelineBy = (direction) => {
      const list = this.dom.playerEpgExtendedList;
      if (!list || !list.classList.contains('is-channel-timeline')) return;
      const firstCard = list.querySelector('.player-epg-extended-item');
      const step = firstCard ? Math.max(220, firstCard.getBoundingClientRect().width + 12) : Math.max(260, Math.round(list.clientWidth * 0.75));
      if (typeof list.scrollBy === 'function') {
        list.scrollBy({ left: direction * step, behavior: 'smooth' });
      } else {
        list.scrollLeft += direction * step;
      }
    };
    this.dom.btnEpgTimelinePrev?.addEventListener('click', () => scrollChannelTimelineBy(-1));
    this.dom.btnEpgTimelineNext?.addEventListener('click', () => scrollChannelTimelineBy(1));
    if (this.dom.playerEpgExtendedList) {
      this.dom.playerEpgExtendedList.addEventListener('wheel', (e) => {
        const list = this.dom.playerEpgExtendedList;
        if (!list.classList.contains('is-channel-timeline')) return;
        if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
        const descEl = e.target.closest?.('.epg-ext-desc, .epg-ext-body');
        if (descEl && descEl.scrollHeight > descEl.clientHeight + 2) {
          const atTop = descEl.scrollTop <= 0 && e.deltaY < 0;
          const atBottom = descEl.scrollTop + descEl.clientHeight >= descEl.scrollHeight - 1 && e.deltaY > 0;
          if (!atTop && !atBottom) return;
        }
        if (list.scrollWidth > list.clientWidth + 1) {
          e.preventDefault();
          list.scrollLeft += e.deltaY;
        }
      }, { passive: false });
      this.dom.playerEpgExtendedList.addEventListener('click', (e) => {
        const detailCard = e.target.closest('[data-epg-detail-key]');
        if (detailCard) {
          e.preventDefault();
          e.stopPropagation();
          const detail = this._epgDetailLookup?.get(detailCard.getAttribute('data-epg-detail-key'));
          if (detail) this.openEpgProgramModal(detail);
          return;
        }
        const playCard = e.target.closest('[data-browse-epg-play-id]');
        if (!playCard) return;
        const id = playCard.getAttribute('data-browse-epg-play-id');
        const item = this.playlist.items.find(x => String(x.id) === String(id));
        if (item) {
          if (this.currentPlayingItem && String(this.currentPlayingItem.id) === String(item.id) && !this.player?.isStopped) {
            if (!this.isPlayerFullscreen()) {
              this.player?.toggleFullscreen();
            }
            return;
          }
          this.playChannel(item, { preserveEpgMode: true });
        }
      });
      this.dom.playerEpgExtendedList.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const detailCard = e.target.closest('[data-epg-detail-key]');
        if (detailCard) {
          e.preventDefault();
          e.stopPropagation();
          const detail = this._epgDetailLookup?.get(detailCard.getAttribute('data-epg-detail-key'));
          if (detail) this.openEpgProgramModal(detail);
          return;
        }
        const playCard = e.target.closest('[data-browse-epg-play-id]');
        if (playCard) {
          e.preventDefault();
          playCard.click();
        }
      });
      this.dom.playerEpgExtendedList.addEventListener('scroll', () => {
        if (this.browseEpgMode !== 'all') return;
        const el = this.dom.playerEpgExtendedList;
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 220) {
          this.maybeAutoLoadMoreBrowseEpg();
        }
      }, { passive: true });
      this.dom.playerEpgExtendedList.addEventListener('error', (e) => {
        const img = e.target;
        if (!img || img.tagName !== 'IMG') return;
        const itemId = img.getAttribute('data-thumb-id');
        const entry = itemId ? (this.playlist.items || []).find(x => String(x.id) === String(itemId)) : null;
        this.handleMediaImageError(img, entry, false);
      }, true);
    }

    if (this.dom.homeFeaturedList) {
      this.dom.homeFeaturedList.addEventListener('error', (e) => {
        const img = e.target;
        if (!img || img.tagName !== 'IMG' || !img.classList.contains('featured-item-thumb')) return;
        const itemId = img.getAttribute('data-thumb-id');
        const entry = itemId
          ? ((this.playlist.items || []).find(x => String(x.id) === String(itemId))
            || (storage.getRecents() || []).find(x => String(x.id) === String(itemId)))
          : null;
        const isSeries = Boolean(entry?.totalSeasons || entry?.type === ItemType.SERIES);
        this.handleMediaImageError(img, entry, isSeries);
      }, true);
    }

    if (this.dom.seriesPoster) {
      this.dom.seriesPoster.addEventListener('error', () => {
        const entry = this.activeSeries || this.activeMovie;
        this.handleMediaImageError(this.dom.seriesPoster, entry, Boolean(this.activeSeries));
      });
    }

    if (this.dom.seriesEpisodesContainer) {
      this.dom.seriesEpisodesContainer.addEventListener('error', (e) => {
        const img = e.target;
        if (!img || img.tagName !== 'IMG') return;
        const currentSrc = img.getAttribute('src') || '';
        const seriesFallback = (this.activeSeries?.logo && this.activeSeries.logo !== 'assets/logo.svg' && !this.activeSeries._logoFailed)
          ? this.activeSeries.logo
          : 'assets/logo.svg';
        img.src = (seriesFallback && seriesFallback !== currentSrc) ? seriesFallback : 'assets/logo.svg';
      }, true);
    }

    if (this.dom.channelActionsLogo) {
      this.dom.channelActionsLogo.addEventListener('error', () => {
        const id = this._activeChannelActionId;
        const entry = id
          ? ((this.currentFilteredItems || []).find(x => String(x.id) === String(id))
            || (this.playlist.items || []).find(x => String(x.id) === String(id))
            || (this.currentFilteredSeries || []).find(s => String(s.id) === String(id)))
          : null;
        const isSeries = Boolean(entry?.totalSeasons || entry?.type === ItemType.SERIES);
        this.handleMediaImageError(this.dom.channelActionsLogo, entry, isSeries);
      });
    }

    if (this.dom.currentChannelLogo) {
      this.dom.currentChannelLogo.addEventListener('error', () => {
        const entry = this.currentPlayingItem;
        if (!entry) {
          this.dom.currentChannelLogo.classList.add('hidden');
          return;
        }
        const isSeries = Boolean(entry.totalSeasons || entry.type === ItemType.SERIES);
        this.handleMediaImageError(this.dom.currentChannelLogo, entry, isSeries).then(() => {
          const nextSrc = this.dom.currentChannelLogo?.getAttribute('src') || '';
          if (!nextSrc || nextSrc.endsWith('assets/logo.svg')) {
            this.dom.currentChannelLogo?.classList.add('hidden');
          }
        });
      });
    }

    // Player Controls & Internal Tools Menu
    const stopPointerBubble = (el) => {
      if (!el) return;
      ['pointerdown', 'mousedown'].forEach(evt => el.addEventListener(evt, (e) => e.stopPropagation()));
    };
    const openOrTogglePlayerTools = (e) => {
      e.stopPropagation();
      this.wakePlayerControls();
      this._playerToolsReturnFocus = e.currentTarget || this.dom.btnMetaPlayerTools || this.dom.btnPlayerTools;
      const inHtml5Fs = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
      if (!inHtml5Fs && this.player?.currentEngine === 'vlc' && typeof window !== 'undefined' && window.chrome?.webview) {
        this.player.notifyNativeVlc('TOGGLE_TOOLS_MENU');
        return;
      }
      this.togglePlayerToolsMenu();
    };
    if (this.dom.btnPlayerTools) {
      stopPointerBubble(this.dom.btnPlayerTools);
      this.dom.btnPlayerTools.addEventListener('click', openOrTogglePlayerTools);
    }
    if (this.dom.playerToolsMenu) {
      stopPointerBubble(this.dom.playerToolsMenu);
    }
    if (this.dom.btnMetaPlayerTools) {
      this.dom.btnMetaPlayerTools.addEventListener('click', openOrTogglePlayerTools);
    }
    if (this.dom.btnMetaPlayerFullscreen) {
      this.dom.btnMetaPlayerFullscreen.addEventListener('click', (e) => {
        e.stopPropagation();
        this.player?.toggleFullscreen();
      });
    }
    if (this.dom.btnPlayerToolsClose) {
      this.dom.btnPlayerToolsClose.addEventListener('click', (e) => {
        e.stopPropagation();
        this.closePlayerToolsMenu(true);
      });
    }
    if (this.dom.btnPlayerPrevEpisode) {
      this.dom.btnPlayerPrevEpisode.addEventListener('click', () => this.playAdjacentEpisode(-1));
    }
    if (this.dom.btnPlayerNextEpisode) {
      this.dom.btnPlayerNextEpisode.addEventListener('click', () => this.playAdjacentEpisode(1));
    }
    if (this.dom.btnToolsPrevEpisode) {
      stopPointerBubble(this.dom.btnToolsPrevEpisode);
      this.dom.btnToolsPrevEpisode.addEventListener('click', () => this.playAdjacentEpisode(-1));
    }
    if (this.dom.btnToolsNextEpisode) {
      stopPointerBubble(this.dom.btnToolsNextEpisode);
      this.dom.btnToolsNextEpisode.addEventListener('click', () => this.playAdjacentEpisode(1));
    }
    document.addEventListener('click', (e) => {
      if (!this.dom.playerToolsMenu || this.dom.playerToolsMenu.classList.contains('hidden')) return;
      if (e.target.closest('#player-tools-menu, #btn-player-tools, #btn-meta-player-tools')) return;
      this.closePlayerToolsMenu(false);
    });
    if (this.dom.btnPlayerPlayPause) this.dom.btnPlayerPlayPause.addEventListener('click', () => this.player.togglePlay());
    if (this.dom.playerCenterHit) {
      let centerClickTimer = null;
      this.dom.playerCenterHit.addEventListener('click', (e) => {
        if (!this.currentPlayingItem) return;
        this.wakePlayerControls();
        if (this.dom.playerToolsMenu && !this.dom.playerToolsMenu.classList.contains('hidden')) {
          this.closePlayerToolsMenu(false);
          e.stopPropagation();
          return;
        }
        e.stopPropagation();
        if (e.target.closest('#btn-player-center-toggle')) {
          clearTimeout(centerClickTimer);
          this.player.togglePlay();
          return;
        }
        if (this.isSingleClickFullscreenMode()) {
          clearTimeout(centerClickTimer);
          if (Date.now() < (this._suppressAutoFullscreenUntil || 0)) return;
          if (!this.isPlayerFullscreen()) {
            this.player.toggleFullscreen();
          }
          return;
        }
        clearTimeout(centerClickTimer);
        centerClickTimer = setTimeout(() => {
          this.player.togglePlay();
        }, 180);
      });
      this.dom.playerCenterHit.addEventListener('dblclick', (e) => {
        if (!this.currentPlayingItem || this.isSingleClickFullscreenMode()) return;
        e.stopPropagation();
        clearTimeout(centerClickTimer);
        this.player.toggleFullscreen();
      });
    }
    if (this.dom.playerContainer) {
      this.dom.playerContainer.addEventListener('click', (e) => {
        if (!this.currentPlayingItem) return;
        this.wakePlayerControls();
        if (!this.isSingleClickFullscreenMode()) return;
        if (Date.now() < (this._suppressAutoFullscreenUntil || 0)) return;
        if (this.isPlayerFullscreen()) return;
        if (e.target.closest('.player-error-overlay, #player-center-hit, #btn-player-tools, #player-tools-menu, button, select, input, a')) return;
        this.player.toggleFullscreen();
      });
      ['mousemove', 'pointermove', 'pointerdown', 'touchstart'].forEach(evt => {
        this.dom.playerContainer.addEventListener(evt, () => {
          if (this.currentPlayingItem) this.wakePlayerControls();
        }, { passive: true });
      });
      this.dom.playerContainer.addEventListener('mouseleave', () => {
        if (this._isPlayerPlaying && this.dom.playerToolsMenu?.classList.contains('hidden') && !document.fullscreenElement && !document.webkitFullscreenElement && !document.body?.classList?.contains('desktop-fullscreen')) {
          clearTimeout(this._playerIdleTimer);
          this.dom.playerContainer?.classList.add('is-user-idle');
        }
      });
    }
    const onFsWake = () => {
      const isFs = Boolean(this.isPlayerFullscreen?.());
      this._skyEpgManualHidden = false;
      this.syncLiveSkyEpgOverlay?.({ resetFocus: isFs, wake: isFs });
      if (this.currentPlayingItem) this.wakePlayerControls();
    };
    document.addEventListener('fullscreenchange', onFsWake);
    document.addEventListener('webkitfullscreenchange', onFsWake);

    // SKY Live TV Fullscreen EPG Overlay Events
    if (this.dom.liveSkyEpgOverlay) {
      ['click', 'pointerdown', 'mousedown', 'dblclick'].forEach(evt => {
        this.dom.liveSkyEpgOverlay.addEventListener(evt, (e) => {
          e.stopPropagation();
          if (this.currentPlayingItem) this.wakePlayerControls();
        });
      });
      this.dom.liveSkyEpgOverlay.addEventListener('mouseenter', () => {
        this._skyEpgHovering = true;
        this.dom.playerContainer?.classList.add('sky-epg-pinned');
        this.clearPlayerIdleTimer();
      });
      this.dom.liveSkyEpgOverlay.addEventListener('mouseleave', () => {
        this._skyEpgHovering = false;
        this.dom.playerContainer?.classList.remove('sky-epg-pinned');
        if (this.currentPlayingItem) this.wakePlayerControls();
      });
      this.dom.skyEpgTrack?.addEventListener('wheel', (e) => {
        const track = this.dom.skyEpgTrack;
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && track.scrollWidth > track.clientWidth + 1) {
          e.preventDefault();
          track.scrollLeft += e.deltaY;
        }
      }, { passive: false });
      this.dom.skyEpgTrack?.addEventListener('click', (e) => {
        const progBtn = e.target.closest?.('[data-sky-idx]');
        if (!progBtn) return;
        const idx = parseInt(progBtn.getAttribute('data-sky-idx'), 10);
        if (Number.isFinite(idx)) {
          this._skyEpgFocusIdx = idx;
          this._renderSkyEpgOverlayState();
          this.wakePlayerControls();
        }
      });
    }
    this.dom.btnSkyJumpBack?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.jumpSkyEpgHours(-12);
    });
    this.dom.btnSkyJumpFwd?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.jumpSkyEpgHours(12);
    });
    this.dom.btnSkyJumpNow?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.jumpSkyEpgToNow();
    });
    this.dom.btnSkyChPrev?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.navigateChannel(-1);
    });
    this.dom.btnSkyChNext?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.navigateChannel(1);
    });
    this.dom.btnSkyEpgTools?.addEventListener('click', (e) => {
      e.stopPropagation();
      this._playerToolsReturnFocus = e.currentTarget;
      this.togglePlayerToolsMenu();
    });
    this.dom.btnSkyEpgExitFs?.addEventListener('click', (e) => {
      e.stopPropagation();
      this.player?.toggleFullscreen();
    });
    if (this.dom.btnPlayerStop) this.dom.btnPlayerStop.addEventListener('click', () => this.stopPlayback());
    if (this.dom.btnPlayerClose) this.dom.btnPlayerClose.addEventListener('click', () => this.closePlayerAndReset());
    if (this.dom.btnPlayerFullscreen) {
      this.dom.btnPlayerFullscreen.addEventListener('click', (e) => {
        e.stopPropagation();
        this.closePlayerToolsMenu(false);
        this.player.toggleFullscreen();
      });
    }
    if (this.dom.btnPlayerPip) {
      this.dom.btnPlayerPip.addEventListener('click', (e) => {
        e.stopPropagation();
        this.closePlayerToolsMenu(false);
        this.player.togglePip();
      });
    }
    if (this.dom.selectPlayerAudio) {
      this.dom.selectPlayerAudio.addEventListener('change', (e) => this.player.setAudioTrack(parseInt(e.target.value, 10)));
    }
    if (this.dom.selectPlayerSubtitles) {
      this.dom.selectPlayerSubtitles.addEventListener('change', (e) => this.player.setSubtitleTrack(parseInt(e.target.value, 10)));
    }
    if (this.dom.inputVolume) {
      this.dom.inputVolume.addEventListener('input', (e) => {
        this.player.setVolume(parseFloat(e.target.value));
        this.syncVolumeUi();
      });
    }
    if (this.dom.btnMute) {
      this.dom.btnMute.addEventListener('click', () => {
        this.player.toggleMute();
        this.syncVolumeUi();
      });
    }
    if (this.dom.aspectSelect) {
      this.dom.aspectSelect.addEventListener('change', (e) => this.player.setAspectRatio(e.target.value));
    }
    if (this.dom.imageBoostSelect) {
      this.dom.imageBoostSelect.addEventListener('change', (e) => this.setImageBoostMode(e.target.value));
    }
    if (this.dom.btnMetaImageBoost) {
      this.dom.btnMetaImageBoost.addEventListener('click', (e) => {
        e.stopPropagation();
        const nextMode = this.player?.cycleImageBoost ? this.player.cycleImageBoost() : 'off';
        this.multiScreen?.setImageBoost?.(nextMode);
        this.syncImageBoostUi(nextMode);
        this.showImageBoostOsd(nextMode);
        storage.saveSettings({ imageBoost: nextMode });
      });
    }
    if (this.dom.streamModeSelect) {
      this.dom.streamModeSelect.addEventListener('change', () => {
        if (this.currentPlayingItem) {
          this.playChannel(this.currentPlayingItem, {
            skipResumePrompt: true,
            startTimeSec: Math.floor(this._lastPlaybackTime || 0)
          });
        }
      });
    }
    if (this.dom.playerEngineSelect) {
      this.dom.playerEngineSelect.addEventListener('change', () => {
        if (this.currentPlayingItem) {
          this.playChannel(this.currentPlayingItem, {
            skipResumePrompt: true,
            startTimeSec: Math.floor(this._lastPlaybackTime || 0)
          });
        }
      });
    }

    if (this.dom.btnLoadMore) {
      this.dom.btnLoadMore.addEventListener('click', () => {
        if (this.sidebarDrillMode === 'items') {
          this.appendSidebarItemsBatch(this.PAGE_SIZE);
        }
      });
    }

    // Sidebar Delegation (Categories & Drilled Items)
    if (this.dom.sidebarCategoryList) {
      let pointerTimer = null;
      let pointerStartX = 0;
      let pointerStartY = 0;
      const clearPointerTimer = () => {
        if (pointerTimer) {
          clearTimeout(pointerTimer);
          pointerTimer = null;
        }
      };

      this.dom.sidebarCategoryList.addEventListener('click', async (e) => {
        if (this._channelLongPressFired || Date.now() < (this._suppressChannelClickUntil || 0)) {
          this._channelLongPressFired = false;
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        const catBtn = e.target.closest('.sidebar-cat-btn');
        if (catBtn) {
          await this.selectSidebarGroup(catBtn.getAttribute('data-group'));
          return;
        }
        const favBtn = e.target.closest('.sidebar-item-fav');
        if (favBtn) {
          e.stopPropagation();
          const id = favBtn.getAttribute('data-fav-id');
          const isNowFav = storage.toggleFavorite(id);
          favBtn.classList.toggle('is-fav', isNowFav);
          if (this.dom.homeCountFav) {
            this.dom.homeCountFav.textContent = this._formatFavSub(storage.getFavorites().length);
          }
          if (this.currentView === 'favorites' || this.selectedGroup === '__favorites__') {
            this.renderSidebarItems();
          }
          return;
        }
        const row = e.target.closest('.sidebar-item-row');
        if (row) {
          if (e.detail === 0) {
            e.preventDefault();
            return;
          }
          this.activateChannelRow(row);
        }
      });

      // Context menu (botão direito ou long press touch nativo) no canal
      this.dom.sidebarCategoryList.addEventListener('contextmenu', (e) => {
        const row = e.target.closest('.sidebar-item-row');
        if (row) {
          e.preventDefault();
          e.stopPropagation();
          this._clearChannelLongPressTimer?.();
          clearPointerTimer();
          this._channelLongPressFired = true;
          this._suppressChannelClickUntil = Date.now() + 600;
          const id = row.getAttribute('data-id');
          this.openChannelActionsModal(id, row);
        }
      });

      // Pointer / touch long-press no canal
      this.dom.sidebarCategoryList.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        const row = e.target.closest('.sidebar-item-row');
        if (row && !e.target.closest('.sidebar-item-fav')) {
          clearPointerTimer();
          pointerStartX = e.clientX;
          pointerStartY = e.clientY;
          pointerTimer = setTimeout(() => {
            pointerTimer = null;
            this._channelLongPressFired = true;
            this._suppressChannelClickUntil = Date.now() + 600;
            const id = row.getAttribute('data-id');
            this.openChannelActionsModal(id, row);
          }, 450);
        }
      });
      this.dom.sidebarCategoryList.addEventListener('pointerup', clearPointerTimer);
      this.dom.sidebarCategoryList.addEventListener('pointercancel', clearPointerTimer);
      this.dom.sidebarCategoryList.addEventListener('pointermove', (e) => {
        if (pointerTimer) {
          const dx = Math.abs((e.clientX || 0) - pointerStartX);
          const dy = Math.abs((e.clientY || 0) - pointerStartY);
          if (dx > 16 || dy > 16) {
            clearPointerTimer();
          }
        }
      });

      // D-Pad remote long-press (clique e segurar no controle) vs clique curto
      this.dom.sidebarCategoryList.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const row = e.target.closest('.sidebar-item-row');
        if (row && !e.target.closest('.sidebar-item-fav')) {
          e.preventDefault();
          e.stopPropagation();
          if (e.repeat) return;

          this._clearChannelLongPressTimer?.();
          this._channelLongPressFired = false;
          this._pressedSidebarRow = row;
          this._channelLongPressTimer = setTimeout(() => {
            this._channelLongPressFired = true;
            this._pressedSidebarRow = null;
            this._suppressChannelClickUntil = Date.now() + 600;
            this._channelLongPressTimer = null;
            const id = row.getAttribute('data-id');
            this.openChannelActionsModal(id, row);
          }, 450);
        }
      });
      this.dom.sidebarCategoryList.addEventListener('keyup', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const row = e.target.closest('.sidebar-item-row');
        if (row && !e.target.closest('.sidebar-item-fav')) {
          e.preventDefault();
          e.stopPropagation();
          const pressedRow = this._pressedSidebarRow;
          this._pressedSidebarRow = null;
          this._clearChannelLongPressTimer?.();
          // Ignora keyup órfão (ex: Enter pressionado em modal/X/busca cujo foco voltou à linha antes do release)
          if (pressedRow !== row) {
            return;
          }
          if (this._channelLongPressFired || Date.now() < (this._suppressChannelClickUntil || 0)) {
            this._channelLongPressFired = false;
            return;
          }
          this.activateChannelRow(row);
        }
      });
      this.dom.sidebarCategoryList.addEventListener('scroll', () => {
        const el = this.dom.sidebarCategoryList;
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 260) {
          this.maybeAutoLoadMoreSidebarItems();
        }
      }, { passive: true });
      this.dom.sidebarCategoryList.addEventListener('error', (e) => {
        const img = e.target;
        if (!img || img.tagName !== 'IMG' || !img.classList.contains('sidebar-item-thumb')) return;
        const itemId = img.getAttribute('data-thumb-id');
        if (!itemId) {
          img.src = 'assets/logo.svg';
          return;
        }
        const isSeries = this._isSeriesGroupingActive();
        const pool = isSeries ? (this.currentFilteredSeries || []) : (this.currentFilteredItems || []);
        const entry = pool.find(x => String(x.id) === String(itemId));
        this.handleMediaImageError(img, entry, isSeries);
      }, true);
    }

    // Settings Hub & Tiles
    if (this.dom.btnOpenSettings) {
      this.dom.btnOpenSettings.addEventListener('click', () => this.navigateToScreen('settings'));
    }
    if (this.dom.btnSettingsBack) {
      this.dom.btnSettingsBack.addEventListener('click', () => {
        this.navigateToScreen(this.playlist.items.length > 0 ? (this.previousScreen || 'home') : 'empty');
      });
    }
    if (this.dom.settingsTileGrid) {
      this.dom.settingsTileGrid.addEventListener('click', (e) => {
        const tile = e.target.closest('.settings-tile');
        if (!tile) return;
        this.handleSettingsTileClick(tile.getAttribute('data-settings-tile'));
      });
    }

    if (this.dom.btnCloseSettings) this.dom.btnCloseSettings.addEventListener('click', () => this.closeModal(this.dom.modalSettings));
    if (this.dom.settingsPlayerEngineSelect) {
      this.dom.settingsPlayerEngineSelect.addEventListener('change', (e) => {
        this.updatePlayerEngineNotice(e.target.value, this.dom.settingsPlayerEngineNotice);
      });
    }
    if (this.dom.selectEditPlayerEngine) {
      this.dom.selectEditPlayerEngine.addEventListener('change', (e) => {
        this.updatePlayerEngineNotice(e.target.value, this.dom.editPlayerEngineNotice);
      });
    }
    if (this.dom.settingsAdvancedDetails) {
      this.dom.settingsAdvancedDetails.addEventListener('toggle', () => {
        if (this.dom.settingsAdvancedDetails.open) this.ensureLocalProxyStarted();
      });
    }
    if (this.dom.btnUseLocalProxy) {
      this.dom.btnUseLocalProxy.addEventListener('click', () => {
        if (this.dom.corsInput) this.dom.corsInput.value = 'http://127.0.0.1:8787/?';
      });
    }
    if (this.dom.btnSaveSettings) {
      this.dom.btnSaveSettings.addEventListener('click', () => {
        const cfg = storage.getSettings();
        if (this.dom.corsInput) cfg.corsProxy = this.dom.corsInput.value.trim();
        if (this.dom.settingsPlayerEngineSelect) {
          const isDesktop = Boolean(window.chrome?.webview);
          if (isDesktop || this.dom.settingsPlayerEngineSelect.value !== 'vlc') {
            cfg.playerEngine = this.dom.settingsPlayerEngineSelect.value;
          }
        }
        if (cfg.playerEngine === 'hls') {
          this.ensureLocalProxyStarted();
        }
        if (this.dom.settingsHistoryLimitSelect) {
          const parsedHistory = parseInt(this.dom.settingsHistoryLimitSelect.value, 10);
          cfg.historyLimit = Number.isFinite(parsedHistory) ? Math.max(0, Math.min(500, parsedHistory)) : 30;
        }
        if (this.dom.settingsAutoRefreshCheck) {
          cfg.autoRefresh = Boolean(this.dom.settingsAutoRefreshCheck.checked);
        }
        if (this.dom.settingsRefreshIntervalSelect) {
          cfg.autoRefreshIntervalHours = parseInt(this.dom.settingsRefreshIntervalSelect.value, 10) || 24;
        }
        if (this.dom.settingsAutoReconnectCheck) {
          cfg.autoReconnect = Boolean(this.dom.settingsAutoReconnectCheck.checked);
        }
        if (this.dom.settingsAutoReconnectRetriesSelect) {
          const parsedRetries = parseInt(this.dom.settingsAutoReconnectRetriesSelect.value, 10);
          cfg.autoReconnectMaxRetries = Number.isFinite(parsedRetries) ? Math.max(0, Math.min(999, parsedRetries)) : 0;
        }
        storage.saveSettings(cfg);
        this._syncPlayerAutoReconnect(cfg);
        this.updateSettingsTileSubtitles();
        this.closeModal(this.dom.modalSettings);
        if (this.activeScreen === 'home') this.renderHomeHub();
        if (this.activeScreen === 'browse') this.renderSidebarPanel();
        if (this.currentPlayingItem) {
          this.playChannel(this.currentPlayingItem, {
            skipResumePrompt: true,
            startTimeSec: Math.floor(this._lastPlaybackTime || 0)
          });
        }
      });
    }
    if (this.dom.btnClearHistory) {
      this.dom.btnClearHistory.addEventListener('click', () => {
        if (this.clearWatchHistory() && this.dom.settingsHistoryStatus) {
          this.dom.settingsHistoryStatus.textContent = i18n.get('historyCleared');
        }
      });
    }
    if (this.dom.btnClearAllData) {
      this.dom.btnClearAllData.addEventListener('click', async () => {
        if (confirm(i18n.get('settingsClearConfirm'))) {
          await storage.clearAll();
          location.reload();
        }
      });
    }
    if (this.dom.btnCheckUpdatesManual) {
      this.dom.btnCheckUpdatesManual.addEventListener('click', () => this.checkAppUpdates(true));
    }

    // Sub-modal close
    if (this.dom.btnCloseSettingsSub) this.dom.btnCloseSettingsSub.addEventListener('click', () => this.closeModal(this.dom.modalSettingsSub));
    if (this.dom.btnCancelSettingsSub) this.dom.btnCancelSettingsSub.addEventListener('click', () => this.closeModal(this.dom.modalSettingsSub));

    // Parental PIN modal close
    if (this.dom.btnCloseParentalPin) this.dom.btnCloseParentalPin.addEventListener('click', () => this.closeModal(this.dom.modalParentalPin));
    if (this.dom.btnCancelParentalPin) this.dom.btnCancelParentalPin.addEventListener('click', () => this.closeModal(this.dom.modalParentalPin));

    // EPG Subscreen
    if (this.dom.btnEpgBack) {
      this.dom.btnEpgBack.addEventListener('click', () => {
        this.navigateToScreen(this.playlist.items.length > 0 ? (this.previousScreen || 'home') : 'empty');
      });
    }
    this.dom.epgRailBtns.forEach(btn => {
      btn.addEventListener('click', () => this.switchEpgTab(btn.getAttribute('data-epg-tab')));
    });
    if (this.dom.btnEpgAddSource) {
      this.dom.btnEpgAddSource.addEventListener('click', () => this.handleAddEpgSource());
    }
    if (this.dom.btnEpgRefreshAll) {
      this.dom.btnEpgRefreshAll.addEventListener('click', () => this.refreshAllEpgSources());
    }
    let epgSearchTimeout;
    if (this.dom.inputEpgTimelineSearch) {
      this.dom.inputEpgTimelineSearch.addEventListener('input', () => {
        clearTimeout(epgSearchTimeout);
        epgSearchTimeout = setTimeout(() => {
          this.epgTimelineLimit = 60;
          this.renderEpgTimeline();
        }, 180);
      });
    }
    if (this.dom.btnEpgTimelineLoadMore) {
      this.dom.btnEpgTimelineLoadMore.addEventListener('click', () => {
        this.epgTimelineLimit += 60;
        this.renderEpgTimeline();
      });
    }
    if (this.dom.epgTimelineContainer) {
      this.dom.epgTimelineContainer.addEventListener('click', (e) => {
        const detailCard = e.target.closest('[data-epg-detail-key]');
        if (!detailCard) return;
        e.preventDefault();
        e.stopPropagation();
        const detail = this._epgDetailLookup?.get(detailCard.getAttribute('data-epg-detail-key'));
        if (detail) this.openEpgProgramModal(detail);
      });
      this.dom.epgTimelineContainer.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const detailCard = e.target.closest('[data-epg-detail-key]');
        if (!detailCard) return;
        e.preventDefault();
        e.stopPropagation();
        const detail = this._epgDetailLookup?.get(detailCard.getAttribute('data-epg-detail-key'));
        if (detail) this.openEpgProgramModal(detail);
      });
      this.dom.epgTimelineContainer.addEventListener('scroll', () => {
        const el = this.dom.epgTimelineContainer;
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 240) {
          this.maybeAutoLoadMoreEpgTimeline();
        }
      }, { passive: true });
      this.dom.epgTimelineContainer.addEventListener('error', (e) => {
        const img = e.target;
        if (!img || img.tagName !== 'IMG') return;
        const itemId = img.getAttribute('data-thumb-id');
        const entry = itemId ? (this.playlist.items || []).find(x => String(x.id) === String(itemId)) : null;
        this.handleMediaImageError(img, entry, false);
      }, true);
    }
    if (this.dom.inputEpgTimeshift) {
      this.dom.inputEpgTimeshift.addEventListener('input', (e) => this.applyEpgTimeshift(parseInt(e.target.value, 10) || 0));
    }
    if (this.dom.btnTimeshiftMinus) {
      this.dom.btnTimeshiftMinus.addEventListener('click', () => {
        const cur = parseInt(this.dom.inputEpgTimeshift?.value || '0', 10) || 0;
        this.applyEpgTimeshift(Math.max(-12, cur - 1));
      });
    }
    if (this.dom.btnTimeshiftPlus) {
      this.dom.btnTimeshiftPlus.addEventListener('click', () => {
        const cur = parseInt(this.dom.inputEpgTimeshift?.value || '0', 10) || 0;
        this.applyEpgTimeshift(Math.min(12, cur + 1));
      });
    }

    // Notifications
    if (this.dom.btnNotifBack) {
      this.dom.btnNotifBack.addEventListener('click', () => {
        this.navigateToScreen(this.playlist.items.length > 0 ? (this.previousScreen || 'home') : 'empty');
      });
    }
    if (this.dom.btnNotifClear) {
      this.dom.btnNotifClear.addEventListener('click', () => {
        storage.clearNotifications();
        this.updateNotificationBadge();
        this.renderNotifications();
      });
    }
    if (this.dom.btnToastUpdate) {
      this.dom.btnToastUpdate.addEventListener('click', () => {
        const info = this._activeUpdateToastInfo || this._pendingUpdateToastInfo;
        this.dismissUpdateToast({ rememberDismissal: true });
        if (info) this.triggerAppUpdate(info);
      });
    }
    if (this.dom.btnToastDismiss) {
      this.dom.btnToastDismiss.addEventListener('click', () => {
        this.dismissUpdateToast({ rememberDismissal: true });
      });
    }
    if (this.dom.btnToastClose) {
      this.dom.btnToastClose.addEventListener('click', () => {
        this.dismissUpdateToast({ rememberDismissal: true });
      });
    }
    if (this.dom.updateToast) {
      this.dom.updateToast.addEventListener('toggle', (e) => {
        if (e.newState === 'closed' && !this._hidingUpdateToast) {
          this.dismissUpdateToast({ rememberDismissal: true });
        }
      });
    }
    document.addEventListener('focusin', (e) => {
      const target = e.target;
      if (target && !this.dom.updateToast?.contains(target)) {
        this._lastNonToastFocus = target;
      }
    });

    // Multi-Screen
    if (this.dom.btnCloseEpgProgram) {
      this.dom.btnCloseEpgProgram.addEventListener('click', () => this.closeModal(this.dom.modalEpgProgram));
    }
    if (this.dom.modalEpgProgram) {
      this.dom.modalEpgProgram.addEventListener('click', (e) => {
        if (e.target === this.dom.modalEpgProgram || e.target.classList?.contains('epg-program-fullscreen-body') || e.target.classList?.contains('epg-program-fullscreen-dialog')) {
          this.closeModal(this.dom.modalEpgProgram);
        }
      });
    }
    if (this.dom.btnCloseMultiscreen) this.dom.btnCloseMultiscreen.addEventListener('click', () => this.closeModal(this.dom.modalMultiscreen));
    if (this.dom.multiscreenLayoutOptions) {
      this.dom.multiscreenLayoutOptions.addEventListener('click', (e) => {
        const card = e.target.closest('.layout-template-card');
        if (!card) return;
        this.multiScreenLayout = card.getAttribute('data-layout') || '2x2';
        this.closeModal(this.dom.modalMultiscreen);
        this.openMultiScreenView();
      });
    }
    if (this.dom.btnMultiscreenBack) {
      this.dom.btnMultiscreenBack.addEventListener('click', () => this.navigateToScreen('home'));
    }
    if (this.dom.btnMultiscreenChooseLayout) {
      this.dom.btnMultiscreenChooseLayout.addEventListener('click', () => this.openModal(this.dom.modalMultiscreen));
    }
    if (this.dom.btnCloseSlotPicker) this.dom.btnCloseSlotPicker.addEventListener('click', () => this.closeModal(this.dom.modalSlotPicker));
    if (this.dom.inputSlotPickerSearch) {
      this.dom.inputSlotPickerSearch.addEventListener('input', () => this.renderSlotPickerResults());
    }

    // Master Search
    if (this.dom.btnCloseMasterSearch) this.dom.btnCloseMasterSearch.addEventListener('click', () => this.closeModal(this.dom.modalMasterSearch));
    let masterSearchTimer;
    if (this.dom.inputMasterSearch) {
      this.dom.inputMasterSearch.addEventListener('input', () => {
        clearTimeout(masterSearchTimer);
        masterSearchTimer = setTimeout(() => this.renderMasterSearchResults(), 200);
      });
    }

    // Onboarding / Import / Profiles / Account / Edit / Series / About Modals
    if (this.dom.btnCloseOnboarding) {
      this.dom.btnCloseOnboarding.addEventListener('click', () => {
        storage.saveSettings({ onboardingCompleted: true });
        this.closeModal(this.dom.modalOnboarding);
      });
    }
    this.dom.onboardingCards?.forEach(card => {
      card.addEventListener('click', () => {
        this.selectOnboardingDeviceMode(card.getAttribute('data-onboarding-mode'));
      });
    });
    if (this.dom.btnImportBackDevice) {
      this.dom.btnImportBackDevice.addEventListener('click', () => {
        this.closeModal(this.dom.modalImport);
        this.openOnboardingModal();
      });
    }
    if (this.dom.btnEmptyImport) this.dom.btnEmptyImport.addEventListener('click', () => this.openImportModal());
    if (this.dom.btnCloseImport) this.dom.btnCloseImport.addEventListener('click', () => this.closeModal(this.dom.modalImport));
    if (this.dom.btnCancelImport) this.dom.btnCancelImport.addEventListener('click', () => this.closeModal(this.dom.modalImport));
    if (this.dom.btnImportDemo) this.dom.btnImportDemo.addEventListener('click', () => this.loadDemoPlaylist());
    if (this.dom.btnEmptyAbout) this.dom.btnEmptyAbout.addEventListener('click', () => this.openModal(this.dom.modalAbout));
    if (this.dom.btnCloseAbout) this.dom.btnCloseAbout.addEventListener('click', () => this.closeModal(this.dom.modalAbout));
    if (this.dom.btnLoadDemo) this.dom.btnLoadDemo.addEventListener('click', () => this.loadDemoPlaylist());
    if (this.dom.btnSubmitImport) this.dom.btnSubmitImport.addEventListener('click', () => this.handleImportSubmit());

    const activateImportTab = (btn, focusPanelInput = false) => {
      if (!btn) return;
      this.dom.importTabs?.forEach(b => b.classList.remove('active'));
      this.dom.importPanels?.forEach(p => p.classList.add('hidden'));
      btn.classList.add('active');
      const panel = document.getElementById(btn.getAttribute('data-panel'));
      panel?.classList.remove('hidden');
      if (focusPanelInput && panel) {
        const nextField = panel.querySelector('input:not([type="hidden"]):not([disabled]), select:not([disabled]), button:not([disabled])');
        if (nextField) {
          if (this._isTvNavigationMode() && this._isTextEntryElement(nextField)) {
            nextField.dataset.tvEditing = 'false';
            nextField.readOnly = true;
          }
          nextField.focus();
        }
      }
    };

    if (this.dom.importTabs && this.dom.importPanels) {
      this.dom.importTabs.forEach(btn => {
        btn.addEventListener('click', (e) => {
          activateImportTab(btn, e.detail === 0 && this._isTvNavigationMode());
        });
      });
    }

    if (this.dom.btnOpenProfiles) this.dom.btnOpenProfiles.addEventListener('click', () => this.openProfilesModal());
    if (this.dom.btnCloseProfiles) this.dom.btnCloseProfiles.addEventListener('click', () => this.closeModal(this.dom.modalProfiles));
    if (this.dom.btnProfilesAdd) {
      this.dom.btnProfilesAdd.addEventListener('click', () => {
        this.closeModal(this.dom.modalProfiles);
        this.openImportModal();
      });
    }

    if (this.dom.btnCloseAccount) this.dom.btnCloseAccount.addEventListener('click', () => this.closeModal(this.dom.modalAccount));
    if (this.dom.btnAccBack) this.dom.btnAccBack.addEventListener('click', () => this.closeModal(this.dom.modalAccount));
    if (this.dom.btnAccLogout) this.dom.btnAccLogout.addEventListener('click', () => this.handleProfileLogout());
    if (this.dom.btnAccEdit) {
      this.dom.btnAccEdit.addEventListener('click', () => {
        this.closeModal(this.dom.modalAccount);
        this.openEditProfileModal(storage.getActiveProfileId());
      });
    }

    if (this.dom.btnCloseEditProfile) this.dom.btnCloseEditProfile.addEventListener('click', () => this.closeModal(this.dom.modalEditProfile));
    if (this.dom.btnCancelEditProfile) this.dom.btnCancelEditProfile.addEventListener('click', () => this.closeModal(this.dom.modalEditProfile));
    if (this.dom.btnSaveEditProfile) this.dom.btnSaveEditProfile.addEventListener('click', () => this.handleSaveProfileEdit(false));
    if (this.dom.btnReloadEditProfile) this.dom.btnReloadEditProfile.addEventListener('click', () => this.handleSaveProfileEdit(true));

    // Resume Playback Modal
    if (this.dom.modalResumePlayback) {
      this.dom.modalResumePlayback.addEventListener('click', (e) => {
        if (e.target === this.dom.modalResumePlayback) {
          this._pendingResumePlayback = null;
          this.closeModal(this.dom.modalResumePlayback);
        }
      });
    }
    if (this.dom.btnCloseResumeModal) {
      this.dom.btnCloseResumeModal.addEventListener('click', () => {
        this._pendingResumePlayback = null;
        this.closeModal(this.dom.modalResumePlayback);
      });
    }
    if (this.dom.btnResumeContinue) {
      this.dom.btnResumeContinue.addEventListener('click', () => {
        const pending = this._pendingResumePlayback;
        this._pendingResumePlayback = null;
        this.closeModal(this.dom.modalResumePlayback, { restoreFocus: false });
        if (pending?.item) {
          const resumeSec = Math.floor(Number(pending.progress?.posSec) || 0);
          this.playChannel(pending.item, { ...(pending.opts || {}), skipResumePrompt: true, startTimeSec: resumeSec });
        }
      });
    }
    if (this.dom.btnResumeRestart) {
      this.dom.btnResumeRestart.addEventListener('click', () => {
        const pending = this._pendingResumePlayback;
        this._pendingResumePlayback = null;
        this.closeModal(this.dom.modalResumePlayback, { restoreFocus: false });
        if (pending?.item) {
          storage.clearWatchProgress(pending.item.id);
          this.playChannel(pending.item, { ...(pending.opts || {}), skipResumePrompt: true, startTimeSec: 0 });
        }
      });
    }

    if (this.dom.btnCloseSeries) this.dom.btnCloseSeries.addEventListener('click', () => this.closeModal(this.dom.modalSeries));
    if (this.dom.btnSeriesWatchNow) {
      this.dom.btnSeriesWatchNow.addEventListener('click', () => {
        if (this.activeMovie) {
          const movie = this.activeMovie;
          this.closeModal(this.dom.modalSeries, { restoreFocus: false });
          this.playChannel(movie);
          return;
        }
        if (!this.activeSeries) return;
        const eps = this.activeSeries.seasons[this.selectedSeason || 1] || this.activeSeries.episodes;
        const firstPlayable = Array.isArray(eps)
          ? (eps.find(ep => Boolean(ep?.url) && !storage.isWatched(ep.id)) || eps.find(ep => Boolean(ep?.url)))
          : null;
        if (firstPlayable) {
          this.closeModal(this.dom.modalSeries, { restoreFocus: false });
          this.playChannel(firstPlayable);
        }
      });
    }
    if (this.dom.btnMediaToggleFav) {
      this.dom.btnMediaToggleFav.addEventListener('click', () => this.toggleActiveDetailFavorite());
    }
    if (this.dom.btnMovieToggleWatched) {
      this.dom.btnMovieToggleWatched.addEventListener('click', () => this.toggleActiveMovieWatched());
    }
    if (this.dom.btnSeasonToggleWatched) {
      this.dom.btnSeasonToggleWatched.addEventListener('click', () => this.toggleActiveSeasonWatched());
    }
    if (this.dom.btnMovieTrailer) {
      this.dom.btnMovieTrailer.addEventListener('click', () => this.playMovieTrailerInline());
    }
    if (this.dom.btnCloseMovieTrailer) {
      this.dom.btnCloseMovieTrailer.addEventListener('click', () => this.closeInlineTrailer());
    }
    if (this.dom.btnSeriesSeasonSelect) {
      this.dom.btnSeriesSeasonSelect.addEventListener('click', () => {
        if (this.activeSeries) this.openSeasonsPopup();
      });
    }
    if (this.dom.btnCloseSeasonsPopup) {
      this.dom.btnCloseSeasonsPopup.addEventListener('click', () => this.dom.seasonsPopup?.classList.add('hidden'));
    }

    // Modal de Opções do Canal (Botão Direito / Long Press TV)
    if (this.dom.btnCloseChannelActions) {
      this.dom.btnCloseChannelActions.addEventListener('click', () => {
        this.closeModal(this.dom.modalChannelActions);
        if (this._activeChannelActionRow && typeof this._activeChannelActionRow.focus === 'function') {
          this._activeChannelActionRow.focus();
        }
      });
    }
    if (this.dom.btnChannelActionCancel) {
      this.dom.btnChannelActionCancel.addEventListener('click', () => {
        this.closeModal(this.dom.modalChannelActions);
        if (this._activeChannelActionRow && typeof this._activeChannelActionRow.focus === 'function') {
          this._activeChannelActionRow.focus();
        }
      });
    }
    if (this.dom.btnChannelActionToggleFav) {
      this.dom.btnChannelActionToggleFav.addEventListener('click', () => {
        const id = this._activeChannelActionId;
        if (!id) return;
        const item = this._activeChannelActionItem
          || (this.currentFilteredItems || []).find(x => String(x.id) === String(id))
          || (this.playlist.items || []).find(x => String(x.id) === String(id))
          || (this.currentFilteredSeries || []).find(s => String(s.id) === String(id));
        const isNowFav = item ? this._toggleEntryFavorite(item) : storage.toggleFavorite(id);
        this._updateChannelActionsFavButton(isNowFav);
        if (item) {
          this._syncFavoriteUiAfterToggle(item, isNowFav);
        } else {
          const safeId = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(String(id)) : String(id).replace(/["\\]/g, '\\$&');
          document.querySelectorAll(`.sidebar-item-fav[data-fav-id="${safeId}"]`).forEach(star => {
            star.classList.toggle('is-fav', isNowFav);
          });
          if (this.dom.homeCountFav) {
            this.dom.homeCountFav.textContent = this._formatFavSub(storage.getFavorites().length);
          }
          if (this.currentView === 'favorites' || this.selectedGroup === '__favorites__') {
            this.renderSidebarItems();
          }
        }

        setTimeout(() => {
          this.closeModal(this.dom.modalChannelActions);
          if (this._activeChannelActionRow && typeof this._activeChannelActionRow.focus === 'function') {
            this._activeChannelActionRow.focus();
          }
        }, 180);
      });
    }
    if (this.dom.btnChannelActionToggleWatched) {
      this.dom.btnChannelActionToggleWatched.addEventListener('click', () => {
        const id = this._activeChannelActionId;
        const item = this._activeChannelActionItem
          || (id ? ((this.currentFilteredItems || []).find(x => String(x.id) === String(id))
            || (this.playlist.items || []).find(x => String(x.id) === String(id))
            || (this.currentFilteredSeries || []).find(s => String(s.id) === String(id))) : null);
        const ws = this._getEntryWatchedState(item);
        if (!ws.supported || ws.ids.length === 0) return;
        const nextWatched = !ws.isWatched;
        storage.setManyWatched(ws.ids, nextWatched);
        this._updateChannelActionsWatchedButton(nextWatched, true);
        this._refreshWatchedUi();

        setTimeout(() => {
          this.closeModal(this.dom.modalChannelActions);
          if (this._activeChannelActionRow && typeof this._activeChannelActionRow.focus === 'function') {
            this._activeChannelActionRow.focus();
          }
        }, 180);
      });
    }
    if (this.dom.btnChannelActionPlay) {
      this.dom.btnChannelActionPlay.addEventListener('click', () => {
        const id = this._activeChannelActionId;
        this.closeModal(this.dom.modalChannelActions);
        if (!id) return;
        const item = (this.currentFilteredItems || []).find(x => String(x.id) === String(id))
          || (this.playlist.items || []).find(x => String(x.id) === String(id))
          || (this.currentFilteredSeries || []).find(s => String(s.id) === String(id));
        if (item) {
          this.setMobileSidebarOpen(false);
          if (item.type === ItemType.MOVIE) {
            this.openMovieDetailModal(item);
          } else if (item.totalSeasons) {
            this.openSeriesDetailModal(item);
          } else {
            this.playChannel(item);
          }
        }
      });
    }

    // Escape closes top modal or mobile drawer (unless exiting TV text-edit mode)
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (e.target && e.target.dataset?.tvEditing === 'true') return;
        if (this.dom.seasonsPopup && !this.dom.seasonsPopup.classList.contains('hidden')) {
          this.dom.seasonsPopup.classList.add('hidden');
          return;
        }
        const openBackdrops = Array.from(document.querySelectorAll('.modal-backdrop:not(.hidden)'));
        if (openBackdrops.length > 0) {
          const topModal = openBackdrops[openBackdrops.length - 1];
          if (topModal === this.dom.modalProfiles && (!this.playlist.items || this.playlist.items.length === 0)) {
            return;
          }
          this.closeModal(topModal);
          return;
        }
        if (this.dom.splitSidebar?.classList.contains('open-mobile')) {
          this.setMobileSidebarOpen(false);
        }
      }
    });

    // Pointer/touch/click tap unlocks TV D-Pad readOnly safeguard so touch/mouse typing works immediately
    const activateInputEditing = (target) => {
      if (this._isTextEntryElement(target)) {
        if (target.readOnly || target.dataset?.tvEditing !== 'true') {
          this._setTvInputEditing(target, true);
        }
      }
    };
    document.addEventListener('pointerdown', (e) => activateInputEditing(e.target));
    document.addEventListener('click', (e) => activateInputEditing(e.target));

    // Global Keyboard & Spatial D-Pad Navigation
    window.addEventListener('keydown', (e) => this.handleGlobalKeyDown(e));
    window.addEventListener('blur', () => { this._pressedSidebarRow = null; });
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => { this._pressedSidebarRow = null; });
    }
    if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
      window.visualViewport.addEventListener('resize', () => this.syncViewportCssVars());
    }
    window.addEventListener('android-low-memory', () => {
      this._seriesCache?.clear();
    });
    let deviceResizeTimer;
    window.addEventListener('resize', () => {
      this.syncViewportCssVars();
      if (this.activeScreen === 'browse') this.syncAppHeaderVisibility();
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      if (active && active.dataset?.tvEditing === 'true' && typeof active.scrollIntoView === 'function') {
        active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
      clearTimeout(deviceResizeTimer);
      deviceResizeTimer = setTimeout(() => {
        if ((storage.getSettings().deviceMode || 'auto') === 'auto') {
          this.applyDeviceMode();
        }
      }, 150);
    });
  }

  handleGlobalKeyDown(e) {
    if (this.dom.profileLoadingScreen && !this.dom.profileLoadingScreen.classList.contains('hidden')) {
      e.preventDefault();
      return;
    }

    if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab', 'Escape'].includes(e.key)) {
      this._clearChannelLongPressTimer?.();
      this._pressedSidebarRow = null;
    }

    if (e.key === 'ContextMenu' || e.key === 'Menu' || e.keyCode === 82) {
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
      const row = activeEl?.closest('.sidebar-item-row') || e.target?.closest?.('.sidebar-item-row');
      if (row) {
        e.preventDefault();
        e.stopPropagation();
        this._clearChannelLongPressTimer?.();
        this._channelLongPressFired = true;
        this._suppressChannelClickUntil = Date.now() + 600;
        const id = row.getAttribute('data-id');
        this.openChannelActionsModal(id, row);
        return;
      }
    }

    const isModalOpen = Boolean(document.querySelector('.modal-backdrop:not(.hidden)'));
    if (!isModalOpen && this.activeScreen === 'browse' && this.currentPlayingItem) {
      this.wakePlayerControls();
    }
    const isArrow = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key);
    const target = e.target;
    const tag = target?.tagName;
    const inputType = tag === 'INPUT' ? (target.type || 'text').toLowerCase() : '';

    if (this._isTextEntryElement(target)) {
      if (e.key === 'Escape') {
        if (target.dataset?.tvEditing === 'true') {
          e.preventDefault();
          e.stopPropagation();
          this._setTvInputEditing(target, false);
        }
        return;
      }

      if (e.key === 'Enter') {
        e.preventDefault();
        if (target.id === 'input-master-search') {
          if (target.dataset?.tvEditing !== 'true' && this._isTvNavigationMode()) {
            this._setTvInputEditing(target, true);
          } else {
            this._setTvInputEditing(target, false, 'ArrowDown');
          }
          return;
        }

        if (target.dataset?.tvEditing !== 'true') {
          this._setTvInputEditing(target, true);
        } else {
          this._setTvInputEditing(target, false, 'ArrowDown');
        }
        return;
      }

      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        const canLeaveVertical = tag !== 'TEXTAREA' || target.dataset?.tvEditing !== 'true';
        if (canLeaveVertical) {
          this._setTvInputEditing(target, false);
          if (this.moveSpatialFocus(e.key, isModalOpen)) {
            e.preventDefault();
          }
        }
        return;
      }

      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        const isEditing = target.dataset?.tvEditing === 'true' && !target.readOnly;
        const selStart = typeof target.selectionStart === 'number' ? target.selectionStart : null;
        const selEnd = typeof target.selectionEnd === 'number' ? target.selectionEnd : null;
        const valLen = typeof target.value === 'string' ? target.value.length : 0;
        const atLeftBoundary = selStart === null || (selStart === 0 && selEnd === 0);
        const atRightBoundary = selStart === null || (selStart === valLen && selEnd === valLen);
        if (!isEditing || (e.key === 'ArrowLeft' && atLeftBoundary) || (e.key === 'ArrowRight' && atRightBoundary)) {
          if (this.moveSpatialFocus(e.key, isModalOpen)) {
            e.preventDefault();
          }
        }
        return;
      }

      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        target.readOnly = false;
        target.dataset.tvEditing = 'true';
      }
      return;
    }

    if (tag === 'INPUT' && (inputType === 'checkbox' || inputType === 'radio' || inputType === 'file')) {
      if (e.key === 'Enter') {
        e.preventDefault();
        target.click();
        return;
      }
      if (!isArrow) return;
    }

    if (tag === 'INPUT' && inputType === 'range') {
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        if (this.moveSpatialFocus(e.key, isModalOpen)) {
          e.preventDefault();
        }
      }
      return;
    }

    if (tag === 'SELECT') {
      if (isArrow) {
        if (this.moveSpatialFocus(e.key, isModalOpen)) {
          e.preventDefault();
        }
        return;
      }
      if (e.key === 'Enter' || e.key === ' ') {
        if (typeof target.showPicker === 'function') {
          try {
            e.preventDefault();
            target.showPicker();
          } catch (_) { /* fallback to native browser select behavior */ }
        }
        return;
      }
      return;
    }

    const isChannelUpKey = e.key === 'ChannelUp' || e.key === 'PageUp' || e.key === 'MediaTrackPrevious' || e.keyCode === 166 || e.keyCode === 427;
    const isChannelDownKey = e.key === 'ChannelDown' || e.key === 'PageDown' || e.key === 'MediaTrackNext' || e.keyCode === 167 || e.keyCode === 428;
    if ((isChannelUpKey || isChannelDownKey) && !isModalOpen) {
      if (this.isLiveTvPlaybackActive?.()) {
        e.preventDefault();
        this.navigateChannel?.(isChannelUpKey ? -1 : 1);
      }
      return;
    }

    if (isArrow) {
      const isLivePlaying = Boolean(this.isLiveTvPlaybackActive?.());
      const inFullscreen = Boolean(this.isPlayerFullscreen?.());
      const toolsMenuOpen = Boolean(this.dom?.playerToolsMenu && !this.dom.playerToolsMenu.classList.contains('hidden'));
      const seasonsPopupOpen = Boolean(this.dom?.seasonsPopup && !this.dom.seasonsPopup.classList.contains('hidden'));
      const inPlayerRange = Boolean(target?.closest?.('[role="slider"], #player-center-hit, #btn-player-center-toggle, #main-video, #main-video-upscale-canvas, .player-video-stage'));
      const inSlider = Boolean(target?.closest?.('[role="slider"]'));

      if (!isModalOpen && !toolsMenuOpen && !seasonsPopupOpen) {
        if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && isLivePlaying && (inFullscreen || (inPlayerRange && !inSlider))) {
          e.preventDefault();
          this.navigateChannel?.(e.key === 'ArrowUp' ? -1 : 1);
          return;
        }
        if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && isLivePlaying && inFullscreen) {
          e.preventDefault();
          this.stepSkyEpgProgram?.(e.key === 'ArrowLeft' ? -1 : 1);
          return;
        }
        if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && inPlayerRange) {
          e.preventDefault();
          this.seekRelative?.(e.key === 'ArrowLeft' ? -10 : 10);
          return;
        }
      }

      if (this.moveSpatialFocus(e.key, isModalOpen)) {
        e.preventDefault();
        return;
      }
    }

    if ((e.key === 'Escape') && !isModalOpen) {
      if (this.isPlayerFullscreen()) {
        e.preventDefault();
        this.player?.toggleFullscreen();
        return;
      }
      if (document.body?.classList?.contains('desktop-mini-pip')) {
        e.preventDefault();
        this.player?.togglePip();
        return;
      }
      if (this.dom.playerToolsMenu && !this.dom.playerToolsMenu.classList.contains('hidden')) {
        e.preventDefault();
        this.closePlayerToolsMenu(true);
        return;
      }
      if (this.isUpdateToastVisible?.()) {
        e.preventDefault();
        this.dismissUpdateToast({ rememberDismissal: true });
        return;
      }
      this.player?.notifyDesktopHost?.('EXIT_FULLSCREEN');
    }

    if ((e.key === 'Backspace' || e.key === 'GoBack' || e.key === 'BrowserBack') && !isModalOpen) {
      e.preventDefault();
      this.handleNativeBack();
      return;
    }

    if (e.key === ' ' || e.code === 'Space') {
      if (isModalOpen || target.closest('button, a, summary, [tabindex="0"]')) return;
      e.preventDefault();
      this.player.togglePlay();
    } else if ((e.key === 'm' || e.key === 'M') && !isModalOpen) {
      this.player.toggleMute();
    } else if ((e.key === 'f' || e.key === 'F') && !isModalOpen) {
      this.player.toggleFullscreen();
    } else if (!isModalOpen && this.isLiveTvPlaybackActive?.() && this.isPlayerFullscreen?.()) {
      if (e.key === '[' || e.key === 'F1') {
        e.preventDefault();
        this.jumpSkyEpgHours?.(-12);
      } else if (e.key === ']' || e.key === 'F2') {
        e.preventDefault();
        this.jumpSkyEpgHours?.(12);
      } else if (e.key === 'i' || e.key === 'I' || e.key === 'g' || e.key === 'G') {
        e.preventDefault();
        this.toggleLiveSkyEpgOverlay?.();
      }
    }
  }

  clearPlayerIdleTimer() {
    clearTimeout(this._playerIdleTimer);
    this._playerIdleTimer = null;
    this.dom.playerContainer?.classList.remove('is-user-idle');
  }

  wakePlayerControls(durationMs = null) {
    clearTimeout(this._playerIdleTimer);
    this._playerIdleTimer = null;
    this.dom.playerContainer?.classList.remove('is-user-idle');
    this._skyEpgManualHidden = false;

    const menuClosed = !this.dom.playerToolsMenu || this.dom.playerToolsMenu.classList.contains('hidden');
    const isLiveFs = Boolean(this.isLiveTvPlaybackActive?.() && this.isPlayerFullscreen?.());
    const timeoutMs = Number.isFinite(durationMs) && durationMs > 0
      ? durationMs
      : (isLiveFs ? 5000 : 2500);
    if (this._isPlayerPlaying && this.currentPlayingItem && menuClosed && !this._skyEpgHovering) {
      this._playerIdleTimer = setTimeout(() => {
        const stillClosed = !this.dom.playerToolsMenu || this.dom.playerToolsMenu.classList.contains('hidden');
        if (!this._isPlayerPlaying || !this.currentPlayingItem || !stillClosed || this._skyEpgHovering) return;
        this.dom.playerContainer?.classList.add('is-user-idle');
        const active = typeof document !== 'undefined' ? document.activeElement : null;
        if (active && (active === this.dom.btnPlayerTools || active === this.dom.btnPlayerCenterToggle)) {
          active.blur?.();
        }
      }, timeoutMs);
    }
  }

  togglePlayerToolsMenu(forceState = null) {
    if (!this.dom.playerToolsMenu) return;
    const isCurrentlyOpen = !this.dom.playerToolsMenu.classList.contains('hidden');
    const shouldOpen = forceState === null ? !isCurrentlyOpen : Boolean(forceState);
    this.dom.playerToolsMenu.classList.toggle('hidden', !shouldOpen);
    if (this.dom.btnPlayerTools) {
      this.dom.btnPlayerTools.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
    }
    if (this.dom.btnMetaPlayerTools) {
      this.dom.btnMetaPlayerTools.setAttribute('aria-expanded', shouldOpen ? 'true' : 'false');
    }
    this.updateNativeOverlayVisibility?.();
    if (shouldOpen) {
      this.clearPlayerIdleTimer();
      const firstCtrl = this.dom.btnPlayerPlayPause
        || this.dom.btnMute
        || this.dom.playerToolsMenu.querySelector('button, select, input');
      setTimeout(() => firstCtrl?.focus(), 20);
    } else {
      this.wakePlayerControls();
    }
  }

  closePlayerToolsMenu(restoreFocus = false) {
    if (!this.dom.playerToolsMenu || this.dom.playerToolsMenu.classList.contains('hidden')) return;
    this.dom.playerToolsMenu.classList.add('hidden');
    if (this.dom.btnPlayerTools) {
      this.dom.btnPlayerTools.setAttribute('aria-expanded', 'false');
    }
    if (this.dom.btnMetaPlayerTools) {
      this.dom.btnMetaPlayerTools.setAttribute('aria-expanded', 'false');
    }
    this.updateNativeOverlayVisibility?.();
    if (restoreFocus) {
      const returnTarget = this._playerToolsReturnFocus;
      const fallback = (returnTarget && returnTarget.isConnected !== false && (returnTarget.offsetWidth === undefined || returnTarget.offsetWidth > 0))
        ? returnTarget
        : ((this.dom.btnMetaPlayerTools && (this.dom.btnMetaPlayerTools.offsetWidth === undefined || this.dom.btnMetaPlayerTools.offsetWidth > 0))
          ? this.dom.btnMetaPlayerTools
          : this.dom.btnPlayerTools);
      setTimeout(() => fallback?.focus(), 20);
    }
    this.wakePlayerControls();
  }

  moveSpatialFocus(direction, isModalOpen) {
    const seasonsPopupOpen = this.dom.seasonsPopup && !this.dom.seasonsPopup.classList.contains('hidden');
    const toolsMenuOpen = !isModalOpen && Boolean(this.dom.playerToolsMenu && !this.dom.playerToolsMenu.classList.contains('hidden'));
    const modalRoot = isModalOpen
      ? (seasonsPopupOpen
        ? this.dom.seasonsPopup
        : Array.from(document.querySelectorAll('.modal-backdrop:not(.hidden)')).pop())
      : (toolsMenuOpen ? this.dom.playerToolsMenu : null);
    const scopeRoot = modalRoot || document.body;
    const isScopedOverlay = Boolean(isModalOpen || toolsMenuOpen);
    if (!scopeRoot) return false;

    const toastVisible = !isScopedOverlay && Boolean(this.isUpdateToastVisible?.());
    const toastEl = toastVisible ? this.dom?.updateToast : null;
    const activeBeforeNav = typeof document !== 'undefined' ? document.activeElement : null;
    if (toastEl && activeBeforeNav && toastEl.contains?.(activeBeforeNav)) {
      const btnUpdate = this.dom?.btnToastUpdate;
      const btnDismiss = this.dom?.btnToastDismiss;
      const btnClose = this.dom?.btnToastClose;
      const focusToastBtn = (btn) => {
        if (btn && !btn.disabled && typeof btn.focus === 'function') {
          btn.focus({ preventScroll: true });
          return true;
        }
        return false;
      };
      if (direction === 'ArrowLeft') {
        if (activeBeforeNav === btnUpdate || activeBeforeNav === btnClose) {
          focusToastBtn(btnDismiss || btnUpdate);
        }
        return true;
      }
      if (direction === 'ArrowRight') {
        if (activeBeforeNav === btnDismiss || activeBeforeNav === btnClose) {
          focusToastBtn(btnUpdate || btnDismiss);
        }
        return true;
      }
      if (direction === 'ArrowDown') {
        if (activeBeforeNav === btnClose) {
          focusToastBtn(btnUpdate || btnDismiss);
        }
        return true;
      }
      if (direction === 'ArrowUp') {
        if (activeBeforeNav !== btnClose && focusToastBtn(btnClose)) {
          return true;
        }
        const returnEl = this._updateToastReturnFocus;
        if (returnEl && returnEl.isConnected !== false && !toastEl.contains?.(returnEl) && typeof returnEl.focus === 'function' && (returnEl.offsetWidth === undefined || returnEl.offsetWidth > 0)) {
          returnEl.focus({ preventScroll: false });
          return true;
        }
        this._ensureScreenFocus?.(this.activeScreen);
        return true;
      }
    }

    const selector = [
      '.header-actions button',
      '#btn-brand-home',
      '#btn-master-search',
      '.onboarding-device-card',
      '.subscreen-topbar button',
      '.bento-card',
      '.btn-bento-refresh',
      '.gradient-tile',
      '.featured-item-row',
      '.settings-tile',
      '.empty-state-actions button',
      '.sidebar-cat-btn',
      '.sidebar-item-row',
      '.split-sidebar-header button',
      '#btn-player-tools',
      '#player-tools-menu button',
      '#player-tools-menu select',
      '#player-tools-menu input:not([type="hidden"])',
      '.player-meta-bar button',
      '.player-meta-bar select',
      '.player-epg-tab-btn',
      '.epg-timeline-nav-btn',
      '.player-epg-extended-item',
      '.epg-prog-chip',
      '.player-controls-bar button',
      '.player-controls-bar select',
      '#btn-player-center-toggle',
      '.layout-template-card',
      '.profile-card',
      '.profile-card-actions button',
      '.episode-item-row',
      '.season-select-item',
      '.series-hero-actions button',
      '.movie-trailer-header button',
      '.epg-rail-btn',
      '.epg-source-row button',
      '.epg-source-row input:not([type="hidden"])',
      '.epg-source-item button',
      '[data-play-id]',
      '[data-browse-epg-play-id]',
      '.multiscreen-slot-empty',
      '.multiscreen-slot-actions button',
      '.btn-notif-update',
      '.update-toast button',
      '.import-tab-btn',
      '.master-search-row',
      '.modal-header button',
      '.modal-body button',
      '.modal-body input:not([type="hidden"])',
      '.modal-body select',
      '.modal-body textarea',
      '.modal-body a[href]',
      '.modal-body summary',
      '.modal-footer button',
      'summary',
      'input:not([type="hidden"])',
      'select',
      'textarea'
    ].join(', ');

    const headerEl = !isScopedOverlay ? document.getElementById('app-header') : null;
    const mainEl = !isScopedOverlay ? document.getElementById('main-layout') : scopeRoot;
    const seen = new Set();
    const rawElements = [];
    const pushAll = (rootEl) => {
      if (!rootEl) return;
      rootEl.querySelectorAll(selector).forEach(el => {
        if (!seen.has(el)) {
          seen.add(el);
          rawElements.push(el);
        }
      });
    };
    pushAll(headerEl);
    pushAll(mainEl);

    const getNavRect = (el) => {
      if (el?.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
        const lbl = el.closest('.checkbox-label');
        if (lbl) {
          const lr = lbl.getBoundingClientRect();
          if (lr && lr.width > 0 && lr.height > 0) return lr;
        }
      }
      if (el?.classList?.contains('bento-card')) {
        const r = el.getBoundingClientRect();
        const footer = el.querySelector('.bento-card-footer');
        if (footer) {
          const fr = footer.getBoundingClientRect();
          if (fr.top > r.top + 8) {
            return {
              left: r.left,
              right: r.right,
              top: r.top,
              bottom: fr.top,
              width: r.width,
              height: fr.top - r.top
            };
          }
        }
        return r;
      }
      return el.getBoundingClientRect();
    };

    const isAndroidInline = Boolean(typeof window !== 'undefined' && window.androidBridge) && !this.isPlayerFullscreen?.();
    const candidates = rawElements.filter(el => {
      if (isAndroidInline && el.id === 'btn-player-tools') return false;
      if (el.disabled || el.closest('.hidden, [hidden], [inert]')) return false;
      const closedDetails = el.closest('details:not([open])');
      if (closedDetails && !el.closest('summary')) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
    if (candidates.length === 0) return false;

    const current = document.activeElement;
    if (!isScopedOverlay && direction === 'ArrowRight' && current?.closest?.('.split-sidebar') && !current.closest?.('.split-pane-shell.catalog-maximized') && current.matches?.('.sidebar-item-row, .sidebar-cat-btn')) {
      const playerSection = this.dom?.playerSection || document.getElementById?.('player-section');
      if (playerSection && !playerSection.classList?.contains('hidden')) {
        const playerTarget = candidates.find(el => el.closest?.('.player-meta-bar'))
          || candidates.find(el => el.closest?.('.player-section'));
        if (playerTarget && typeof playerTarget.focus === 'function') {
          playerTarget.focus({ preventScroll: false });
          playerTarget.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
          return true;
        }
      }
    }
    if (!isScopedOverlay && (direction === 'ArrowRight' || direction === 'ArrowLeft') && current?.classList?.contains('player-epg-extended-item')) {
      const timelineList = current.closest?.('.player-epg-extended-list.is-channel-timeline');
      if (timelineList) {
        const sibling = direction === 'ArrowRight' ? current.nextElementSibling : current.previousElementSibling;
        if (sibling && sibling.classList?.contains('player-epg-extended-item')) {
          sibling.focus({ preventScroll: false });
          sibling.scrollIntoView?.({ block: 'nearest', inline: 'center' });
          return true;
        }
        if (direction === 'ArrowLeft') {
          const backTarget = candidates.find(el => el.matches?.('.sidebar-item-row.playing'))
            || candidates.find(el => el.matches?.('.sidebar-item-row'))
            || candidates.find(el => el.closest?.('.player-meta-bar'));
          if (backTarget && typeof backTarget.focus === 'function') {
            backTarget.focus({ preventScroll: false });
            backTarget.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
            return true;
          }
        }
        return true;
      }
    }
    if (!current || !scopeRoot.contains(current) || !current.matches(selector)) {
      const initial = (isModalOpen
        ? candidates.find(c => !c.closest('.modal-header')) || candidates[0]
        : candidates[0]);
      if (this._isTvNavigationMode() && this._isTextEntryElement(initial)) {
        initial.dataset.tvEditing = 'false';
        initial.readOnly = true;
      }
      initial.focus({ preventScroll: false });
      initial.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return true;
    }

    const curRect = getNavRect(current);
    const curX = curRect.left + curRect.width / 2;
    const curY = curRect.top + curRect.height / 2;
    const isVertical = direction === 'ArrowUp' || direction === 'ArrowDown';
    const getModalZone = (el) => {
      if (!isModalOpen) return 1;
      if (el.closest('.modal-header')) return 0;
      if (el.closest('.modal-footer')) return 2;
      return 1;
    };
    const curZone = getModalZone(current);
    const curInMainPane = !isScopedOverlay && Boolean(current.closest?.('.split-main-pane'));
    const curInSidebar = !isScopedOverlay && Boolean(current.closest?.('.split-sidebar'));

    let validCandidates = [];
    for (const el of candidates) {
      if (el === current) continue;
      if (isVertical && curInMainPane && el.closest?.('.split-sidebar')) continue;
      if (isVertical && curInSidebar && el.closest?.('.split-main-pane')) continue;
      if (!isVertical && curInMainPane) {
        if (current.closest?.('.player-meta-bar') && el.closest?.('.player-epg-card')) continue;
        if (current.closest?.('.epg-card-header') && el.closest?.('.player-epg-extended-list, .player-section')) continue;
      }
      const isParentChildBento = (current.classList.contains('bento-card') && el.classList.contains('btn-bento-refresh') && current.contains(el))
        || (el.classList.contains('bento-card') && current.classList.contains('btn-bento-refresh') && el.contains(current));

      if (isVertical && (current.contains(el) || el.contains(current)) && !isParentChildBento) continue;
      if (!isVertical && isParentChildBento) continue;
      if (!isVertical && ((current.classList.contains('btn-bento-refresh') && el.classList.contains('bento-card')) || (current.classList.contains('bento-card') && el.classList.contains('btn-bento-refresh'))) && el.closest('.home-hero-row')) continue;
      const elZone = getModalZone(el);
      if (direction === 'ArrowDown' && elZone < curZone) continue;
      if (direction === 'ArrowUp' && elZone > curZone) continue;

      const r = getNavRect(el);
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      const dx = x - curX;
      const dy = y - curY;

      const overlapX = Math.min(curRect.right, r.right) - Math.max(curRect.left, r.left);
      const overlapY = Math.min(curRect.bottom, r.bottom) - Math.max(curRect.top, r.top);

      let valid = false;
      let edgeGap = 0;
      let perpGap = 0;
      let centerDrift = 0;

      const inMsGrid = Boolean(current.closest('.multiscreen-grid') && el.closest('.multiscreen-grid'));
      if (direction === 'ArrowDown' && current.classList.contains('bento-card') && el.classList.contains('btn-bento-refresh') && current.contains(el)) {
        valid = true;
        edgeGap = 0;
        perpGap = 0;
        centerDrift = 0;
      } else if (direction === 'ArrowUp' && current.classList.contains('btn-bento-refresh') && el.classList.contains('bento-card') && el.contains(current)) {
        valid = true;
        edgeGap = 0;
        perpGap = 0;
        centerDrift = 0;
      } else if (direction === 'ArrowRight' && x > curX + 4 && r.right > curRect.right - 2) {
        perpGap = overlapY > 0 ? 0 : (r.top >= curRect.bottom ? r.top - curRect.bottom : curRect.top - r.bottom);
        if ((!inMsGrid && perpGap > 72) || (isModalOpen && current.closest('.modal-body, .modal-footer') && el.closest('.modal-header'))) continue;
        valid = true;
        edgeGap = r.left - curRect.right;
        centerDrift = Math.abs(dy);
      } else if (direction === 'ArrowLeft' && x < curX - 4 && r.left < curRect.left + 2) {
        perpGap = overlapY > 0 ? 0 : (r.top >= curRect.bottom ? r.top - curRect.bottom : curRect.top - r.bottom);
        if ((!inMsGrid && perpGap > 72) || (isModalOpen && current.closest('.modal-body, .modal-footer') && el.closest('.modal-header'))) continue;
        valid = true;
        edgeGap = curRect.left - r.right;
        centerDrift = Math.abs(dy);
      } else if (direction === 'ArrowDown' && (elZone > curZone || (y > curY + 4 && r.bottom > curRect.bottom - 2))) {
        valid = true;
        edgeGap = r.top - curRect.bottom;
        perpGap = overlapX > 0 ? 0 : (r.left >= curRect.right ? r.left - curRect.right : curRect.left - r.right);
        centerDrift = Math.abs(dx);
      } else if (direction === 'ArrowUp' && (elZone < curZone || (y < curY - 4 && r.top < curRect.top + 2))) {
        valid = true;
        edgeGap = curRect.top - r.bottom;
        perpGap = overlapX > 0 ? 0 : (r.left >= curRect.right ? r.left - curRect.right : curRect.left - r.right);
        centerDrift = Math.abs(dx);
      }
      if (!valid) continue;

      validCandidates.push({ el, edgeGap, perpGap, centerDrift, zone: elZone });
    }

    if (!isVertical && validCandidates.length > 0 && (current.classList.contains('btn-bento-refresh') || current.closest('.home-hero-row'))) {
      if (validCandidates.some(c => c.perpGap === 0)) {
        validCandidates = validCandidates.filter(c => c.perpGap === 0);
      }
    }

    if (isModalOpen && isVertical && validCandidates.length > 0) {
      if (validCandidates.some(c => c.zone === 1)) {
        validCandidates = validCandidates.filter(c => c.zone === 1);
      }
    }

    let best = null;
    let bestScore = Infinity;
    if (validCandidates.length > 0) {
      const minPrimaryGap = Math.min(...validCandidates.map(c => Math.max(0, c.edgeGap)));
      for (const c of validCandidates) {
        const primary = Math.max(0, c.edgeGap);
        const overlapPenalty = c.edgeGap < -4 ? 400 : 0;
        const rowSkipPenalty = ((isModalOpen || curInMainPane) && isVertical && primary > minPrimaryGap + 36) ? 1000 : 0;
        const score = primary + c.perpGap * 2.5 + c.centerDrift * 0.15 + overlapPenalty + rowSkipPenalty;
        if (score < bestScore) {
          bestScore = score;
          best = c.el;
        }
      }
    }

    if (best) {
      if (this._isTvNavigationMode() && this._isTextEntryElement(best) && best.dataset?.tvEditing !== 'true') {
        best.dataset.tvEditing = 'false';
        best.readOnly = true;
      }
      best.focus({ preventScroll: false });
      best.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      this.maybeAutoLoadMoreForElement?.(best);
      return true;
    }
    // Widescreen 2-col fallback: allow ArrowRight from sidebar/player section, and ArrowLeft back to sidebar
    if (!isScopedOverlay && (direction === 'ArrowRight' || direction === 'ArrowLeft')) {
      const epgCard = this.dom?.playerEpgCard;
      const inEpgCard = Boolean(epgCard && !epgCard.classList.contains('hidden') && epgCard.contains?.(current));
      if (direction === 'ArrowRight' && current.closest?.('.split-sidebar') && !current.closest?.('.split-pane-shell.catalog-maximized')) {
        const playerSection = this.dom?.playerSection || document.getElementById?.('player-section');
        if (playerSection && !playerSection.classList?.contains('hidden')) {
          const playerTarget = candidates.find(el => el.closest?.('.player-meta-bar'))
            || candidates.find(el => el.closest?.('.player-section'));
          if (playerTarget && typeof playerTarget.focus === 'function') {
            playerTarget.focus({ preventScroll: false });
            playerTarget.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
            return true;
          }
        }
      }
      if (direction === 'ArrowRight' && !inEpgCard && current.closest?.('.player-section') && epgCard && !epgCard.classList.contains('hidden')) {
        const epgTarget = candidates.find(el => epgCard.contains?.(el) && el.matches?.('.player-epg-tab-btn.active'))
          || candidates.find(el => epgCard.contains?.(el));
        if (epgTarget && typeof epgTarget.focus === 'function') {
          epgTarget.focus({ preventScroll: false });
          epgTarget.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
          return true;
        }
      }
      if (direction === 'ArrowLeft' && (inEpgCard || current.closest?.('.player-section'))) {
        const backTarget = candidates.find(el => el.matches?.('.sidebar-item-row.playing'))
          || candidates.find(el => el.matches?.('.sidebar-item-row'))
          || candidates.find(el => el.matches?.('.sidebar-cat-btn'))
          || candidates.find(el => el.closest?.('.split-sidebar'));
        if (backTarget && typeof backTarget.focus === 'function') {
          backTarget.focus({ preventScroll: false });
          backTarget.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
          return true;
        }
      }
    }
    if (toastEl && (direction === 'ArrowDown' || direction === 'ArrowRight')) {
      const entryBtn = direction === 'ArrowRight'
        ? (this.dom?.btnToastDismiss || this.dom?.btnToastUpdate || this.dom?.btnToastClose)
        : (this.dom?.btnToastUpdate || this.dom?.btnToastDismiss || this.dom?.btnToastClose);
      if (entryBtn && !entryBtn.disabled && typeof entryBtn.focus === 'function') {
        if (current && current !== document.body && !toastEl.contains?.(current)) {
          this._updateToastReturnFocus = current;
        }
        entryBtn.focus({ preventScroll: true });
        return true;
      }
    }
    return false;
  }

  // =====================================================
  // HOME HUB RENDERING (SCREEN 1)
  // =====================================================
  formatLastUpdated(timestamp) {
    if (!timestamp) return '--';
    const lang = i18n.currentLanguage || 'pt-BR';
    const hour12 = storage.getSettings().timeFormat === '12h';
    try {
      return new Intl.DateTimeFormat(lang, {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12
      }).format(new Date(timestamp));
    } catch {
      return new Date(timestamp).toLocaleString();
    }
  }

  _formatSyncTime(timestamp) {
    if (!timestamp) return '--';
    const d = new Date(timestamp);
    const now = new Date();
    const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    if (!sameDay) return this.formatLastUpdated(timestamp);
    const lang = i18n.currentLanguage || 'pt-BR';
    const hour12 = storage.getSettings().timeFormat === '12h';
    try {
      return new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit', hour12 }).format(d);
    } catch {
      return d.toTimeString().slice(0, 5);
    }
  }

  _formatDurationCompact(totalMinutes) {
    const mins = Math.max(0, Math.round(totalMinutes));
    if (mins < 60) return `${mins} min`;
    const h = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem === 0 ? `${h}h` : `${h}h ${rem} min`;
  }

  _formatWatchedAgo(playedAt) {
    const mins = Math.floor((Date.now() - playedAt) / 60000);
    if (!Number.isFinite(mins)) return '';
    if (mins < 1) return i18n.get('homeWatchedJustNow');
    let time;
    if (mins < 60) time = `${mins} min`;
    else if (mins < 1440) time = `${Math.floor(mins / 60)} h`;
    else time = `${Math.floor(mins / 1440)} d`;
    return i18n.get('homeWatchedAgo').replace('{time}', time);
  }

  _formatRemaining(posSec, durSec) {
    const rem = Math.max(0, durSec - posSec);
    return i18n.get('homeRemaining').replace('{time}', this._formatDurationCompact(Math.max(1, Math.round(rem / 60))));
  }

  _formatCount(n) {
    return new Intl.NumberFormat(i18n.currentLanguage || 'pt-BR').format(n || 0);
  }

  _formatEpgSub() {
    const desc = i18n.get('homeEpgSubDesc');
    return this.epg.channels.size > 0
      ? `${desc} • ${this._formatCount(this.epg.channels.size)} ${i18n.get('homeUnitChannels').toLowerCase()}`
      : desc;
  }

  _formatFavSub(favCount) {
    return `${i18n.get('homeFavSubDesc')} • ${this._formatCount(favCount)} ${i18n.get('homeUnitItems')}`;
  }

  renderHomeHub() {
    if (this.playlist?.items?.length > 0) {
      this._ensurePlaylistIndexes();
    }
    const summary = this.playlist.summary || { total: 0, live: 0, movies: 0, series: 0 };
    const favCount = storage.getFavorites().length;
    const prof = storage.getActiveProfile();
    const sectionTs = (type) => this._formatSyncTime(prof?.sectionUpdatedAt?.[type] || prof?.updatedAt);

    if (this.dom.homeCountLive) this.dom.homeCountLive.textContent = `${this._formatCount(summary.live || 0)} ${i18n.get('homeUnitChannels')}`;
    if (this.dom.homeCountMovies) this.dom.homeCountMovies.textContent = `${this._formatCount(summary.movies || 0)} ${i18n.get('homeUnitTitles')}`;
    if (this.dom.homeCountSeries) this.dom.homeCountSeries.textContent = `${this._formatCount(summary.series || 0)} ${i18n.get('homeUnitSeries')}`;
    if (this.dom.homeUpdatedLive) this.dom.homeUpdatedLive.textContent = sectionTs(ItemType.LIVE);
    if (this.dom.homeUpdatedMovies) this.dom.homeUpdatedMovies.textContent = sectionTs(ItemType.MOVIE);
    if (this.dom.homeUpdatedSeries) this.dom.homeUpdatedSeries.textContent = sectionTs(ItemType.SERIES);
    if (this.dom.homeCountFav) this.dom.homeCountFav.textContent = this._formatFavSub(favCount);
    if (this.dom.homeEpgSub) this.dom.homeEpgSub.textContent = this._formatEpgSub();

    // Featured / Recents + Continue Watching
    if (this.dom.homeFeaturedList) {
      const recents = storage.getRecents();
      if (this.dom.btnHomeClearHistory) {
        this.dom.btnHomeClearHistory.classList.toggle('hidden', recents.length === 0);
      }
      const list = recents.slice(0, Math.min(storage.getHistoryLimit(), 8));
      if (list.length === 0) {
        this.dom.homeFeaturedList.innerHTML = `<p style="color: var(--text-secondary); font-size: 0.84rem; text-align: center; padding: 2rem 0;">${i18n.get('emptyHistory')}</p>`;
      } else {
        this.dom.homeFeaturedList.innerHTML = list.map(item => {
          const isLive = item.type === ItemType.LIVE;
          const prog = !isLive ? storage.getWatchProgress(item.id) : null;
          const pct = prog?.percent || 0;
          const logo = this._getCachedPoster(item, false) || M3UParser.normalizeLogoUrl(item.logo) || 'assets/logo.svg';
          const typeLabel = isLive ? i18n.get('homeMediaLive') : (item.type === ItemType.SERIES ? i18n.get('homeMediaSeries') : i18n.get('homeMediaMovie'));
          let metaDetail = '';
          if (!isLive && prog && prog.durSec > 0 && prog.posSec < prog.durSec) {
            metaDetail = this._formatRemaining(prog.posSec, prog.durSec);
          } else if (item.playedAt) {
            metaDetail = this._formatWatchedAgo(item.playedAt);
          } else {
            metaDetail = item.group || '';
          }
          const subText = metaDetail ? `${typeLabel} • ${metaDetail}` : typeLabel;
          return `
            <div class="featured-item-row ${isLive ? 'featured-item-row--live' : ''}" data-featured-url="${this.escapeHtml(item.url)}" data-featured-id="${this.escapeHtml(item.id)}" tabindex="0" role="button">
              <img class="featured-item-thumb" data-thumb-id="${this.escapeHtml(item.id)}" src="${this.escapeHtml(logo)}" alt="" loading="lazy" referrerpolicy="no-referrer" />
              <div class="featured-item-scrim" aria-hidden="true"></div>
              <div class="featured-item-meta">
                <div class="featured-item-title">${this.escapeHtml(item.name)}</div>
                <div class="featured-item-bottom">
                  <span class="featured-item-sub">${this.escapeHtml(subText)}</span>
                  ${pct > 0 ? `<span class="featured-item-pct">${pct}%</span>` : ''}
                </div>
                ${pct > 0 ? `<div class="featured-progress-bar"><div class="featured-progress-fill" style="width:${pct}%"></div></div>` : ''}
              </div>
            </div>
          `;
        }).join('');

        this.dom.homeFeaturedList.querySelectorAll('.featured-item-row').forEach(row => {
          const play = () => {
            const id = row.getAttribute('data-featured-id');
            const url = row.getAttribute('data-featured-url');
            const found = this.playlist.items.find(x => x.id === id || x.url === url) || recents.find(x => x.id === id || x.url === url);
            if (found) {
              this.openBrowseView(found.type || ItemType.LIVE, found.group || 'all', true);
              this.playChannel(found);
            }
          };
          row.addEventListener('click', play);
          row.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); play(); }
          });
        });
      }
    }
  }

  // =====================================================
  // SPLIT-PANE BROWSER (SCREEN 2)
  // =====================================================
  _ensurePlaylistIndexes() {
    const len = this.playlist?.items?.length || 0;
    if (this._indexedPlaylistRef === this.playlist && this._indexedPlaylistLen === len) return;
    this._indexedPlaylistRef = this.playlist;
    this._indexedPlaylistLen = len;
    this._seriesCache = new Map();
    this._epgItemByChannelKey = new Map();
    this._liveLogoByChannelKey = new Map();
    this._xtreamSeriesCoverMap = null;
    this._xtreamSeriesCoverProfileId = null;
    this._xtreamSeriesCoverPromise = null;
    const items = this.playlist.items || [];
    M3UParser.ensureUniqueItemIds(items);
    let liveCount = 0;
    let movieCount = 0;
    let seriesCount = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it.logo && typeof it.name === 'string' && /tvg-logo=["']([^"']+)["']/i.test(it.name)) {
        const logoM = it.name.match(/tvg-logo=["']([^"']+)["']/i);
        const grpM = it.name.match(/group-title=["']([^"']+)["']/i);
        if (logoM?.[1]) it.tvgLogo = logoM[1].trim();
        if (grpM?.[1]) it.group = grpM[1].trim();
        const tailComma = M3UParser.findHeaderCommaIndex(it.name);
        if (tailComma !== -1) {
          it.name = it.name.slice(tailComma + 1).trim();
        }
      }
      if (it.url || it.group) {
        M3UParser.classifyItem(it);
      }
      if (it.type === ItemType.MOVIE) movieCount++;
      else if (it.type === ItemType.SERIES) seriesCount++;
      else liveCount++;
      if (it.logo || it.tvgLogo) {
        it.logo = M3UParser.normalizeLogoUrl(it.logo || it.tvgLogo || '');
      }
      if (it.type !== ItemType.LIVE) continue;
      if (it.tvgId) {
        const k = it.tvgId.toLowerCase();
        if (!this._epgItemByChannelKey.has(k)) this._epgItemByChannelKey.set(k, it);
        if (it.logo && !this._liveLogoByChannelKey.has(k)) this._liveLogoByChannelKey.set(k, it.logo);
      }
      if (it.name) {
        const n = it.name.toLowerCase();
        if (!this._epgItemByChannelKey.has(n)) this._epgItemByChannelKey.set(n, it);
        const normLive = normalizeLiveChannelKey(it.name);
        if (normLive && it.logo && !this._liveLogoByChannelKey.has(normLive)) {
          this._liveLogoByChannelKey.set(normLive, it.logo);
        }
      }
    }
    if (this.playlist && typeof this.playlist === 'object') {
      this.playlist.summary = {
        total: items.length,
        live: liveCount,
        movies: movieCount,
        series: seriesCount
      };
    }
  }

  _isSeriesGroupingActive() {
    return this.currentView === ItemType.SERIES &&
      this.selectedGroup !== '__favorites__' &&
      this.selectedGroup !== '__history__';
  }

  _getGroupDisplayLabel(groupName) {
    if (!groupName || groupName === 'all') return i18n.get('sidebarAll');
    if (groupName === '__favorites__') return i18n.get('sidebarFavourites');
    if (groupName === '__history__') return i18n.get('sidebarHistory');
    if (groupName === '__fav_live__') return i18n.get('sidebarFavLive');
    if (groupName === '__fav_movie__') return i18n.get('sidebarFavMovies');
    if (groupName === '__fav_series__') return i18n.get('sidebarFavSeries');
    return groupName;
  }

  _resolveRecentItem(recentEntry) {
    if (!recentEntry) return null;
    return this.playlist.items.find(p => p.url === recentEntry.url || p.id === recentEntry.id) || recentEntry;
  }

  getRecentsForView(viewType = this.currentView) {
    if (viewType === 'favorites') return [];
    const resolved = storage.getRecents().map(r => this._resolveRecentItem(r)).filter(Boolean);
    if (viewType === 'history') return resolved;
    return resolved.filter(item => (item.type || ItemType.LIVE) === viewType);
  }

  getFavoritesForView(viewType = this.currentView) {
    const favSet = new Set(storage.getFavorites());
    const favItems = this.playlist.items.filter(x => favSet.has(x.id));
    if (viewType === 'favorites' || viewType === 'history') return favItems;
    return favItems.filter(x => x.type === viewType);
  }

  openBrowseView(viewType = ItemType.LIVE, initialGroup = null, enterItems = false) {
    this.currentView = viewType;
    this.sidebarSearchQuery = '';
    if (this.dom.sidebarCategorySearch) this.dom.sidebarCategorySearch.value = '';
    this.browseEpgAllLimit = 60;
    this._lastExtendedEpgSig = '';

    if (enterItems && initialGroup) {
      this.selectedGroup = initialGroup;
      this.sidebarDrillMode = 'items';
    } else {
      this.selectedGroup = null;
      this.sidebarDrillMode = 'categories';
      if (this.currentPlayingItem) {
        this.stopPlayback();
      }
      this.browseEpgMode = 'all';
    }

    this.navigateToScreen('browse');
    if (viewType === ItemType.LIVE) {
      const activeProf = storage.getActiveProfile();
      const hasUsable = activeProf && this._loadedEpgProfileId === activeProf.id && (
        typeof this.epg.hasActiveOrUpcomingPrograms === 'function'
          ? this.epg.hasActiveOrUpcomingPrograms()
          : this.epg.programmes.size > 0
      );
      if (activeProf && !hasUsable) {
        this.ensureProfileEpgLoaded(activeProf, { background: true, waitMs: 0 }).catch(() => {});
      }
    }
  }

  syncBrowseViewLayout() {
    const playing = Boolean(this.currentPlayingItem);
    const inItemsMode = this.sidebarDrillMode === 'items';
    const catalogMaximized = !playing;

    this.dom.contentView?.classList.toggle('catalog-maximized', catalogMaximized);
    this.dom.splitPaneShell?.classList.toggle('catalog-maximized', catalogMaximized);
    this.dom.splitPaneShell?.classList.toggle('mode-items', inItemsMode);
    this.dom.splitPaneShell?.classList.toggle('mode-categories', !inItemsMode);
    if (this.dom.splitPaneShell) {
      this.dom.splitPaneShell.setAttribute('data-browse-type', this.currentView || 'live');
    }

    this.dom.playerSection?.classList.toggle('hidden', !playing);
    const mainPane = this.dom.playerSection?.parentElement;
    const nextLiveEpg = Boolean(playing && this.currentPlayingItem?.type === ItemType.LIVE);
    const hadLiveEpg = Boolean(mainPane?.classList?.contains('has-live-epg'));
    mainPane?.classList.toggle('has-live-epg', nextLiveEpg);
    if (nextLiveEpg !== hadLiveEpg && typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => this.player?.reportLayout());
    }
    this.dom.playerIdleOverlay?.classList.toggle('hidden', playing);
    if (!playing) {
      this.closePlayerToolsMenu(false);
    }
    this.dom.sidebarItemsToolbar?.classList.toggle('hidden', !inItemsMode);
    const isLiveOnly = this.currentView === ItemType.LIVE;
    this.dom.selectFilterRating?.classList.toggle('hidden', isLiveOnly);
    const ratingSortOpt = this.dom.selectSortItems?.querySelector?.('option[value="rating"]');
    if (ratingSortOpt) {
      ratingSortOpt.hidden = isLiveOnly;
      ratingSortOpt.disabled = isLiveOnly;
    }
    if (isLiveOnly) {
      if (this.minRatingFilter > 0) {
        this.minRatingFilter = 0;
        if (this.dom.selectFilterRating) this.dom.selectFilterRating.value = '0';
      }
      if (this.sortOrder === 'rating') {
        this.sortOrder = 'default';
        if (this.dom.selectSortItems) this.dom.selectSortItems.value = 'default';
      }
    }
    if (this.dom.btnSidebarClearHistory) {
      const showSidebarClear = inItemsMode
        && (this.selectedGroup === '__history__' || this.currentView === 'history')
        && this.getRecentsForView(this.currentView).length > 0;
      this.dom.btnSidebarClearHistory.classList.toggle('hidden', !showSidebarClear);
    }
    if (!inItemsMode) this.dom.loadMoreWrap?.classList.add('hidden');

    if (this.dom.splitSidebarTitle) {
      this.dom.splitSidebarTitle.textContent = inItemsMode
        ? this._getGroupDisplayLabel(this.selectedGroup)
        : i18n.get('appName');
    }
    if (this.dom.sidebarCategorySearch) {
      this.dom.sidebarCategorySearch.placeholder = i18n.get(
        inItemsMode ? 'searchCategoryItemsPlaceholder' : 'sidebarSearchCategories'
      );
    }

    this.updateCurrentEpgDisplay();
    this.updateVodInfoDisplay();

    this.updateNativeOverlayVisibility();
  }

  closeEnteredCategory() {
    this.sidebarDrillMode = 'categories';
    this.selectedGroup = null;
    this.sidebarSearchQuery = '';
    if (this.dom.sidebarCategorySearch) this.dom.sidebarCategorySearch.value = '';
    this.syncBrowseViewLayout();
    this.renderSidebarPanel();
  }

  renderBrowseView() {
    if (this.playlist.items.length === 0) {
      this.navigateToScreen('empty');
      return;
    }
    this.syncBrowseViewLayout();
    this.renderSidebarPanel();
  }

  renderSidebarPanel() {
    if (this.sidebarDrillMode === 'items') {
      this.renderSidebarItems();
    } else {
      this.renderSidebarCategories();
    }
  }

  getBaseItemsForCurrentView() {
    this._ensurePlaylistIndexes();
    if (this.selectedGroup === '__fav_live__') return this.getFavoritesForView(ItemType.LIVE);
    if (this.selectedGroup === '__fav_movie__') return this.getFavoritesForView(ItemType.MOVIE);
    if (this.selectedGroup === '__fav_series__') return this.getFavoritesForView(ItemType.SERIES);
    if (this.selectedGroup === '__favorites__' || this.currentView === 'favorites') {
      return this.getFavoritesForView(this.currentView);
    }
    if (this.selectedGroup === '__history__' || this.currentView === 'history') {
      return this.getRecentsForView(this.currentView);
    }
    return this.playlist.items.filter(x => x.type === this.currentView);
  }

  renderSidebarCategories() {
    if (!this.dom.sidebarCategoryList) return;
    this._ensurePlaylistIndexes();
    const baseItems = this.playlist.items.filter(x => {
      if (this.currentView === 'favorites') return storage.getFavorites().includes(x.id);
      if (this.currentView === 'history') return true;
      return x.type === this.currentView;
    });

    const groupsMap = new Map();
    baseItems.forEach(it => {
      const g = it.group || 'Geral';
      groupsMap.set(g, (groupsMap.get(g) || 0) + 1);
    });

    let sortedGroups = Array.from(groupsMap.entries()).sort((a, b) => b[1] - a[1]);
    if (this.sidebarSearchQuery) {
      sortedGroups = sortedGroups.filter(([name]) => name.toLowerCase().includes(this.sidebarSearchQuery));
    }

    const cfg = storage.getSettings();
    const hasPin = Boolean(cfg.parentalPinHash) && !this.parentalUnlocked;

    let html = `
      <button class="sidebar-cat-btn ${this.selectedGroup === 'all' ? 'active' : ''}" data-group="all">
        <span class="sidebar-cat-name">${this.escapeHtml(i18n.get('sidebarAll'))}</span>
        <span class="sidebar-cat-count">${baseItems.length}</span>
      </button>
    `;

    if (this.currentView === 'favorites') {
      const favLiveCount = this.getFavoritesForView(ItemType.LIVE).length;
      const favMoviesCount = this.getFavoritesForView(ItemType.MOVIE).length;
      const favSeriesCount = this.getFavoritesForView(ItemType.SERIES).length;
      html += `
        <button class="sidebar-cat-btn ${this.selectedGroup === '__fav_live__' ? 'active' : ''}" data-group="__fav_live__">
          <span class="sidebar-cat-name">★ ${this.escapeHtml(i18n.get('sidebarFavLive'))}</span>
          <span class="sidebar-cat-count">${favLiveCount}</span>
        </button>
        <button class="sidebar-cat-btn ${this.selectedGroup === '__fav_movie__' ? 'active' : ''}" data-group="__fav_movie__">
          <span class="sidebar-cat-name">★ ${this.escapeHtml(i18n.get('sidebarFavMovies'))}</span>
          <span class="sidebar-cat-count">${favMoviesCount}</span>
        </button>
        <button class="sidebar-cat-btn ${this.selectedGroup === '__fav_series__' ? 'active' : ''}" data-group="__fav_series__">
          <span class="sidebar-cat-name">★ ${this.escapeHtml(i18n.get('sidebarFavSeries'))}</span>
          <span class="sidebar-cat-count">${favSeriesCount}</span>
        </button>
      `;
    } else {
      const favCount = this.getFavoritesForView(this.currentView).length;
      const historyCount = this.getRecentsForView(this.currentView).length;
      html += `
        <button class="sidebar-cat-btn ${this.selectedGroup === '__favorites__' ? 'active' : ''}" data-group="__favorites__">
          <span class="sidebar-cat-name">★ ${this.escapeHtml(i18n.get('sidebarFavourites'))}</span>
          <span class="sidebar-cat-count">${favCount}</span>
        </button>
        <button class="sidebar-cat-btn ${this.selectedGroup === '__history__' ? 'active' : ''}" data-group="__history__">
          <span class="sidebar-cat-name">🕒 ${this.escapeHtml(i18n.get('sidebarHistory'))}</span>
          <span class="sidebar-cat-count">${historyCount}</span>
        </button>
      `;
    }

    html += `<div class="sidebar-divider"></div>`;

    sortedGroups.forEach(([groupName, count]) => {
      const active = this.selectedGroup === groupName ? 'active' : '';
      const locked = hasPin && PARENTAL_CATEGORY_RE.test(groupName) ? '🔒 ' : '';
      html += `
        <button class="sidebar-cat-btn ${active}" data-group="${this.escapeHtml(groupName)}">
          <span class="sidebar-cat-name">${locked}${this.escapeHtml(groupName)}</span>
          <span class="sidebar-cat-count">${count}</span>
        </button>
      `;
    });

    this.dom.sidebarCategoryList.innerHTML = html;
    this.dom.sidebarCategoryList.scrollTop = 0;
  }

  async selectSidebarGroup(groupName) {
    const cfg = storage.getSettings();
    if (cfg.parentalPinHash && !this.parentalUnlocked && PARENTAL_CATEGORY_RE.test(groupName || '')) {
      const ok = await this.promptParentalPin();
      if (!ok) return;
    }
    this.selectedGroup = groupName || 'all';
    this.sidebarDrillMode = 'items';
    this.sidebarSearchQuery = '';
    if (this.dom.sidebarCategorySearch) this.dom.sidebarCategorySearch.value = '';
    this.syncBrowseViewLayout();
    this.renderSidebarItems();
  }

  getFilteredItems() {
    let items = this.getBaseItemsForCurrentView();

    if (
      this.selectedGroup &&
      this.selectedGroup !== 'all' &&
      this.selectedGroup !== '__favorites__' &&
      this.selectedGroup !== '__history__' &&
      this.selectedGroup !== '__fav_live__' &&
      this.selectedGroup !== '__fav_movie__' &&
      this.selectedGroup !== '__fav_series__'
    ) {
      items = items.filter(x => (x.group || 'Geral') === this.selectedGroup);
    }

    const activeQuery = this.sidebarDrillMode === 'items' ? this.sidebarSearchQuery : '';
    if (activeQuery) {
      items = items.filter(x =>
        (x.name || '').toLowerCase().includes(activeQuery) ||
        (x.group && x.group.toLowerCase().includes(activeQuery))
      );
    }

    const cfg = storage.getSettings();
    if (cfg.parentalPinHash && !this.parentalUnlocked && this.selectedGroup === 'all') {
      items = items.filter(x => !PARENTAL_CATEGORY_RE.test(x.group || ''));
    }

    if (this.minRatingFilter > 0 && this.currentView !== ItemType.LIVE && !this._isSeriesGroupingActive()) {
      items = items.filter(x => this._getEffectiveItemRating(x, x.type === ItemType.SERIES) >= this.minRatingFilter);
    }

    if (this.sortOrder === 'alpha') {
      items = [...items].sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    } else if (this.sortOrder === 'recent') {
      const recents = storage.getRecents();
      const rank = new Map(recents.map((r, i) => [r.url, i]));
      items = [...items].sort((a, b) => (rank.has(a.url) ? rank.get(a.url) : 999999) - (rank.has(b.url) ? rank.get(b.url) : 999999));
    } else if (this.sortOrder === 'rating') {
      items = [...items].sort((a, b) => {
        const diff = this._getEffectiveItemRating(b, b.type === ItemType.SERIES) - this._getEffectiveItemRating(a, a.type === ItemType.SERIES);
        if (diff !== 0) return diff;
        return (a.name || '').localeCompare(b.name || '');
      });
    }

    return items;
  }

  _getEffectiveItemRatingText(entry, isSeries = false) {
    if (!entry) return '';
    return normalizeRating10(entry.rating)
      || normalizeRating10(entry.sampleItem?.rating)
      || normalizeRating10(storage.getCachedRating(buildRatingCacheKey(entry, isSeries)))
      || '';
  }

  _getEffectiveItemRating(entry, isSeries = false) {
    return parseFloat(this._getEffectiveItemRatingText(entry, isSeries)) || 0;
  }

  _cacheResolvedRating(entry, rawRating, isSeries = false) {
    const norm = normalizeRating10(rawRating);
    if (!norm || !entry) return '';
    entry.rating = norm;
    const key = buildRatingCacheKey(entry, isSeries);
    if (key) storage.setCachedRating(key, norm);
    return norm;
  }

  _lookupXtreamSeriesRecord(sTitle) {
    if (!this._xtreamSeriesCoverMap || this._xtreamSeriesCoverMap.size === 0 || !sTitle) return null;
    const raw = String(sTitle);
    const normKey = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (normKey && this._xtreamSeriesCoverMap.has(normKey)) {
      return this._xtreamSeriesCoverMap.get(normKey);
    }
    const strippedKey = raw
      .replace(/\[[^\]]*\]|\(\d{4}\)/g, ' ')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '');
    if (strippedKey && this._xtreamSeriesCoverMap.has(strippedKey)) {
      return this._xtreamSeriesCoverMap.get(strippedKey);
    }
    return null;
  }

  async _ensureXtreamSeriesCoverMap() {
    const prof = storage.getActiveProfile();
    const profileKey = prof?.id || this._loadedProfileId || 'default';
    if (this._xtreamSeriesCoverProfileId === profileKey && this._xtreamSeriesCoverMap) {
      return this._xtreamSeriesCoverMap;
    }
    if (this._xtreamSeriesCoverPromise && this._xtreamSeriesCoverProfileId === profileKey) {
      return this._xtreamSeriesCoverPromise;
    }

    const items = this.playlist?.items || [];
    const hasM3uSeries = items.some(it => it?.type === ItemType.SERIES && !it.isLazySeriesPlaceholder);
    if (!hasM3uSeries) {
      this._xtreamSeriesCoverProfileId = profileKey;
      this._xtreamSeriesCoverMap = new Map();
      return this._xtreamSeriesCoverMap;
    }

    const xtream = this._buildActiveXtreamApi();
    if (!xtream || typeof xtream.fetchSeriesCoverMap !== 'function') {
      this._xtreamSeriesCoverProfileId = profileKey;
      this._xtreamSeriesCoverMap = new Map();
      return this._xtreamSeriesCoverMap;
    }

    this._xtreamSeriesCoverProfileId = profileKey;
    const promise = xtream.fetchSeriesCoverMap().then((map) => {
      if (this._xtreamSeriesCoverProfileId !== profileKey) return null;
      const safeMap = map instanceof Map ? map : new Map();
      this._xtreamSeriesCoverMap = safeMap;
      this._xtreamSeriesCoverPromise = null;
      if (safeMap.size === 0) return safeMap;

      this._seriesCache?.clear();
      if (Array.isArray(this.currentFilteredSeries)) {
        for (let i = 0; i < this.currentFilteredSeries.length; i++) {
          const ser = this.currentFilteredSeries[i];
          const rec = this._lookupXtreamSeriesRecord(ser?.seriesTitle);
          if (!rec) continue;
          if (!ser.xtreamSeriesId && rec.seriesId) ser.xtreamSeriesId = rec.seriesId;
          if (!ser.rating && rec.rating) ser.rating = rec.rating;
          if (!ser.desc && rec.plot) ser.desc = rec.plot;
          if (rec.cover && !this._isFailedLogoUrl(ser, rec.cover)) {
            ser.logo = rec.cover;
            ser._xtreamCoverApplied = true;
            ser._logoFailed = false;
            ser._usingFallbackLogo = false;
            this._applyResolvedPosterToDom(ser, rec.cover, true);
          }
        }
      }
      return safeMap;
    }).catch(() => {
      if (this._xtreamSeriesCoverProfileId === profileKey) {
        this._xtreamSeriesCoverMap = new Map();
        this._xtreamSeriesCoverPromise = null;
      }
      return null;
    });
    this._xtreamSeriesCoverPromise = promise;
    return promise;
  }

  groupSeriesItems(rawItems) {
    this._ensurePlaylistIndexes();
    const activeQuery = this.sidebarDrillMode === 'items' ? this.sidebarSearchQuery : '';
    const canUseCache = !activeQuery && this.sortOrder === 'default' && !(this.minRatingFilter > 0);
    const cacheKey = `${this.selectedGroup || 'all'}|${this.parentalUnlocked ? '1' : '0'}`;
    if (canUseCache && this._seriesCache.has(cacheKey)) {
      return this._seriesCache.get(cacheKey);
    }

    const seriesMap = new Map();
    for (let i = 0; i < rawItems.length; i++) {
      const it = rawItems[i];
      const sTitle = it.seriesTitle || it.name.replace(/\s*[-–]\s*(?:T|S)?\d+.*$/i, '').trim();
      const normKey = sTitle.toLowerCase().replace(/[^a-z0-9]/g, '');
      let ser = seriesMap.get(normKey);
      if (!ser) {
        const xtRec = this._lookupXtreamSeriesRecord(sTitle);
        ser = {
          id: `series_${normKey}`,
          seriesTitle: sTitle,
          group: it.group || 'Séries',
          logo: xtRec?.cover || it.logo,
          rating: it.rating || xtRec?.rating || '',
          desc: it.desc || xtRec?.plot || '',
          type: ItemType.SERIES,
          xtreamSeriesId: it.xtreamSeriesId || xtRec?.seriesId || '',
          _xtreamCoverApplied: Boolean(xtRec?.cover),
          seasons: {},
          episodes: [],
          sampleItem: it
        };
        seriesMap.set(normKey, ser);
      }
      if (!ser._xtreamCoverApplied && !ser.logo && it.logo) ser.logo = it.logo;
      if (!ser.rating && it.rating) ser.rating = it.rating;
      if (!ser.xtreamSeriesId && it.xtreamSeriesId) ser.xtreamSeriesId = it.xtreamSeriesId;
      const sNum = it.season || 1;
      if (!ser.seasons[sNum]) ser.seasons[sNum] = [];
      ser.seasons[sNum].push(it);
      ser.episodes.push(it);
    }
    let result = Array.from(seriesMap.values());
    for (let i = 0; i < result.length; i++) {
      const s = result[i];
      s.totalSeasons = Object.keys(s.seasons).length;
      s.totalEpisodes = s.episodes.length;
      for (const k of Object.keys(s.seasons)) {
        if (s.seasons[k].length > 1) {
          s.seasons[k].sort((a, b) => (a.episode || 0) - (b.episode || 0));
        }
      }
    }
    if (this.minRatingFilter > 0) {
      result = result.filter(s => this._getEffectiveItemRating(s, true) >= this.minRatingFilter);
    }
    if (this.sortOrder === 'rating') {
      result.sort((a, b) => {
        const diff = this._getEffectiveItemRating(b, true) - this._getEffectiveItemRating(a, true);
        if (diff !== 0) return diff;
        return (a.seriesTitle || '').localeCompare(b.seriesTitle || '');
      });
    } else if (this.sortOrder === 'alpha') {
      result.sort((a, b) => (a.seriesTitle || '').localeCompare(b.seriesTitle || ''));
    }
    if (canUseCache) {
      this._seriesCache.set(cacheKey, result);
    }
    return result;
  }

  renderSidebarItems() {
    if (!this.dom.sidebarCategoryList) return;
    this.renderedCount = 0;

    if (this._isSeriesGroupingActive()) {
      const raw = this.getFilteredItems();
      this.currentFilteredSeries = this.groupSeriesItems(raw);
      this.currentFilteredItems = [];
      if (this.dom.itemCountBadge) {
        this.dom.itemCountBadge.textContent = i18n.get('channelCount', { count: this.currentFilteredSeries.length });
      }
      if (this.currentFilteredSeries.length === 0) {
        const emptyKey = this.minRatingFilter > 0 ? 'filterRatingEmpty' : 'noEpgAvailable';
        this.dom.sidebarCategoryList.innerHTML = `<div class="help-text" style="text-align: center; padding: 2rem 1rem;">${this.escapeHtml(i18n.get(emptyKey))}</div>`;
        this.dom.loadMoreWrap?.classList.add('hidden');
        return;
      }
      this.dom.sidebarCategoryList.innerHTML = '';
      this.dom.sidebarCategoryList.scrollTop = 0;
      this.appendSidebarItemsBatch(this.PAGE_SIZE);
      this._ensureXtreamSeriesCoverMap().catch(() => {});
      return;
    }

    this.currentFilteredSeries = [];
    this.currentFilteredItems = this.getFilteredItems();
    if (this.dom.itemCountBadge) {
      this.dom.itemCountBadge.textContent = i18n.get('channelCount', { count: this.currentFilteredItems.length });
    }

    if (this.currentFilteredItems.length === 0) {
      let emptyKey = 'noEpgAvailable';
      if (this.minRatingFilter > 0) emptyKey = 'filterRatingEmpty';
      else if (this.selectedGroup === '__history__' || this.currentView === 'history') emptyKey = 'emptyHistory';
      else if (this.selectedGroup === '__favorites__' || this.currentView === 'favorites') emptyKey = 'favoritesEmpty';

      this.dom.sidebarCategoryList.innerHTML = `<div class="help-text" style="text-align: center; padding: 2rem 1rem;">${this.escapeHtml(i18n.get(emptyKey))}</div>`;
      this.dom.loadMoreWrap?.classList.add('hidden');
      return;
    }

    this.dom.sidebarCategoryList.innerHTML = '';
    this.dom.sidebarCategoryList.scrollTop = 0;
    this.appendSidebarItemsBatch(this.PAGE_SIZE);
  }

  _loadPosterCache() {
    try {
      if (typeof localStorage !== 'undefined') {
        try { localStorage.removeItem?.('flui_poster_cache_v1'); } catch {}
      }
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem('flui_poster_cache_v2') : null;
      if (!raw) return new Map();
      const entries = JSON.parse(raw);
      if (!Array.isArray(entries)) return new Map();
      const trimmed = entries.slice(-800);
      // Autolimpeza: remove capas repetidas em 3+ filmes/séries distintos (ex: banner de anúncio envenenado)
      const urlCounts = new Map();
      for (const pair of trimmed) {
        if (!Array.isArray(pair)) continue;
        const [k, url] = pair;
        if (typeof k !== 'string' || typeof url !== 'string' || !url) continue;
        if (!k.startsWith('movie:') && !k.startsWith('series:')) continue;
        urlCounts.set(url, (urlCounts.get(url) || 0) + 1);
      }
      const cleaned = new Map();
      let removed = false;
      for (const pair of trimmed) {
        if (!Array.isArray(pair)) continue;
        const [k, url] = pair;
        if ((k?.startsWith?.('movie:') || k?.startsWith?.('series:')) && (urlCounts.get(url) || 0) >= 3) {
          removed = true;
          continue;
        }
        cleaned.set(k, url);
      }
      if (removed) {
        try { localStorage.setItem('flui_poster_cache_v2', JSON.stringify(Array.from(cleaned.entries()))); } catch {}
      }
      return cleaned;
    } catch {
      return new Map();
    }
  }

  _savePosterCache() {
    try {
      if (typeof localStorage === 'undefined') return;
      const arr = Array.from(this._posterCacheMap.entries()).slice(-800);
      localStorage.setItem('flui_poster_cache_v2', JSON.stringify(arr));
    } catch {}
  }

  _getPosterCacheKey(entry, isSeries) {
    const kind = isSeries || entry?.type === ItemType.SERIES
      ? 'series'
      : (entry?.type === ItemType.LIVE ? 'live' : 'movie');
    const raw = isSeries ? (entry?.seriesTitle || entry?.name || '') : (entry?.name || '');
    return `${kind}:${String(raw).toLowerCase().trim()}`;
  }

  _isFailedLogoUrl(entry, url) {
    if (!url || !entry) return false;
    return entry._failedLogoUrl === url || Boolean(entry._failedLogoUrls?.has?.(url));
  }

  _markFailedLogoUrl(entry, url) {
    if (!entry || !url || url.endsWith('assets/logo.svg')) return;
    if (!(entry._failedLogoUrls instanceof Set)) {
      entry._failedLogoUrls = new Set();
    }
    entry._failedLogoUrls.add(url);
    entry._failedLogoUrl = url;
  }

  _applyResolvedPosterToDom(entry, poster, isSeries) {
    if (!entry || !poster) return;
    const targetId = String(entry.id);
    if (this.dom.sidebarCategoryList) {
      this.dom.sidebarCategoryList.querySelectorAll('img.sidebar-item-thumb').forEach(img => {
        if (img.getAttribute('data-thumb-id') === targetId) img.src = poster;
      });
    }
    if (this.dom.homeFeaturedList) {
      this.dom.homeFeaturedList.querySelectorAll('img.featured-item-thumb').forEach(img => {
        if (img.getAttribute('data-thumb-id') === targetId) img.src = poster;
      });
    }
    if (this.dom.seriesPoster && ((isSeries && this.activeSeries?.id === entry.id) || (!isSeries && this.activeMovie?.id === entry.id))) {
      this.dom.seriesPoster.src = poster;
    }
    if (this.dom.channelActionsLogo && String(this._activeChannelActionId) === targetId) {
      this.dom.channelActionsLogo.src = poster;
    }
    if (this.dom.currentChannelLogo && this.currentPlayingItem && String(this.currentPlayingItem.id) === targetId) {
      this.dom.currentChannelLogo.src = poster;
      this.dom.currentChannelLogo.classList.remove('hidden');
    }
  }

  async handleMediaImageError(img, entry, isSeries = false) {
    if (!img) return;
    const currentSrc = img.getAttribute('src') || '';
    if (!currentSrc || currentSrc.endsWith('assets/logo.svg')) return;
    if (!entry) {
      img.src = 'assets/logo.svg';
      return;
    }
    if (img.dataset && img.dataset.fluiHandlingSrc === currentSrc) return;
    if (img.dataset) img.dataset.fluiHandlingSrc = currentSrc;

    try {
      this._markFailedLogoUrl(entry, currentSrc);

      if (!entry._usingFallbackLogo && !entry._logoFailed) {
        const proxyStage = entry._proxyTried || 0;
        if (proxyStage === 0) {
          const probe = await probeImageUrlStatus(currentSrc);
          if ((img.getAttribute('src') || '') !== currentSrc) return;
          const cls = classifyImageLoadFailure(probe);
          if (cls.isClassicNotFound) {
            entry._logoFailed = true;
            entry._logoFailureReason = cls.reason;
            entry._proxyTried = 99;
          } else if (cls.canTryProxy) {
            const proxyUrl = buildProxyLogoFallbackUrl(currentSrc);
            if (proxyUrl && proxyUrl !== currentSrc && !this._isFailedLogoUrl(entry, proxyUrl)) {
              entry._proxyTried = 1;
              img.src = proxyUrl;
              return;
            }
            entry._logoFailed = true;
          } else {
            entry._logoFailed = true;
          }
        } else if (proxyStage < 2) {
          const proxyUrl = buildProxyLogoFallbackUrl(currentSrc);
          if (proxyUrl && proxyUrl !== currentSrc && !this._isFailedLogoUrl(entry, proxyUrl)) {
            entry._proxyTried = proxyStage + 1;
            img.src = proxyUrl;
            return;
          }
          entry._logoFailed = true;
        } else {
          entry._logoFailed = true;
        }
      } else if (entry._usingFallbackLogo) {
        const key = this._getPosterCacheKey(entry, isSeries);
        if (this._posterCacheMap?.get(key) === currentSrc) {
          this._posterCacheMap.delete(key);
          this._savePosterCache();
        }
        entry._logoFailed = true;
      }

      if (entry._logoFailed) {
        entry.logo = '';
        const syncFallback = this._getCachedPoster(entry, isSeries);
        if (syncFallback && syncFallback !== currentSrc && !this._isFailedLogoUrl(entry, syncFallback)) {
          entry._usingFallbackLogo = true;
          img.src = syncFallback;
          return;
        }
        img.src = 'assets/logo.svg';
        const isLive = !isSeries && entry.type === ItemType.LIVE;
        if (!isLive && !entry._posterFallbackTried) {
          entry._posterFallbackTried = true;
          this._enqueuePosterPreload([entry], isSeries);
        }
      } else {
        img.src = 'assets/logo.svg';
      }
    } finally {
      if (img.dataset && img.dataset.fluiHandlingSrc === currentSrc) {
        delete img.dataset.fluiHandlingSrc;
      }
    }
  }

  _getCachedPoster(entry, isSeries) {
    if (!entry) return '';
    const isFailed = (u) => Boolean(u && (entry._failedLogoUrl === u || entry._failedLogoUrls?.has?.(u)));

    if (!entry._logoFailed && !entry._usingFallbackLogo && (entry.logo || entry.tvgLogo)) {
      const norm = M3UParser.normalizeLogoUrl(entry.logo || entry.tvgLogo || '');
      if (norm && !isFailed(norm)) {
        if (norm !== entry.logo) entry.logo = norm;
        return norm;
      }
    }

    if (entry._usingFallbackLogo && entry.logo && entry.logo !== 'assets/logo.svg' && !isFailed(entry.logo)) {
      return entry.logo;
    }

    if (!isSeries && entry.type === ItemType.LIVE) {
      this._ensurePlaylistIndexes();
      let candidate = '';
      if (entry.tvgId && this._liveLogoByChannelKey) {
        const sibById = this._liveLogoByChannelKey.get(entry.tvgId.toLowerCase()) || '';
        if (sibById && !isFailed(sibById)) candidate = sibById;
      }
      if (!candidate && entry.name && this._liveLogoByChannelKey) {
        const normKey = normalizeLiveChannelKey(entry.name);
        const sibByName = normKey ? (this._liveLogoByChannelKey.get(normKey) || '') : '';
        if (sibByName && !isFailed(sibByName)) candidate = sibByName;
      }
      if (!candidate && this.epg?.getChannelIcon) {
        const epgIcon = M3UParser.normalizeLogoUrl(this.epg.getChannelIcon(entry.tvgId, entry.name) || '');
        if (epgIcon && !isFailed(epgIcon)) candidate = epgIcon;
      }
      if (!candidate) {
        const known = resolveKnownChannelLogo(entry.name, entry.tvgId);
        if (known && !isFailed(known)) candidate = known;
      }
      if (candidate) {
        entry.logo = candidate;
        entry._usingFallbackLogo = true;
        return candidate;
      }
    }

    const key = this._getPosterCacheKey(entry, isSeries);
    const cached = this._posterCacheMap.get(key) || '';
    if (cached && !isFailed(cached)) {
      entry.logo = cached;
      entry._usingFallbackLogo = true;
      return cached;
    }
    return '';
  }

  _enqueuePosterPreload(batch, isSeries) {
    if (!Array.isArray(batch) || batch.length === 0) return;
    for (const entry of batch) {
      const kind = isSeries || entry?.type === ItemType.SERIES
        ? 'series'
        : (entry?.type === ItemType.MOVIE ? 'movie' : null);
      if (!kind) continue;
      if (this._getCachedPoster(entry, isSeries)) continue;
      const key = `${this._getPosterCacheKey(entry, isSeries)}|${entry.id}`;
      if (this._posterPreloadQueuedKeys.has(key)) continue;
      this._posterPreloadQueuedKeys.add(key);
      this._posterPreloadQueue.push({ entry, isSeries, kind });
    }
    this._drainPosterPreloadQueue();
  }

  _drainPosterPreloadQueue() {
    const maxConcurrency = 3;
    while (this._posterPreloadInFlight < maxConcurrency && this._posterPreloadQueue.length > 0) {
      const task = this._posterPreloadQueue.shift();
      this._posterPreloadInFlight += 1;
      resolveOfficialCinemetaPoster(task.entry, {
        kind: task.kind
      }).then((poster) => {
        if (poster && !this._isFailedLogoUrl(task.entry, poster)) {
          task.entry.logo = poster;
          task.entry._usingFallbackLogo = true;
          this._posterCacheMap.set(this._getPosterCacheKey(task.entry, task.isSeries), poster);
          if (this._posterPreloadQueue.length === 0) this._savePosterCache();
          this._applyResolvedPosterToDom(task.entry, poster, task.isSeries);
        }
      }).catch(() => {}).finally(() => {
        this._posterPreloadInFlight = Math.max(0, this._posterPreloadInFlight - 1);
        if (this._posterPreloadQueue.length > 0) {
          this._drainPosterPreloadQueue();
        } else if (this._posterPreloadInFlight === 0) {
          this._savePosterCache();
        }
      });
    }
  }

  maybeAutoLoadMoreSidebarItems() {
    if (this.sidebarDrillMode !== 'items') return false;
    const isSeries = this._isSeriesGroupingActive();
    const list = isSeries ? this.currentFilteredSeries : this.currentFilteredItems;
    if (!Array.isArray(list) || this.renderedCount >= list.length) return false;
    this.appendSidebarItemsBatch(this.PAGE_SIZE);
    return true;
  }

  maybeAutoLoadMoreBrowseEpg() {
    if (this.browseEpgMode !== 'all') return false;
    const nextLimit = (this.browseEpgAllLimit || 60) + this.PAGE_SIZE;
    this.browseEpgAllLimit = nextLimit;
    this._lastExtendedEpgSig = '';
    this.updateCurrentEpgDisplay();
    return true;
  }

  maybeAutoLoadMoreEpgTimeline() {
    this.epgTimelineLimit = (this.epgTimelineLimit || 60) + 60;
    this.renderEpgTimeline();
    return true;
  }

  maybeAutoLoadMoreForElement(el) {
    if (!el) return;
    if (el.classList?.contains('sidebar-item-row') && this.dom.sidebarCategoryList) {
      const rows = this.dom.sidebarCategoryList.querySelectorAll('.sidebar-item-row');
      const idx = Array.prototype.indexOf.call(rows, el);
      if (idx >= 0 && idx >= rows.length - 8) {
        this.maybeAutoLoadMoreSidebarItems();
      }
      return;
    }
    if (el.hasAttribute?.('data-browse-epg-play-id') && this.dom.playerEpgExtendedList) {
      const cards = this.dom.playerEpgExtendedList.querySelectorAll('[data-browse-epg-play-id]');
      const idx = Array.prototype.indexOf.call(cards, el);
      const hasMore = this.dom.browseEpgLoadMoreWrap?.dataset?.hasMore === 'true'
        || (this.dom.browseEpgLoadMoreWrap && !this.dom.browseEpgLoadMoreWrap.classList.contains('hidden'));
      if (idx >= 0 && idx >= cards.length - 4 && hasMore) {
        this.maybeAutoLoadMoreBrowseEpg();
      }
      return;
    }
    if (el.hasAttribute?.('data-play-id') && this.dom.epgTimelineContainer) {
      const cards = this.dom.epgTimelineContainer.querySelectorAll('[data-play-id]');
      const idx = Array.prototype.indexOf.call(cards, el);
      const hasMore = this.dom.epgTimelineLoadMoreWrap?.dataset?.hasMore === 'true'
        || (this.dom.epgTimelineLoadMoreWrap && !this.dom.epgTimelineLoadMoreWrap.classList.contains('hidden'));
      if (idx >= 0 && idx >= cards.length - 4 && hasMore) {
        this.maybeAutoLoadMoreEpgTimeline();
      }
    }
  }

  appendSidebarItemsBatch(count = 60) {
    if (!this.dom.sidebarCategoryList) return;
    const isSeries = this._isSeriesGroupingActive();
    const list = isSeries ? this.currentFilteredSeries : this.currentFilteredItems;
    const nextBatch = list.slice(this.renderedCount, this.renderedCount + count);
    if (nextBatch.length === 0) return;

    const html = nextBatch.map(entry => {
      if (isSeries) {
        const logoUrl = this._getCachedPoster(entry, true) || 'assets/logo.svg';
        const seasonText = entry.totalSeasons === 1
          ? i18n.get('seasonLabel', { num: 1 })
          : i18n.get('seasonsCount', { count: entry.totalSeasons });
        const epText = i18n.get('episodesCount', { count: entry.totalEpisodes });
        const ratingText = this._getEffectiveItemRatingText(entry, true);
        const ratingBadge = ratingText ? `<span class="sidebar-rating-pill">★ ${this.escapeHtml(ratingText)}</span>` : '';
        const epIds = (entry.episodes || []).filter(e => !e?.isLazySeriesPlaceholder && e?.id).map(e => e.id);
        const watchedCount = epIds.length > 0 ? storage.countWatched(epIds) : 0;
        const isAllWatched = epIds.length > 0 ? watchedCount === epIds.length : storage.isWatched(entry.id);
        const watchedBadge = isAllWatched
          ? `<span class="sidebar-watched-pill is-complete">✓ ${this.escapeHtml(i18n.get('badgeWatched'))}</span>`
          : (watchedCount > 0 ? `<span class="sidebar-watched-pill">✓ ${watchedCount}/${epIds.length}</span>` : '');
        const isPlayingSeries = Boolean(this.currentPlayingItem && this.activeSeries?.id === entry.id);
        return `
          <div class="sidebar-item-row ${isPlayingSeries ? 'playing' : ''} ${isAllWatched ? 'is-watched' : ''}" data-id="${this.escapeHtml(entry.id)}" data-item-type="series" tabindex="0" role="button">
            <img class="sidebar-item-thumb" data-thumb-id="${this.escapeHtml(entry.id)}" src="${logoUrl}" alt="" loading="lazy" referrerpolicy="no-referrer" />
            <div class="sidebar-item-meta">
              <div class="sidebar-item-name">${this.escapeHtml(entry.seriesTitle)}</div>
              <div class="sidebar-item-sub">${watchedBadge}${ratingBadge}${this.escapeHtml(seasonText)} • ${this.escapeHtml(epText)}</div>
            </div>
          </div>
        `;
      }

      const isFav = storage.isFavorite(entry.id);
      const isPlaying = Boolean(this.currentPlayingItem && String(this.currentPlayingItem.id) === String(entry.id));
      const isMovieWatched = entry.type === ItemType.MOVIE && storage.isWatched(entry.id);
      const logoUrl = this._getCachedPoster(entry, false) || 'assets/logo.svg';
      let subText = entry.group || '';
      let ratingBadge = '';
      let watchedBadge = '';
      if (entry.type === ItemType.LIVE) {
        const curProg = this.epg.getCurrentProgram(entry.tvgId, entry.name);
        if (curProg?.title) subText = curProg.title;
      } else {
        const wp = storage.getWatchProgress(entry.id);
        if (wp && wp.percent > 0) subText = `${wp.percent}% • ${subText}`;
        const ratingText = this._getEffectiveItemRatingText(entry, entry.type === ItemType.SERIES);
        if (ratingText) ratingBadge = `<span class="sidebar-rating-pill">★ ${this.escapeHtml(ratingText)}</span>`;
        if (isMovieWatched) watchedBadge = `<span class="sidebar-watched-pill is-complete">✓ ${this.escapeHtml(i18n.get('badgeWatched'))}</span>`;
      }

      return `
        <div class="sidebar-item-row ${isPlaying ? 'playing' : ''} ${isMovieWatched ? 'is-watched' : ''}" data-id="${this.escapeHtml(entry.id)}" data-item-type="${this.escapeHtml(entry.type || 'live')}" tabindex="0" role="button">
          <img class="sidebar-item-thumb" data-thumb-id="${this.escapeHtml(entry.id)}" src="${logoUrl}" alt="" loading="lazy" referrerpolicy="no-referrer" />
          <div class="sidebar-item-meta">
            <div class="sidebar-item-name">${this.escapeHtml(entry.name)}</div>
            <div class="sidebar-item-sub">${watchedBadge}${ratingBadge}${this.escapeHtml(subText)}</div>
          </div>
          <button type="button" class="sidebar-item-fav ${isFav ? 'is-fav' : ''}" data-fav-id="${this.escapeHtml(entry.id)}" title="${this.escapeHtml(i18n.get('navFavorites'))}">★</button>
        </div>
      `;
    }).join('');

    this.dom.sidebarCategoryList.insertAdjacentHTML('beforeend', html);
    this.renderedCount += nextBatch.length;
    this.toggleLoadMore(this.renderedCount, list.length);
    this._enqueuePosterPreload(nextBatch, isSeries);
  }

  toggleLoadMore(rendered, total) {
    if (!this.dom.loadMoreWrap) return;
    // Carregamento automático por scroll/D-Pad substitui clique manual em Carregar Mais
    this.dom.loadMoreWrap.classList.add('hidden');
    if (rendered < total && this.dom.btnLoadMore) {
      this.dom.btnLoadMore.textContent = i18n.get('btnLoadMore', { shown: rendered, total });
    }
  }

  // =====================================================
  // SETTINGS HUB & SUB-MODALS (SCREENS 3 & 5)
  // =====================================================
  openSettingsModal(openAdvanced = false) {
    const cfg = storage.getSettings();
    if (this.dom.corsInput) this.dom.corsInput.value = cfg.corsProxy || '';
    if (this.dom.settingsAdvancedDetails) this.dom.settingsAdvancedDetails.open = Boolean(openAdvanced);
    if (this.dom.settingsHistoryStatus) this.dom.settingsHistoryStatus.textContent = '';
    if (this.dom.settingsHistoryLimitSelect) {
      const limitStr = String(cfg.historyLimit ?? 30);
      if (![...this.dom.settingsHistoryLimitSelect.options].some(o => o.value === limitStr)) {
        const opt = document.createElement('option');
        opt.value = limitStr;
        opt.textContent = limitStr;
        this.dom.settingsHistoryLimitSelect.appendChild(opt);
      }
      this.dom.settingsHistoryLimitSelect.value = limitStr;
    }
    if (this.dom.settingsAutoRefreshCheck) {
      this.dom.settingsAutoRefreshCheck.checked = Boolean(cfg.autoRefresh);
      const syncRefreshDisabled = () => {
        const isChecked = Boolean(this.dom.settingsAutoRefreshCheck.checked);
        if (this.dom.settingsRefreshIntervalSelect) {
          this.dom.settingsRefreshIntervalSelect.disabled = !isChecked;
        }
        if (this.dom.settingsRefreshIntervalGroup) {
          this.dom.settingsRefreshIntervalGroup.classList.toggle('is-disabled', !isChecked);
        }
      };
      this.dom.settingsAutoRefreshCheck.onchange = syncRefreshDisabled;
      syncRefreshDisabled();
    }
    if (this.dom.settingsRefreshIntervalSelect) {
      const intervalStr = String(cfg.autoRefreshIntervalHours || 24);
      if (![...this.dom.settingsRefreshIntervalSelect.options].some(o => o.value === intervalStr)) {
        const opt = document.createElement('option');
        opt.value = intervalStr;
        opt.textContent = `${intervalStr}h`;
        this.dom.settingsRefreshIntervalSelect.appendChild(opt);
      }
      this.dom.settingsRefreshIntervalSelect.value = intervalStr;
    }
    if (this.dom.settingsAutoReconnectCheck) {
      const enabled = cfg.autoReconnect !== false;
      this.dom.settingsAutoReconnectCheck.checked = enabled;
      const syncDisabled = () => {
        const isChecked = Boolean(this.dom.settingsAutoReconnectCheck.checked);
        if (this.dom.settingsAutoReconnectRetriesSelect) {
          this.dom.settingsAutoReconnectRetriesSelect.disabled = !isChecked;
        }
        if (this.dom.settingsAutoReconnectRetriesGroup) {
          this.dom.settingsAutoReconnectRetriesGroup.classList.toggle('is-disabled', !isChecked);
        }
      };
      this.dom.settingsAutoReconnectCheck.onchange = syncDisabled;
      syncDisabled();
    }
    if (this.dom.settingsAutoReconnectRetriesSelect) {
      const retriesStr = String(cfg.autoReconnectMaxRetries ?? 0);
      if (![...this.dom.settingsAutoReconnectRetriesSelect.options].some(o => o.value === retriesStr)) {
        const opt = document.createElement('option');
        opt.value = retriesStr;
        opt.textContent = retriesStr === '0' ? i18n.get('autoReconnectInfinite') : retriesStr;
        this.dom.settingsAutoReconnectRetriesSelect.appendChild(opt);
      }
      this.dom.settingsAutoReconnectRetriesSelect.value = retriesStr;
    }
    if (this.dom.settingsPlayerEngineSelect) {
      const effectiveEngine = this._syncPlayerEngineSelect(this.dom.settingsPlayerEngineSelect, cfg.playerEngine || 'hls');
      this.updatePlayerEngineNotice(effectiveEngine, this.dom.settingsPlayerEngineNotice);
    }
    this.openModal(this.dom.modalSettings);
    this.ensureLocalProxyStarted();
  }

  clearWatchHistory() {
    storage.clearRecents(true);
    this.renderHomeHub();
    if (this.activeScreen === 'browse') {
      this.syncBrowseViewLayout();
      this.renderSidebarPanel();
    }
    return true;
  }

  handleSettingsTileClick(tileId) {
    switch (tileId) {
      case 'general':
        this.openSettingsModal(false);
        break;
      case 'stream':
        this.openStreamFormatSubModal();
        break;
      case 'network':
        this.openSettingsModal(true);
        break;
      case 'epg':
        this.navigateToScreen('epg');
        break;
      case 'multiscreen':
        this.openModal(this.dom.modalMultiscreen);
        break;
      case 'account':
        this.openAccountModal();
        break;
      case 'time':
        this.openTimeFormatSubModal();
        break;
      case 'automation':
        this.openAutomationSubModal();
        break;
      case 'parental':
        this.openParentalSubModal();
        break;
      case 'devicemode':
        this.openDeviceModeSubModal();
        break;
      case 'speedtest':
        this.openSpeedTestSubModal();
        break;
      case 'about':
        this.openModal(this.dom.modalAbout);
        break;
    }
  }

  openStreamFormatSubModal() {
    const cfg = storage.getSettings();
    const curMode = cfg.streamMode || 'auto';
    this.dom.modalSettingsSubTitle.textContent = i18n.get('settingsStreamFormat');
    this.dom.modalSettingsSubFooter.classList.remove('hidden');
    this.dom.modalSettingsSubBody.innerHTML = `
      <div class="form-group">
        <label for="sub-stream-mode-select">${this.escapeHtml(i18n.get('settingsStreamMode'))}</label>
        <select id="sub-stream-mode-select" class="form-control">
          <option value="auto" ${curMode === 'auto' ? 'selected' : ''}>${this.escapeHtml(i18n.get('playerStreamAuto'))}</option>
          <option value="hls" ${curMode === 'hls' ? 'selected' : ''}>${this.escapeHtml(i18n.get('playerStreamHls'))}</option>
          <option value="ts" ${curMode === 'ts' ? 'selected' : ''}>${this.escapeHtml(i18n.get('playerStreamTs'))}</option>
          <option value="direct" ${curMode === 'direct' ? 'selected' : ''}>${this.escapeHtml(i18n.get('playerStreamDirect'))}</option>
        </select>
        <p class="help-text">${this.escapeHtml(i18n.get('settingsStreamModeHelp'))}</p>
      </div>
    `;
    this.dom.btnSaveSettingsSub.onclick = () => {
      const val = document.getElementById('sub-stream-mode-select')?.value || 'auto';
      storage.saveSettings({ streamMode: val });
      if (this.dom.streamModeSelect) this.dom.streamModeSelect.value = val;
      this.updateSettingsTileSubtitles();
      this.closeModal(this.dom.modalSettingsSub);
      if (this.currentPlayingItem) {
        this.playChannel(this.currentPlayingItem, {
          skipResumePrompt: true,
          startTimeSec: Math.floor(this._lastPlaybackTime || 0)
        });
      }
    };
    this.openModal(this.dom.modalSettingsSub);
  }

  openTimeFormatSubModal() {
    const cfg = storage.getSettings();
    this.dom.modalSettingsSubTitle.textContent = i18n.get('settingsTimeFormat');
    this.dom.modalSettingsSubFooter.classList.remove('hidden');
    this.dom.modalSettingsSubBody.innerHTML = `
      <div class="form-group">
        <label>${this.escapeHtml(i18n.get('settingsTimeFormat'))}</label>
        <select id="sub-time-format-select" class="form-control">
          <option value="24h" ${cfg.timeFormat !== '12h' ? 'selected' : ''}>${this.escapeHtml(i18n.get('timeFormat24h'))}</option>
          <option value="12h" ${cfg.timeFormat === '12h' ? 'selected' : ''}>${this.escapeHtml(i18n.get('timeFormat12h'))}</option>
        </select>
      </div>
    `;
    this.dom.btnSaveSettingsSub.onclick = () => {
      const val = document.getElementById('sub-time-format-select')?.value || '24h';
      storage.saveSettings({ timeFormat: val });
      this.updateClock();
      this.updateSettingsTileSubtitles();
      this.closeModal(this.dom.modalSettingsSub);
    };
    this.openModal(this.dom.modalSettingsSub);
  }

  openAutomationSubModal() {
    const cfg = storage.getSettings();
    const interval = Number(cfg.autoRefreshIntervalHours) || 24;
    const autoReconnect = cfg.autoReconnect !== false;
    const maxRetries = Number.isFinite(Number(cfg.autoReconnectMaxRetries)) ? Number(cfg.autoReconnectMaxRetries) : 0;
    const retryPresets = [0, 3, 5, 10, 15, 30, 50];
    if (!retryPresets.includes(maxRetries)) retryPresets.push(maxRetries);
    this.dom.modalSettingsSubTitle.textContent = i18n.get('settingsAutomation');
    this.dom.modalSettingsSubFooter.classList.remove('hidden');
    this.dom.modalSettingsSubBody.innerHTML = `
      <label class="checkbox-label">
        <input type="checkbox" id="sub-auto-refresh" ${cfg.autoRefresh ? 'checked' : ''} />
        <span>${this.escapeHtml(i18n.get('autoRefreshLabel'))}</span>
      </label>
      <div class="form-group ${cfg.autoRefresh ? '' : 'is-disabled'}" id="sub-auto-refresh-interval-group">
        <label for="sub-auto-refresh-interval">${this.escapeHtml(i18n.get('autoRefreshIntervalLabel'))}</label>
        <select id="sub-auto-refresh-interval" name="autoRefreshIntervalHours" class="form-control" aria-describedby="sub-auto-refresh-help" ${cfg.autoRefresh ? '' : 'disabled'}>
          ${[1, 3, 6, 12, 24, 48, 72, 168].map(h => `<option value="${h}" ${interval === h ? 'selected' : ''}>${h}h</option>`).join('')}
        </select>
        <p class="help-text" id="sub-auto-refresh-help">${this.escapeHtml(i18n.get('autoRefreshIntervalHelp'))}</p>
      </div>
      <label class="checkbox-label">
        <input type="checkbox" id="sub-auto-play-next" ${cfg.autoPlayNext !== false ? 'checked' : ''} />
        <span>${this.escapeHtml(i18n.get('autoPlayNextLabel'))}</span>
      </label>
      <div class="form-group">
        <label class="checkbox-label" for="sub-auto-reconnect">
          <input type="checkbox" switch id="sub-auto-reconnect" name="autoReconnect" aria-describedby="sub-auto-reconnect-help" ${autoReconnect ? 'checked' : ''} />
          <span>${this.escapeHtml(i18n.get('autoReconnectLabel'))}</span>
        </label>
        <p class="help-text" id="sub-auto-reconnect-help">${this.escapeHtml(i18n.get('autoReconnectHelp'))}</p>
      </div>
      <div class="form-group ${autoReconnect ? '' : 'is-disabled'}" id="sub-auto-reconnect-retries-group">
        <label for="sub-auto-reconnect-retries">${this.escapeHtml(i18n.get('autoReconnectMaxRetriesLabel'))}</label>
        <select id="sub-auto-reconnect-retries" name="autoReconnectMaxRetries" class="form-control" aria-describedby="sub-auto-reconnect-retries-help" ${autoReconnect ? '' : 'disabled'}>
          ${retryPresets.map(n => `<option value="${n}" ${maxRetries === n ? 'selected' : ''}>${n === 0 ? this.escapeHtml(i18n.get('autoReconnectInfinite')) : n}</option>`).join('')}
        </select>
        <p class="help-text" id="sub-auto-reconnect-retries-help">${this.escapeHtml(i18n.get('autoReconnectMaxRetriesHelp'))}</p>
      </div>
    `;
    const subAutoRefreshCheck = document.getElementById('sub-auto-refresh');
    const subRefreshIntervalSelect = document.getElementById('sub-auto-refresh-interval');
    const subRefreshIntervalGroup = document.getElementById('sub-auto-refresh-interval-group');
    if (subAutoRefreshCheck && subRefreshIntervalSelect) {
      subAutoRefreshCheck.addEventListener('change', () => {
        const enabled = Boolean(subAutoRefreshCheck.checked);
        subRefreshIntervalSelect.disabled = !enabled;
        subRefreshIntervalGroup?.classList.toggle('is-disabled', !enabled);
      });
    }
    const subReconnectCheck = document.getElementById('sub-auto-reconnect');
    const subRetriesSelect = document.getElementById('sub-auto-reconnect-retries');
    const subRetriesGroup = document.getElementById('sub-auto-reconnect-retries-group');
    if (subReconnectCheck && subRetriesSelect) {
      subReconnectCheck.addEventListener('change', () => {
        const enabled = Boolean(subReconnectCheck.checked);
        subRetriesSelect.disabled = !enabled;
        subRetriesGroup?.classList.toggle('is-disabled', !enabled);
      });
    }
    this.dom.btnSaveSettingsSub.onclick = () => {
      const nextInterval = parseInt(document.getElementById('sub-auto-refresh-interval')?.value || '24', 10);
      const nextReconnect = Boolean(document.getElementById('sub-auto-reconnect')?.checked);
      const parsedRetries = parseInt(document.getElementById('sub-auto-reconnect-retries')?.value || '0', 10);
      const nextMaxRetries = Number.isFinite(parsedRetries) ? Math.max(0, Math.min(999, parsedRetries)) : 0;
      storage.saveSettings({
        autoRefresh: Boolean(document.getElementById('sub-auto-refresh')?.checked),
        autoRefreshIntervalHours: Number.isFinite(nextInterval) ? nextInterval : 24,
        autoPlayNext: Boolean(document.getElementById('sub-auto-play-next')?.checked),
        autoReconnect: nextReconnect,
        autoReconnectMaxRetries: nextMaxRetries
      });
      this.player?.setAutoReconnectConfig({ enabled: nextReconnect, maxRetries: nextMaxRetries });
      this.updateSettingsTileSubtitles();
      this.closeModal(this.dom.modalSettingsSub);
    };
    this.openModal(this.dom.modalSettingsSub);
  }

  openDeviceModeSubModal() {
    const cfg = storage.getSettings();
    const cur = cfg.deviceMode || 'auto';
    this.dom.modalSettingsSubTitle.textContent = i18n.get('settingsSwitchDeviceMode');
    this.dom.modalSettingsSubFooter.classList.remove('hidden');
    this.dom.modalSettingsSubBody.innerHTML = `
      <div class="form-group">
        <label>${this.escapeHtml(i18n.get('settingsSwitchDeviceMode'))}</label>
        <select id="sub-device-mode-select" class="form-control">
          <option value="auto" ${cur === 'auto' ? 'selected' : ''}>${this.escapeHtml(i18n.get('deviceModeAuto'))}</option>
          <option value="tv" ${cur === 'tv' ? 'selected' : ''}>${this.escapeHtml(i18n.get('deviceModeTv'))}</option>
          <option value="desktop" ${cur === 'desktop' ? 'selected' : ''}>${this.escapeHtml(i18n.get('deviceModeDesktop'))}</option>
          <option value="mobile" ${cur === 'mobile' ? 'selected' : ''}>${this.escapeHtml(i18n.get('deviceModeMobile'))}</option>
        </select>
        <p class="help-text">${this.escapeHtml(i18n.get('deviceModeHelp'))}</p>
      </div>
    `;
    this.dom.btnSaveSettingsSub.onclick = () => {
      const val = document.getElementById('sub-device-mode-select')?.value || 'auto';
      storage.saveSettings({ deviceMode: val });
      this.applyDeviceMode();
      this.closeModal(this.dom.modalSettingsSub);
    };
    this.openModal(this.dom.modalSettingsSub);
  }

  async hashPin(pin) {
    const input = `fluistream_pin_salt_v2:${pin}`;
    if (typeof crypto !== 'undefined' && crypto.subtle && typeof TextEncoder !== 'undefined') {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
      return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
    }
    let h = 2166136261;
    for (let i = 0; i < input.length; i++) {
      h ^= input.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return 'fnv_' + (h >>> 0).toString(16);
  }

  openParentalSubModal() {
    const cfg = storage.getSettings();
    const enabled = Boolean(cfg.parentalPinHash);
    this.dom.modalSettingsSubTitle.textContent = i18n.get('settingsParentalControl');
    this.dom.modalSettingsSubFooter.classList.remove('hidden');
    const newPinLabel = enabled ? i18n.get('parentalNewPin') : i18n.get('parentalSetPin');
    this.dom.modalSettingsSubBody.innerHTML = `
      <form id="sub-parental-form" novalidate>
        <label class="checkbox-label" for="sub-parental-enable">
          <input type="checkbox" id="sub-parental-enable" name="parentalEnable" ${enabled ? 'checked' : ''} />
          <span>${this.escapeHtml(i18n.get('parentalEnable'))}</span>
        </label>
        ${enabled ? `
          <div class="form-group">
            <label for="sub-parental-current-pin">${this.escapeHtml(i18n.get('parentalCurrentPin'))}</label>
            <input type="password" inputmode="numeric" maxlength="8" id="sub-parental-current-pin" name="currentParentalPin" autocomplete="current-password" class="form-control" placeholder="••••" aria-describedby="sub-parental-error" />
          </div>
        ` : ''}
        <div id="sub-parental-new-fields" class="${enabled ? '' : 'hidden'}">
          <div class="form-group">
            <label for="sub-parental-pin">${this.escapeHtml(newPinLabel)}</label>
            <input type="password" inputmode="numeric" maxlength="8" id="sub-parental-pin" name="newParentalPin" autocomplete="new-password" class="form-control" placeholder="••••" aria-describedby="sub-parental-error" ${enabled ? '' : 'disabled'} />
          </div>
          <div class="form-group">
            <label for="sub-parental-pin-confirm">${this.escapeHtml(i18n.get('parentalConfirmPin'))}</label>
            <input type="password" inputmode="numeric" maxlength="8" id="sub-parental-pin-confirm" name="confirmParentalPin" autocomplete="new-password" class="form-control" placeholder="••••" aria-describedby="sub-parental-error" ${enabled ? '' : 'disabled'} />
          </div>
        </div>
        <p id="sub-parental-error" class="hidden" role="alert" style="color: var(--error-red); font-size: 0.82rem; margin-top: 0.35rem;"></p>
      </form>
    `;

    const formEl = document.getElementById('sub-parental-form');
    const enableCheck = document.getElementById('sub-parental-enable');
    const newFieldsWrap = document.getElementById('sub-parental-new-fields');
    const currentPinInput = document.getElementById('sub-parental-current-pin');
    const pinInput = document.getElementById('sub-parental-pin');
    const confirmInput = document.getElementById('sub-parental-pin-confirm');
    const errEl = document.getElementById('sub-parental-error');

    const clearParentalError = () => {
      if (errEl) {
        errEl.textContent = '';
        errEl.classList.add('hidden');
      }
      [currentPinInput, pinInput, confirmInput].forEach(inp => inp?.removeAttribute('aria-invalid'));
    };

    const showParentalError = (msgKey, targetInput = null) => {
      if (errEl) {
        errEl.textContent = i18n.get(msgKey);
        errEl.classList.remove('hidden');
      }
      if (targetInput) {
        targetInput.setAttribute('aria-invalid', 'true');
        targetInput.focus?.();
      }
    };

    const syncNewFieldsState = () => {
      const checked = Boolean(enableCheck?.checked);
      newFieldsWrap?.classList.toggle('hidden', !checked);
      if (pinInput) pinInput.disabled = !checked;
      if (confirmInput) confirmInput.disabled = !checked;
      clearParentalError();
    };

    enableCheck?.addEventListener('change', syncNewFieldsState);
    [currentPinInput, pinInput, confirmInput].forEach(inp => {
      inp?.addEventListener('input', clearParentalError);
    });
    formEl?.addEventListener('submit', (e) => {
      e.preventDefault();
      this.dom.btnSaveSettingsSub?.click();
    });

    this.dom.btnSaveSettingsSub.onclick = async () => {
      clearParentalError();
      const wantEnable = Boolean(enableCheck?.checked);
      const currentPin = currentPinInput?.value.trim() || '';
      const pin = pinInput?.value.trim() || '';
      const confirmPin = confirmInput?.value.trim() || '';

      const verifyCurrentPin = async () => {
        if (!enabled) return true;
        if (currentPin.length > 0) {
          const hashedCurrent = await this.hashPin(currentPin);
          if (hashedCurrent !== cfg.parentalPinHash) {
            showParentalError('parentalWrongPin', currentPinInput);
            return false;
          }
          return true;
        }
        const ok = await this.promptParentalPin();
        if (!ok) {
          showParentalError('parentalDisableConfirm', currentPinInput);
          return false;
        }
        return true;
      };

      if (!wantEnable) {
        if (enabled && !(await verifyCurrentPin())) return;
        storage.saveSettings({ parentalPinHash: '' });
        this.parentalUnlocked = false;
      } else {
        const wantsPinChange = !enabled || pin.length > 0 || confirmPin.length > 0;
        if (wantsPinChange) {
          if (pin.length < 4) {
            showParentalError('parentalPinTooShort', pinInput);
            return;
          }
          if (pin !== confirmPin) {
            showParentalError('parentalPinMismatch', confirmInput);
            return;
          }
          if (enabled && !(await verifyCurrentPin())) return;
          const hash = await this.hashPin(pin);
          storage.saveSettings({ parentalPinHash: hash });
          this.parentalUnlocked = false;
        } else if (enabled && currentPin.length > 0) {
          const hashedCurrent = await this.hashPin(currentPin);
          if (hashedCurrent !== cfg.parentalPinHash) {
            showParentalError('parentalWrongPin', currentPinInput);
            return;
          }
        }
      }

      this.updateSettingsTileSubtitles();
      if (this.activeScreen === 'browse') {
        this.renderSidebarPanel();
        this.updateCurrentEpgDisplay();
      }
      this.closeModal(this.dom.modalSettingsSub);
    };
    this.openModal(this.dom.modalSettingsSub);
  }

  promptParentalPin() {
    return new Promise((resolve) => {
      const cfg = storage.getSettings();
      if (!cfg.parentalPinHash) { resolve(true); return; }
      if (this.dom.inputParentalPinVerify) this.dom.inputParentalPinVerify.value = '';
      this.dom.parentalPinError?.classList.add('hidden');

      let settled = false;
      const cleanup = (ok) => {
        if (settled) return;
        settled = true;
        this._cancelParentalPinPrompt = null;
        this.dom.btnConfirmParentalPin.onclick = null;
        this.dom.btnCancelParentalPin.onclick = null;
        this.dom.btnCloseParentalPin.onclick = null;
        if (!this.dom.modalParentalPin?.classList.contains('hidden')) {
          this.closeModal(this.dom.modalParentalPin);
        }
        resolve(ok);
      };
      this._cancelParentalPinPrompt = () => cleanup(false);

      this.dom.btnConfirmParentalPin.onclick = async () => {
        const entered = this.dom.inputParentalPinVerify?.value.trim() || '';
        const hashed = await this.hashPin(entered);
        if (hashed === cfg.parentalPinHash) {
          this.parentalUnlocked = true;
          cleanup(true);
        } else {
          this.dom.parentalPinError?.classList.remove('hidden');
        }
      };
      this.dom.btnCancelParentalPin.onclick = () => cleanup(false);
      this.dom.btnCloseParentalPin.onclick = () => cleanup(false);
      this.openModal(this.dom.modalParentalPin);
    });
  }

  openSpeedTestSubModal() {
    this.dom.modalSettingsSubTitle.textContent = i18n.get('settingsSpeedTest');
    this.dom.modalSettingsSubFooter.classList.add('hidden');
    this.dom.modalSettingsSubBody.innerHTML = `
      <div class="speedtest-panel">
        <div class="speedtest-gauge-value"><span id="speedtest-mbps-val">--</span><span class="speedtest-gauge-unit">Mbps</span></div>
        <div class="speedtest-progress-track"><div class="speedtest-progress-fill" id="speedtest-progress-fill"></div></div>
        <div class="speedtest-stats-grid">
          <div class="speedtest-stat-card">
            <span class="speedtest-stat-label">${this.escapeHtml(i18n.get('speedTestPingLabel'))}</span>
            <span class="speedtest-stat-val" id="speedtest-ping-val">--</span>
          </div>
          <div class="speedtest-stat-card">
            <span class="speedtest-stat-label">${this.escapeHtml(i18n.get('speedTestJitterLabel'))}</span>
            <span class="speedtest-stat-val" id="speedtest-jitter-val">--</span>
          </div>
          <div class="speedtest-stat-card">
            <span class="speedtest-stat-label">${this.escapeHtml(i18n.get('speedTestQualityLabel'))}</span>
            <span class="speedtest-stat-val" id="speedtest-quality-val">--</span>
          </div>
        </div>
        <button class="btn-amber" id="btn-run-speedtest">${this.escapeHtml(i18n.get('speedTestRun'))}</button>
        <div id="speedtest-output" style="font-size: 0.85rem; color: var(--text-secondary);">${this.escapeHtml(i18n.get('speedTestIdle'))}</div>
      </div>
    `;
    const runBtn = document.getElementById('btn-run-speedtest');
    const mbpsEl = document.getElementById('speedtest-mbps-val');
    const pingEl = document.getElementById('speedtest-ping-val');
    const jitterEl = document.getElementById('speedtest-jitter-val');
    const qualityEl = document.getElementById('speedtest-quality-val');
    const fillEl = document.getElementById('speedtest-progress-fill');
    const out = document.getElementById('speedtest-output');

    if (runBtn && out) {
      runBtn.onclick = async () => {
        runBtn.disabled = true;
        out.textContent = i18n.get('speedTestRunning');
        if (fillEl) fillEl.style.width = '8%';
        if (mbpsEl) mbpsEl.textContent = '--';
        if (pingEl) pingEl.textContent = '--';
        if (jitterEl) jitterEl.textContent = '--';
        if (qualityEl) qualityEl.textContent = '--';

        try {
          const result = await this.runFreeSpeedTest(({ phase, progressPct, mbps, pingMs, jitterMs }) => {
            if (fillEl && typeof progressPct === 'number') fillEl.style.width = `${progressPct}%`;
            if (pingEl && typeof pingMs === 'number') pingEl.textContent = `${pingMs} ms`;
            if (jitterEl && typeof jitterMs === 'number') jitterEl.textContent = `${jitterMs} ms`;
            if (mbpsEl && typeof mbps === 'number' && phase === 'download') mbpsEl.textContent = mbps.toFixed(1);
          });

          const mbpsFixed = result.mbps.toFixed(2);
          if (mbpsEl) mbpsEl.textContent = result.mbps.toFixed(1);
          if (pingEl) pingEl.textContent = `${result.pingMs} ms`;
          if (jitterEl) jitterEl.textContent = `${result.jitterMs} ms`;
          if (qualityEl) qualityEl.textContent = result.quality;
          if (fillEl) fillEl.style.width = '100%';
          out.innerHTML = `<strong style="color: var(--accent-green);">${this.escapeHtml(i18n.get('speedTestResult', { mbps: mbpsFixed, ms: result.pingMs }))}</strong>`;
          if (this.dom.tileSpeedtestSub) {
            this.dom.tileSpeedtestSub.textContent = `${result.mbps.toFixed(1)} Mbps • ${result.pingMs} ms`;
          }
          runBtn.textContent = i18n.get('speedTestRetry');
        } catch {
          if (fillEl) fillEl.style.width = '0%';
          out.innerHTML = `<span style="color: var(--error-red);">${this.escapeHtml(i18n.get('speedTestError'))}</span>`;
          runBtn.textContent = i18n.get('speedTestRetry');
        } finally {
          runBtn.disabled = false;
        }
      };
    }
    this.openModal(this.dom.modalSettingsSub);
  }

  async runFreeSpeedTest(onProgress = null) {
    const timedFetch = async (url, timeoutMs = 9000) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        return await fetch(url, { cache: 'no-store', signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
    };

    const pingEndpoints = [
      () => `https://speed.cloudflare.com/__down?bytes=0&cb=${Date.now()}_${Math.random()}`,
      () => `https://cdn.jsdelivr.net/npm/hls.js@1.5.17/package.json?cb=${Date.now()}_${Math.random()}`
    ];

    const pings = [];
    for (const makeUrl of pingEndpoints) {
      try {
        await timedFetch(makeUrl(), 5000); // Warm-up TLS/DNS
        for (let i = 0; i < 3; i++) {
          const t0 = performance.now();
          const r = await timedFetch(makeUrl(), 5000);
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          pings.push(Math.max(1, Math.round(performance.now() - t0)));
        }
        break;
      } catch {
        pings.length = 0;
      }
    }

    if (pings.length === 0) throw new Error('Ping unreachable');
    const sortedPings = [...pings].sort((a, b) => a - b);
    const pingMs = sortedPings[Math.floor(sortedPings.length / 2)];
    let jitterSum = 0;
    for (let i = 1; i < pings.length; i++) jitterSum += Math.abs(pings[i] - pings[i - 1]);
    const jitterMs = pings.length > 1 ? Math.round(jitterSum / (pings.length - 1)) : 0;
    onProgress?.({ phase: 'ping', progressPct: 28, pingMs, jitterMs });

    const downloadEndpoints = [
      () => `https://speed.cloudflare.com/__down?bytes=5000000&cb=${Date.now()}`,
      () => `https://speed.cloudflare.com/__down?bytes=2000000&cb=${Date.now()}`,
      () => `https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js?cb=${Date.now()}`,
      () => `https://cdnjs.cloudflare.com/ajax/libs/hls.js/1.5.17/hls.min.js?cb=${Date.now()}`
    ];

    let totalBytes = 0;
    let elapsedSec = 0;
    for (const makeUrl of downloadEndpoints) {
      const controller = new AbortController();
      const maxTimeTimer = setTimeout(() => controller.abort(), 8000);
      const dlStart = performance.now();
      let received = 0;
      try {
        const res = await fetch(makeUrl(), { cache: 'no-store', signal: controller.signal });
        if (!res.ok) {
          clearTimeout(maxTimeTimer);
          continue;
        }
        const totalExpected = parseInt(res.headers.get('content-length') || '0', 10) || 5000000;
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            received += value ? value.byteLength : 0;
            const dt = Math.max(0.05, (performance.now() - dlStart) / 1000);
            const liveMbps = (received * 8) / dt / 1_000_000;
            const pct = Math.min(95, 28 + Math.round((received / totalExpected) * 67));
            onProgress?.({ phase: 'download', progressPct: pct, mbps: liveMbps, pingMs, jitterMs });
          }
        } else {
          const buf = await res.arrayBuffer();
          received = buf.byteLength;
        }
        clearTimeout(maxTimeTimer);
        elapsedSec = Math.max(0.05, (performance.now() - dlStart) / 1000);
        if (received > 0) {
          totalBytes = received;
          break;
        }
      } catch {
        clearTimeout(maxTimeTimer);
        elapsedSec = Math.max(0.05, (performance.now() - dlStart) / 1000);
        if (received > 65536) {
          totalBytes = received;
          break;
        }
      }
    }

    if (totalBytes <= 0) throw new Error('Download unreachable');
    const mbps = (totalBytes * 8) / elapsedSec / 1_000_000;
    const quality = mbps >= 35 ? '4K UHD' : (mbps >= 15 ? 'Full HD' : (mbps >= 6 ? 'HD' : 'SD'));
    return { mbps, pingMs, jitterMs, quality };
  }

  // =====================================================
  // SCREEN 8: SETTINGS | EPG SUBSCREEN
  // =====================================================
  renderEpgSubscreen() {
    const cfg = storage.getSettings();
    const shift = Number(cfg.epgTimeshift) || 0;
    this.epg.setTimeshift(shift);
    if (this.dom.inputEpgTimeshift) this.dom.inputEpgTimeshift.value = String(shift);
    if (this.dom.epgTimeshiftValue) this.dom.epgTimeshiftValue.textContent = `${shift >= 0 ? '+' : ''}${shift}h`;
    this.renderEpgSources();
    if (!this.dom.epgPanelTimeline?.classList.contains('hidden')) {
      this.renderEpgTimeline();
    }
  }

  switchEpgTab(tabName) {
    this.dom.epgRailBtns.forEach(b => b.classList.toggle('active', b.getAttribute('data-epg-tab') === tabName));
    if (this.dom.epgPanelSources) this.dom.epgPanelSources.classList.toggle('hidden', tabName !== 'sources');
    if (this.dom.epgPanelTimeline) this.dom.epgPanelTimeline.classList.toggle('hidden', tabName !== 'timeline');
    if (this.dom.epgPanelTimeshift) this.dom.epgPanelTimeshift.classList.toggle('hidden', tabName !== 'timeshift');
    if (tabName === 'timeline') this.renderEpgTimeline();
  }

  getResolvedEpgSources(profileId = null) {
    const targetId = profileId || storage.getActiveProfileId() || 'default';
    const prof = (storage.getProfiles?.() || []).find(p => p.id === targetId) || storage.getActiveProfile?.() || null;
    const rawSources = storage.getEpgSources(targetId);
    const useEmbedded = prof?.useEmbeddedEpg !== false;
    const embeddedUrl = String(prof?.embeddedEpgUrl || (useEmbedded ? (this.playlist?.epgUrl || '') : '') || '').trim();
    const profileEpgUrl = String(prof?.epgUrl || prof?.externalEpgUrl || '').trim();
    const sources = (Array.isArray(rawSources) ? rawSources : [])
      .filter(s => s && typeof s.url === 'string' && s.url.trim())
      .map(s => ({
        url: s.url.trim(),
        enabled: s.enabled !== false,
        status: s.status || 'pending',
        channels: Number(s.channels) || 0,
        isEmbedded: Boolean(s.isEmbedded || (embeddedUrl && s.url.trim() === embeddedUrl))
      }));

    if (sources.length === 0 && profileEpgUrl && !(embeddedUrl && profileEpgUrl === embeddedUrl && !useEmbedded)) {
      sources.push({
        url: profileEpgUrl,
        enabled: true,
        status: this.epg.channels.size > 0 ? 'active' : 'pending',
        channels: this.epg.channels.size || 0,
        isEmbedded: Boolean(embeddedUrl && profileEpgUrl === embeddedUrl)
      });
      storage.saveEpgSources(sources, targetId);
    } else if (useEmbedded && embeddedUrl && !sources.some(s => s.url === embeddedUrl)) {
      const embeddedEntry = {
        url: embeddedUrl,
        enabled: true,
        status: this.epg.channels.size > 0 && sources.length === 0 ? 'active' : 'pending',
        channels: sources.length === 0 ? this.epg.channels.size : 0,
        isEmbedded: true
      };
      if (sources.length === 0) {
        sources.unshift(embeddedEntry);
      } else {
        sources.push(embeddedEntry);
      }
      storage.saveEpgSources(sources, targetId);
    }
    return sources;
  }

  async moveEpgSource(index, delta) {
    const profId = storage.getActiveProfileId() || 'default';
    const sources = this.getResolvedEpgSources(profId);
    const targetIndex = index + delta;
    if (index < 0 || index >= sources.length || targetIndex < 0 || targetIndex >= sources.length) return false;
    const tmp = sources[index];
    sources[index] = sources[targetIndex];
    sources[targetIndex] = tmp;
    storage.saveEpgSources(sources, profId);
    this._epgRankingDirty = true;
    this.renderEpgSources();
    const focusAttr = delta < 0 ? 'data-epg-move-up' : 'data-epg-move-down';
    const altAttr = delta < 0 ? 'data-epg-move-down' : 'data-epg-move-up';
    const nextBtn = this.dom.epgSourcesList?.querySelector?.(`[${focusAttr}="${targetIndex}"]:not([disabled])`)
      || this.dom.epgSourcesList?.querySelector?.(`[${altAttr}="${targetIndex}"]:not([disabled])`)
      || this.dom.epgSourcesList?.querySelector?.(`[data-epg-remove="${targetIndex}"]`);
    nextBtn?.focus?.();
    return true;
  }

  async toggleEpgSourceAt(index, enabled) {
    const profId = storage.getActiveProfileId() || 'default';
    const prof = (storage.getProfiles?.() || []).find(p => p.id === profId) || storage.getActiveProfile?.() || null;
    const list = this.getResolvedEpgSources(profId);
    const item = list[index];
    if (!item) return;

    const isOn = Boolean(enabled);
    item.enabled = isOn;
    item.status = isOn ? 'pending' : 'disabled';
    if (!isOn) item.channels = 0;
    storage.saveEpgSources(list, profId);

    if (prof && (item.isEmbedded || (prof.embeddedEpgUrl && item.url === prof.embeddedEpgUrl) || (prof.epgUrl && item.url === prof.epgUrl))) {
      prof.useEmbeddedEpg = isOn;
      storage.saveProfile(prof);
    }

    await this.refreshAllEpgSources({ profileId: profId });
  }

  async removeEpgSourceAt(index) {
    const profId = storage.getActiveProfileId() || 'default';
    const prof = (storage.getProfiles?.() || []).find(p => p.id === profId) || storage.getActiveProfile?.() || null;
    const list = this.getResolvedEpgSources(profId);
    const removed = list[index];
    if (!removed) return;

    list.splice(index, 1);
    storage.saveEpgSources(list, profId);

    // Clear embedded/profile primary URL and disable embedded auto-reload so getResolvedEpgSources() never re-adds it
    if (prof && (removed.isEmbedded || prof.embeddedEpgUrl === removed.url || prof.epgUrl === removed.url || prof.externalEpgUrl === removed.url)) {
      if (removed.isEmbedded || prof.embeddedEpgUrl === removed.url || prof.epgUrl === removed.url) {
        prof.useEmbeddedEpg = false;
      }
      if (prof.epgUrl === removed.url) prof.epgUrl = '';
      if (prof.externalEpgUrl === removed.url) prof.externalEpgUrl = '';
      storage.saveProfile(prof);
    }
    if (this.playlist && this.playlist.epgUrl === removed.url) {
      this.playlist.epgUrl = '';
      if (this.playlist.items?.length > 0) {
        await storage.savePlaylist(this.playlist, profId);
      }
    }

    if (list.length === 0 || list.every(s => s.enabled === false)) {
      this.epg.parse('');
      await storage.saveEpg('', profId);
      this.updateCurrentEpgDisplay();
      this.renderHomeHub();
      this.renderEpgTimeline();
      this.renderEpgSources();
    } else {
      await this.refreshAllEpgSources({ profileId: profId });
    }

    const fallbackIdx = Math.min(index, Math.max(0, list.length - 1));
    const focusEl = this.dom.epgSourcesList?.querySelector?.(`[data-epg-remove="${fallbackIdx}"]`)
      || this.dom.inputEpgSourceUrl;
    focusEl?.focus?.();
  }

  renderEpgSources() {
    if (!this.dom.epgSourcesList) return;
    const sources = this.getResolvedEpgSources();
    if (sources.length === 0) {
      this.dom.epgSourcesList.innerHTML = `<p class="help-text">${this.escapeHtml(i18n.get('epgNoData'))}</p>`;
      return;
    }
    this.dom.epgSourcesList.innerHTML = sources.map((s, idx) => {
      const isEnabled = s.enabled !== false;
      const effStatus = !isEnabled ? 'disabled' : (s.status || 'pending');
      let statusText = i18n.get('epgStatusPending');
      let statusColor = 'var(--text-secondary)';
      let rowClass = '';
      if (effStatus === 'active' || effStatus === 'loaded') {
        statusText = `${i18n.get('epgStatusActive')} (${i18n.get('epgChannelsFound', { count: s.channels || 0 })})`;
        statusColor = 'var(--accent-green)';
        rowClass = 'is-active';
      } else if (effStatus === 'standby') {
        statusText = i18n.get('epgStatusStandby');
        statusColor = 'var(--text-secondary)';
      } else if (effStatus === 'disabled') {
        statusText = i18n.get('epgStatusDisabled');
        statusColor = 'var(--text-secondary)';
        rowClass = 'is-disabled';
      } else if (effStatus === 'failed') {
        statusText = i18n.get('epgStatusFailed');
        statusColor = 'var(--error-red)';
      }
      const embeddedBadge = s.isEmbedded
        ? `<span class="epg-embedded-badge">${this.escapeHtml(i18n.get('epgBadgeEmbedded'))}</span>`
        : '';
      return `
        <div class="epg-source-row ${rowClass}" data-epg-index="${idx}">
          <span class="epg-rank-badge">#${idx + 1}</span>
          <label class="checkbox-label epg-source-toggle">
            <input type="checkbox" data-epg-toggle="${idx}" ${isEnabled ? 'checked' : ''} />
            <span class="epg-source-url">${this.escapeHtml(s.url)}</span>
            ${embeddedBadge}
          </label>
          <span class="epg-source-meta" style="color: ${statusColor};">${this.escapeHtml(statusText)}</span>
          <div class="epg-source-actions">
            <button type="button" class="btn-secondary" data-epg-move-up="${idx}" ${idx === 0 ? 'disabled' : ''} aria-label="${this.escapeHtml(i18n.get('epgMoveUp'))}" title="${this.escapeHtml(i18n.get('epgMoveUp'))}">▲</button>
            <button type="button" class="btn-secondary" data-epg-move-down="${idx}" ${idx === sources.length - 1 ? 'disabled' : ''} aria-label="${this.escapeHtml(i18n.get('epgMoveDown'))}" title="${this.escapeHtml(i18n.get('epgMoveDown'))}">▼</button>
            <button type="button" class="btn-secondary" data-epg-remove="${idx}" style="color: var(--error-red);" aria-label="${this.escapeHtml(i18n.get('epgRemoveSource'))}" title="${this.escapeHtml(i18n.get('epgRemoveSource'))}">✕</button>
          </div>
        </div>
      `;
    }).join('');

    this.dom.epgSourcesList.querySelectorAll('[data-epg-toggle]').forEach(chk => {
      chk.addEventListener('change', async () => {
        const i = parseInt(chk.getAttribute('data-epg-toggle'), 10);
        await this.toggleEpgSourceAt(i, chk.checked);
      });
    });
    this.dom.epgSourcesList.querySelectorAll('[data-epg-move-up]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const i = parseInt(btn.getAttribute('data-epg-move-up'), 10);
        await this.moveEpgSource(i, -1);
      });
    });
    this.dom.epgSourcesList.querySelectorAll('[data-epg-move-down]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const i = parseInt(btn.getAttribute('data-epg-move-down'), 10);
        await this.moveEpgSource(i, 1);
      });
    });
    this.dom.epgSourcesList.querySelectorAll('[data-epg-remove]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const i = parseInt(btn.getAttribute('data-epg-remove'), 10);
        await this.removeEpgSourceAt(i);
      });
    });
  }

  handleAddEpgSource() {
    const url = this.dom.inputEpgSourceUrl?.value.trim();
    if (!url) return;
    const profId = storage.getActiveProfileId() || 'default';
    const sources = this.getResolvedEpgSources(profId);
    if (!sources.some(s => s.url === url)) {
      sources.push({ url, enabled: true, status: 'pending', channels: 0, isEmbedded: false });
      storage.saveEpgSources(sources, profId);
      this._epgRankingDirty = true;
    }
    if (this.dom.inputEpgSourceUrl) this.dom.inputEpgSourceUrl.value = '';
    this.renderEpgSources();
  }

  _refreshVisibleSidebarLiveEpg() {
    if (this.activeScreen !== 'browse' || this.sidebarDrillMode !== 'items' || this._isSeriesGroupingActive?.()) return;
    const container = this.dom?.sidebarCategoryList;
    if (!container || typeof container.querySelectorAll !== 'function') return;
    const rows = container.querySelectorAll('.sidebar-item-row[data-item-type="live"]');
    if (!rows || rows.length === 0) return;

    const itemById = new Map();
    const list = Array.isArray(this.currentFilteredItems) ? this.currentFilteredItems : [];
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      if (it && it.type === ItemType.LIVE) {
        itemById.set(String(it.id), it);
      }
    }

    rows.forEach(row => {
      const item = itemById.get(String(row.getAttribute('data-id')));
      if (!item) return;
      const subEl = row.querySelector?.('.sidebar-item-sub');
      if (!subEl) return;
      const curProg = this.epg.getCurrentProgram(item.tvgId, item.name);
      subEl.textContent = curProg?.title || item.group || '';
    });
  }

  _applyEpgUpdateToUi() {
    this._lastExtendedEpgSig = '';
    this.updateCurrentEpgDisplay?.();
    if (this.dom?.homeEpgSub) {
      this.dom.homeEpgSub.textContent = this._formatEpgSub();
    }
    this._refreshVisibleSidebarLiveEpg();
    if (this.activeScreen === 'epg') {
      this.renderEpgSources?.();
      this.renderEpgTimeline?.();
    }
  }

  async refreshAllEpgSources(opts = null) {
    const background = Boolean(opts?.background);
    const profId = opts?.profileId || storage.getActiveProfileId() || 'default';
    if (!this._epgRefreshPromises) this._epgRefreshPromises = new Map();
    const inFlight = this._epgRefreshPromises.get(profId);
    if (inFlight && background) return inFlight;

    const task = (async () => {
      const sources = this.getResolvedEpgSources(profId);
      const isActiveProfile = profId === (storage.getActiveProfileId() || 'default');
      let loadedFirst = false;

      for (const src of sources) {
        if (src.enabled === false) {
          src.status = 'disabled';
          src.channels = 0;
          continue;
        }
        if (loadedFirst) {
          src.status = 'standby';
          src.channels = 0;
          continue;
        }
        try {
          const xml = await fetchRemoteText(src.url);
          if (xml && xml.includes('<tv')) {
            const tempParser = new EPGParser();
            tempParser.parse(xml);
            if (tempParser.channels.size > 0) {
              src.status = 'active';
              src.channels = tempParser.channels.size;
              loadedFirst = true;
              await storage.saveEpg(xml, profId);
              if (isActiveProfile) {
                this.epg.parse(xml);
                this._loadedEpgProfileId = profId;
                this._loadedEpgUpdatedAt = Date.now();
              }
            } else {
              src.status = 'failed';
              src.channels = 0;
            }
          } else {
            src.status = 'failed';
            src.channels = 0;
          }
        } catch {
          src.status = 'failed';
          src.channels = 0;
        }
      }

      this._epgRankingDirty = false;
      storage.saveEpgSources(sources, profId);

      if (loadedFirst) {
        if (isActiveProfile) {
          this._lastExtendedEpgSig = '';
          if (typeof this._applyEpgUpdateToUi === 'function') this._applyEpgUpdateToUi();
          else this.updateCurrentEpgDisplay();
          if (!background) {
            this.addAppNotification('success', i18n.get('notifEpgLoaded'), i18n.get('epgChannelsFound', { count: this.epg.channels.size }));
          }
        }
      } else {
        const hasEnabledSources = sources.some(s => s.enabled !== false);
        const hasUsableEpg = isActiveProfile && this._loadedEpgProfileId === profId && (
          typeof this.epg.hasActiveOrUpcomingPrograms === 'function'
            ? this.epg.hasActiveOrUpcomingPrograms()
            : this.epg.programmes.size > 0
        );
        if (!hasEnabledSources || !hasUsableEpg) {
          await storage.saveEpg('', profId);
          if (isActiveProfile) {
            this.epg.parse('');
            this._lastExtendedEpgSig = '';
            if (typeof this._applyEpgUpdateToUi === 'function') this._applyEpgUpdateToUi();
            else this.updateCurrentEpgDisplay();
          }
        }
        if (isActiveProfile && !background && hasEnabledSources) {
          this.addAppNotification('error', i18n.get('notifEpgFailed'), '');
        }
      }
      this.renderEpgSources();
      this.renderEpgTimeline();
    })();

    this._epgRefreshPromises.set(profId, task);
    task.finally(() => {
      if (this._epgRefreshPromises.get(profId) === task) {
        this._epgRefreshPromises.delete(profId);
      }
    });
    return task;
  }

  _collectLiveEpgRows(query = '', upcomingLimit = 24) {
    const q = (query || '').trim().toLowerCase();
    const withEpg = [];
    const withoutEpg = [];

    for (let i = 0; i < this.playlist.items.length; i++) {
      const ch = this.playlist.items[i];
      if (ch.type !== ItemType.LIVE) continue;

      const cur = this.epg.getCurrentProgram(ch.tvgId, ch.name);
      const upcoming = this.epg.getUpcomingPrograms(ch.tvgId, ch.name, upcomingLimit);
      const hasEpg = Boolean(cur || upcoming.length > 0);

      if (q) {
        const nameMatch = (ch.name || '').toLowerCase().includes(q) || (ch.group || '').toLowerCase().includes(q);
        const progMatch = (cur && (cur.title || '').toLowerCase().includes(q)) ||
          upcoming.some(p => (p.title || '').toLowerCase().includes(q));
        if (!nameMatch && !progMatch) continue;
      }

      const entry = { ch, cur, upcoming };
      if (hasEpg) withEpg.push(entry);
      else withoutEpg.push(entry);
    }

    return [...withEpg, ...withoutEpg];
  }

  _registerEpgDetail(detail, scope = 'default') {
    if (!this._epgDetailLookup) this._epgDetailLookup = new Map();
    if (!this._epgDetailSeq) this._epgDetailSeq = 0;
    const key = `${scope}_epg_d_${++this._epgDetailSeq}`;
    this._epgDetailLookup.set(key, detail);
    return key;
  }

  _clearEpgDetailsForScope(scope = 'default') {
    if (!this._epgDetailLookup) {
      this._epgDetailLookup = new Map();
      return;
    }
    const prefix = `${scope}_epg_d_`;
    for (const k of this._epgDetailLookup.keys()) {
      if (k.startsWith(prefix)) this._epgDetailLookup.delete(k);
    }
  }

  openEpgProgramModal(detail) {
    if (!detail || !this.dom?.modalEpgProgram) return;
    if (this.dom.epgProgramModalChannel) {
      this.dom.epgProgramModalChannel.textContent = detail.channelName || '';
    }
    if (this.dom.epgProgramModalTitle) {
      this.dom.epgProgramModalTitle.textContent = detail.title || '';
    }
    if (this.dom.epgProgramModalMeta) {
      const pills = [];
      if (detail.isNow) {
        pills.push(`<span class="epg-program-meta-pill is-live"><span class="epg-ext-live-dot" aria-hidden="true"></span>${this.escapeHtml(i18n.get('epgTimelineNow'))}</span>`);
      }
      if (detail.startStr || detail.stopStr) {
        const range = `${detail.dateLabel || ''}${detail.startStr || ''}${detail.stopStr ? ` - ${detail.stopStr}` : ''}`;
        pills.push(`<span class="epg-program-meta-pill">${this.escapeHtml(range)}</span>`);
      }
      if (Number.isFinite(detail.totalMin) && detail.totalMin > 0) {
        let durText = `${this.escapeHtml(i18n.get('epgProgramDurationLabel'))}: ${this.escapeHtml(this._formatDurationCompact(detail.totalMin))}`;
        if (detail.isNow && Number.isFinite(detail.remMin)) {
          durText += ` • ${detail.remMin} min ${this.escapeHtml(i18n.get('epgTimeRemaining'))}`;
        }
        pills.push(`<span class="epg-program-meta-pill">${durText}</span>`);
      }
      if (detail.isPast) {
        pills.push(`<span class="epg-program-meta-pill is-past">${this.escapeHtml(i18n.get('epgEnded'))}</span>`);
      }
      this.dom.epgProgramModalMeta.innerHTML = pills.join('');
    }
    if (this.dom.epgProgramModalProgress) {
      const pct = Math.min(100, Math.max(0, Number(detail.pct) || 0));
      this.dom.epgProgramModalProgress.classList.toggle('hidden', !detail.isNow);
      if (this.dom.epgProgramModalProgressFill) {
        this.dom.epgProgramModalProgressFill.style.width = `${pct}%`;
      }
    }
    if (this.dom.epgProgramModalDesc) {
      this.dom.epgProgramModalDesc.textContent = detail.desc || i18n.get('epgProgramNoSynopsis');
    }
    this.openModal(this.dom.modalEpgProgram);
    if (this.dom.btnCloseEpgProgram) {
      this.dom.btnCloseEpgProgram.focus({ preventScroll: true });
    }
  }

  _buildLiveEpgChannelRowsHtml(entries, playAttrName = 'data-play-id', playingId = null) {
    const scope = playAttrName === 'data-browse-epg-play-id' ? 'browse' : 'timeline';
    this._clearEpgDetailsForScope(scope);
    const viewDetailsTitle = this.escapeHtml(i18n.get('epgProgramViewDetails'));
    const nowMs = Date.now();
    const toProgDetail = (p, chName, isNow) => {
      const startMs = p.start instanceof Date ? p.start.getTime() : NaN;
      const stopMs = p.stop instanceof Date ? p.stop.getTime() : NaN;
      const validRange = Number.isFinite(startMs) && Number.isFinite(stopMs) && stopMs > startMs;
      const totalMin = validRange ? Math.max(1, Math.round((stopMs - startMs) / 60000)) : 0;
      const remMin = isNow && validRange ? Math.max(0, Math.round((stopMs - nowMs) / 60000)) : 0;
      const pct = isNow && validRange ? Math.min(100, Math.max(0, Math.round(((nowMs - startMs) / (stopMs - startMs)) * 100))) : 0;
      return {
        title: p.title,
        desc: p.desc || '',
        channelName: chName || '',
        startStr: p.formattedStart || '',
        stopStr: p.formattedStop || '',
        dateLabel: '',
        totalMin,
        remMin,
        isNow,
        isPast: false,
        pct
      };
    };
    return entries.map(({ ch, cur, upcoming }) => {
      const chips = [];
      if (cur) {
        const key = this._registerEpgDetail(toProgDetail(cur, ch.name, true), scope);
        chips.push(`
          <div class="epg-prog-chip is-now" tabindex="0" role="button" data-epg-detail-key="${key}" title="${viewDetailsTitle}">
            <div class="epg-prog-chip-time">${this.escapeHtml(i18n.get('epgTimelineNow'))} • ${cur.formattedStart} - ${cur.formattedStop}</div>
            <div class="epg-prog-chip-title">${this.escapeHtml(cur.title)}</div>
            ${cur.desc ? `<div class="epg-prog-chip-desc">${this.escapeHtml(cur.desc)}</div>` : ''}
          </div>
        `);
      }
      upcoming.forEach(p => {
        const key = this._registerEpgDetail(toProgDetail(p, ch.name, false), scope);
        chips.push(`
          <div class="epg-prog-chip" tabindex="0" role="button" data-epg-detail-key="${key}" title="${viewDetailsTitle}">
            <div class="epg-prog-chip-time">${p.formattedStart} - ${p.formattedStop}</div>
            <div class="epg-prog-chip-title">${this.escapeHtml(p.title)}</div>
            ${p.desc ? `<div class="epg-prog-chip-desc">${this.escapeHtml(p.desc)}</div>` : ''}
          </div>
        `);
      });

      const isPlaying = playingId && String(ch.id) === String(playingId);
      const chLogo = this._getCachedPoster(ch, false) || M3UParser.normalizeLogoUrl(ch.logo) || 'assets/logo.svg';
      return `
        <div class="epg-timeline-channel-row ${isPlaying ? 'is-playing' : ''}">
          <div class="epg-timeline-ch-info" ${playAttrName}="${this.escapeHtml(ch.id)}" tabindex="0" role="button">
            <img data-thumb-id="${this.escapeHtml(ch.id)}" src="${chLogo}" alt="" loading="lazy" referrerpolicy="no-referrer" />
            <span class="epg-timeline-ch-name">${this.escapeHtml(ch.name)}</span>
          </div>
          <div class="epg-timeline-progs">
            ${chips.length > 0 ? chips.join('') : `<span class="help-text" style="align-self: center;">${this.escapeHtml(i18n.get('epgNoData'))}</span>`}
          </div>
        </div>
      `;
    }).join('');
  }

  renderEpgTimeline() {
    if (!this.dom.epgTimelineContainer) return;
    if (this.dom.epgPanelTimeline?.classList.contains('hidden')) return;

    const ordered = this._collectLiveEpgRows(this.dom.inputEpgTimelineSearch?.value || '', 24);
    const total = ordered.length;
    const limit = Math.max(60, this.epgTimelineLimit || 60);
    const visible = ordered.slice(0, limit);

    if (this.dom.epgTimelineStats) {
      this.dom.epgTimelineStats.textContent = i18n.get('epgChannelsFound', { count: `${visible.length}/${total}` });
    }

    if (visible.length === 0) {
      this.dom.epgTimelineContainer.innerHTML = `<p class="help-text">${this.escapeHtml(i18n.get('epgNoData'))}</p>`;
      this.dom.epgTimelineLoadMoreWrap?.classList.add('hidden');
      return;
    }

    const activePlayId = document.activeElement?.getAttribute?.('data-play-id');
    this.dom.epgTimelineContainer.innerHTML = this._buildLiveEpgChannelRowsHtml(visible, 'data-play-id');

    if (this.dom.epgTimelineLoadMoreWrap && this.dom.btnEpgTimelineLoadMore) {
      this.dom.epgTimelineLoadMoreWrap.classList.add('hidden');
      this.dom.epgTimelineLoadMoreWrap.dataset.hasMore = visible.length < total ? 'true' : 'false';
      if (visible.length < total) {
        this.dom.btnEpgTimelineLoadMore.textContent = i18n.get('btnLoadMore', { shown: visible.length, total });
      }
    }

    this.dom.epgTimelineContainer.querySelectorAll('[data-play-id]').forEach(el => {
      const playEntry = () => {
        const item = this.playlist.items.find(x => x.id === el.getAttribute('data-play-id'));
        if (item) {
          this.openBrowseView(ItemType.LIVE, item.group || 'all', true);
          this.playChannel(item);
        }
      };
      el.addEventListener('click', playEntry);
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          playEntry();
        }
      });
    });
    if (activePlayId) {
      const escaped = activePlayId.replace(/["\\]/g, '\\$&');
      const refocused = this.dom.epgTimelineContainer.querySelector(`[data-play-id="${escaped}"]`);
      if (refocused) refocused.focus({ preventScroll: true });
    }
  }

  applyEpgTimeshift(hours) {
    const h = Math.max(-12, Math.min(12, Number(hours) || 0));
    this.epg.setTimeshift(h);
    storage.saveSettings({ epgTimeshift: h });
    if (this.dom.inputEpgTimeshift) this.dom.inputEpgTimeshift.value = String(h);
    if (this.dom.epgTimeshiftValue) this.dom.epgTimeshiftValue.textContent = `${h >= 0 ? '+' : ''}${h}h`;
    this.updateCurrentEpgDisplay();
    this.renderEpgTimeline();
  }

  // =====================================================
  // SCREEN 6: MULTI-SCREEN
  // =====================================================
  _buildMultiScreenSlotInnerHtml(i, item) {
    if (!item) {
      return `
        <button class="multiscreen-slot-empty" data-ms-pick="${i}">
          <span class="multiscreen-slot-plus">+</span>
          <span>${this.escapeHtml(i18n.get('multiScreenSelectSlot'))}</span>
        </button>
      `;
    }
    return `
      <div class="multiscreen-slot-stage" id="ms-stage-${i}">
        <video id="ms-video-${i}" playsinline autoplay ${i !== this.activeMultiSlot ? 'muted' : ''}></video>
        <div class="multiscreen-slot-status" id="ms-status-${i}">${this.escapeHtml(i18n.get('playerLoading'))}</div>
      </div>
      <div class="multiscreen-slot-hud">
        <span class="multiscreen-slot-title">${this.escapeHtml(item.name)}</span>
        <div class="multiscreen-slot-actions">
          <button class="btn-icon" data-ms-audio="${i}" title="Audio">${i === this.activeMultiSlot ? '🔊' : '🔇'}</button>
          <button class="btn-icon" data-ms-retry="${i}" title="${this.escapeHtml(i18n.get('playerRetry'))}">↻</button>
          <button class="btn-icon" data-ms-pick="${i}" title="${this.escapeHtml(i18n.get('multiScreenSelectSlot'))}">⇄</button>
          <button class="btn-icon" data-ms-clear="${i}" title="${this.escapeHtml(i18n.get('notificationsClear'))}">✕</button>
        </div>
      </div>
    `;
  }

  _bindMultiScreenSlotEvents(slotEl) {
    if (!slotEl) return;
    slotEl.querySelectorAll('[data-ms-pick]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.pendingSlotIndex = parseInt(btn.getAttribute('data-ms-pick'), 10);
        this.openSlotPickerModal();
      });
    });
    slotEl.querySelectorAll('[data-ms-audio]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.getAttribute('data-ms-audio'), 10);
        this.selectMultiScreenAudioSlot(idx);
      });
    });
    slotEl.querySelectorAll('[data-ms-retry]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.getAttribute('data-ms-retry'), 10);
        this.renderMultiScreenSlot(idx, true);
        setTimeout(() => {
          this.dom.multiscreenGrid?.querySelector(`[data-ms-retry="${idx}"]`)?.focus();
        }, 20);
      });
    });
    slotEl.querySelectorAll('[data-ms-clear]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.getAttribute('data-ms-clear'), 10);
        this.multiScreenSlots[idx] = null;
        this.multiScreen.clearSlot(idx);
        this.renderMultiScreenSlot(idx, true);
        setTimeout(() => {
          this.dom.multiscreenGrid?.querySelector(`.multiscreen-slot[data-slot-index="${idx}"] .multiscreen-slot-empty`)?.focus();
        }, 20);
      });
    });
  }

  selectMultiScreenAudioSlot(slotIndex) {
    this.activeMultiSlot = slotIndex;
    this.multiScreen.setAudioSlot(slotIndex);
    if (!this.dom.multiscreenGrid) return;
    this.dom.multiscreenGrid.querySelectorAll('.multiscreen-slot').forEach(slotEl => {
      const idx = parseInt(slotEl.getAttribute('data-slot-index'), 10);
      slotEl.classList.toggle('slot-active', idx === slotIndex);
      const audioBtn = slotEl.querySelector('[data-ms-audio]');
      if (audioBtn) audioBtn.textContent = idx === slotIndex ? '🔊' : '🔇';
    });
  }

  handleMultiScreenSlotState(slotIndex, state, detail = null) {
    const statusEl = document.getElementById(`ms-status-${slotIndex}`);
    if (!statusEl) return;
    if (state === 'playing' || state === 'idle') {
      statusEl.classList.add('hidden');
      statusEl.classList.remove('is-error');
      statusEl.textContent = '';
    } else if (state === 'loading') {
      statusEl.textContent = i18n.get('playerLoading');
      statusEl.classList.remove('hidden', 'is-error');
    } else if (state === 'error') {
      const code = detail?.details ? ` (${detail.details})` : '';
      statusEl.textContent = `${i18n.get('playerErrorPlayback')}${code}`;
      statusEl.classList.add('is-error');
      statusEl.classList.remove('hidden');
    }
  }

  renderMultiScreenSlot(slotIndex, attach = true) {
    if (!this.dom.multiscreenGrid) return;
    const slotEl = this.dom.multiscreenGrid.querySelector(`.multiscreen-slot[data-slot-index="${slotIndex}"]`);
    if (!slotEl) return;

    const item = this.multiScreenSlots[slotIndex];
    slotEl.classList.toggle('slot-active', slotIndex === this.activeMultiSlot);
    slotEl.innerHTML = this._buildMultiScreenSlotInnerHtml(slotIndex, item);
    this._bindMultiScreenSlotEvents(slotEl);

    if (attach) {
      if (item) {
        const cfg = storage.getSettings();
        const vid = document.getElementById(`ms-video-${slotIndex}`);
        const stage = document.getElementById(`ms-stage-${slotIndex}`);
        if (vid) {
          this.multiScreen.attachSlot(slotIndex, vid, item, cfg.corsProxy, cfg.streamMode, cfg.playerEngine || 'hls', stage);
        }
      } else {
        this.multiScreen.clearSlot(slotIndex);
      }
      this.multiScreen.reportLayout();
    }
  }

  openMultiScreenView(forceRebuild = false) {
    if (this.currentPlayingItem) {
      this.stopPlayback();
    }

    this.navigateToScreen('multiscreen');
    const slotCount = (this.multiScreenLayout === '2x2' || this.multiScreenLayout === '1-3') ? 4
      : (this.multiScreenLayout === '1-2' || this.multiScreenLayout === '2-1') ? 3 : 2;

    if (this.dom.multiscreenNativeNote) {
      const showNote = Boolean(window.androidBridge);
      this.dom.multiscreenNativeNote.classList.toggle('hidden', !showNote);
    }

    if (!this.dom.multiscreenGrid) return;
    const sig = `${this.multiScreenLayout}:${slotCount}`;
    const existingCount = this.dom.multiscreenGrid.querySelectorAll('.multiscreen-slot').length;
    if (!forceRebuild && this._activeMsRenderSig === sig && existingCount === slotCount) {
      this.selectMultiScreenAudioSlot(this.activeMultiSlot);
      this.multiScreen.reportLayout();
      return;
    }

    this.multiScreen.clearAll();
    this._activeMsRenderSig = sig;
    this.dom.multiscreenGrid.className = `multiscreen-grid layout-${this.multiScreenLayout}`;

    let html = '';
    for (let i = 0; i < slotCount; i++) {
      const item = this.multiScreenSlots[i];
      const activeClass = i === this.activeMultiSlot ? 'slot-active' : '';
      html += `<div class="multiscreen-slot ${activeClass}" data-slot-index="${i}">${this._buildMultiScreenSlotInnerHtml(i, item)}</div>`;
    }
    this.dom.multiscreenGrid.innerHTML = html;

    this.dom.multiscreenGrid.querySelectorAll('.multiscreen-slot').forEach(slotEl => {
      this._bindMultiScreenSlotEvents(slotEl);
    });

    const cfg = storage.getSettings();
    for (let i = 0; i < slotCount; i++) {
      const item = this.multiScreenSlots[i];
      const vid = document.getElementById(`ms-video-${i}`);
      const stage = document.getElementById(`ms-stage-${i}`);
      if (item && vid) {
        this.multiScreen.attachSlot(i, vid, item, cfg.corsProxy, cfg.streamMode, cfg.playerEngine || 'hls', stage);
      }
    }

    if (this._isTvNavigationMode()) {
      const firstCtrl = this.dom.multiscreenGrid.querySelector('.multiscreen-slot-actions button, .multiscreen-slot-empty');
      setTimeout(() => firstCtrl?.focus(), 30);
    }
  }

  openSlotPickerModal() {
    if (this.dom.inputSlotPickerSearch) this.dom.inputSlotPickerSearch.value = '';
    this.renderSlotPickerResults();
    this.openModal(this.dom.modalSlotPicker);
    setTimeout(() => this.dom.inputSlotPickerSearch?.focus(), 40);
  }

  renderSlotPickerResults() {
    if (!this.dom.slotPickerResults) return;
    this._ensurePlaylistIndexes();
    const q = (this.dom.inputSlotPickerSearch?.value || '').trim().toLowerCase();
    const cfg = storage.getSettings();
    const hideAdult = Boolean(cfg.parentalPinHash) && !this.parentalUnlocked;

    const liveMatches = [];
    const otherMatches = [];
    const list = this.playlist.items || [];
    for (let i = 0; i < list.length; i++) {
      const x = list[i];
      if (!x || !x.url) continue;
      if (hideAdult && PARENTAL_CATEGORY_RE.test(x.group || '')) continue;
      if (q && !(x.name || '').toLowerCase().includes(q) && !(x.group || '').toLowerCase().includes(q)) continue;
      if ((x.type || ItemType.LIVE) === ItemType.LIVE) {
        liveMatches.push(x);
      } else {
        otherMatches.push(x);
      }
      if (liveMatches.length >= 60) break;
    }
    const items = liveMatches.concat(otherMatches).slice(0, 60);

    if (items.length === 0) {
      this.dom.slotPickerResults.innerHTML = `<p class="help-text" style="text-align:center; padding:1.5rem;">${this.escapeHtml(i18n.get('notificationsEmpty'))}</p>`;
      return;
    }

    this.dom.slotPickerResults.innerHTML = items.map(it => `
      <div class="master-search-row" data-slot-item-id="${this.escapeHtml(String(it.id))}" tabindex="0" role="button">
        <div style="min-width:0;">
          <strong style="display:block; font-size:0.88rem;">${this.escapeHtml(it.name)}</strong>
          <span class="help-text">${this.escapeHtml(it.group || '')}</span>
        </div>
        <span class="channel-badge ${it.type || 'live'}">${(it.type || 'live').toUpperCase()}</span>
      </div>
    `).join('');

    const pickItem = (row) => {
      const targetId = String(row.getAttribute('data-slot-item-id') || '');
      const item = (this.playlist.items || []).find(x => String(x.id) === targetId);
      if (item) {
        const slotIdx = Number.isInteger(this.pendingSlotIndex) ? this.pendingSlotIndex : 0;
        this.multiScreenSlots[slotIdx] = item;
        this.activeMultiSlot = slotIdx;
        this.closeModal(this.dom.modalSlotPicker);
        if (this.activeScreen !== 'multiscreen' || !this._activeMsRenderSig) {
          this.openMultiScreenView(true);
        } else {
          this.renderMultiScreenSlot(slotIdx, true);
          this.selectMultiScreenAudioSlot(slotIdx);
        }
        setTimeout(() => {
          this.dom.multiscreenGrid?.querySelector(`[data-ms-audio="${slotIdx}"]`)?.focus();
        }, 40);
      }
    };

    this.dom.slotPickerResults.querySelectorAll('[data-slot-item-id]').forEach(row => {
      row.addEventListener('click', () => pickItem(row));
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          pickItem(row);
        }
      });
    });
  }

  // =====================================================
  // SCREEN 7: NOTIFICATIONS
  // =====================================================
  addAppNotification(type, title, message, meta = null) {
    storage.addNotification({ type, title, message, meta, read: false });
    this.updateNotificationBadge();
    if (this.activeScreen === 'notifications') this.renderNotifications();
  }

  _normalizeUpdateInfo(info, existing = null) {
    if (!info && !existing) return null;
    const rawVer = info?.latestVersion || info?.updateVersion || existing?.latestVersion || existing?.updateVersion || '';
    const ver = String(rawVer).trim().replace(/^[vV]/, '');
    if (!ver) return null;
    const currentVersion = String(
      info?.currentVersion || existing?.currentVersion || getCurrentVersion()
    ).trim().replace(/^[vV]/, '');
    return {
      latestVersion: ver,
      updateVersion: ver,
      currentVersion,
      downloadUrl: info?.downloadUrl || existing?.downloadUrl || null,
      macDmgDownloadUrl: info?.macDmgDownloadUrl || existing?.macDmgDownloadUrl || null,
      macDmgAssetName: info?.macDmgAssetName || existing?.macDmgAssetName || '',
      apkDownloadUrl: info?.apkDownloadUrl || existing?.apkDownloadUrl || null,
      apkAssetName: info?.apkAssetName || existing?.apkAssetName || '',
      sha256SumsUrl: info?.sha256SumsUrl || existing?.sha256SumsUrl || '',
      releaseUrl: info?.releaseUrl || existing?.releaseUrl || 'https://github.com/CesarOvies/FluiStream/releases/latest',
      releaseNotes: info?.releaseNotes || existing?.releaseNotes || ''
    };
  }

  isUpdateToastVisible() {
    const toast = this.dom?.updateToast;
    if (!toast || toast.classList.contains('hidden')) return false;
    if (toast.classList.contains('is-open')) return true;
    if (typeof toast.matches === 'function') {
      try { return toast.matches(':popover-open'); } catch { return false; }
    }
    return false;
  }

  isUpdateToastSuppressed() {
    if (typeof document !== 'undefined') {
      if (document.querySelector('.modal-backdrop:not(.hidden), .seasons-popup-backdrop:not(.hidden)')) {
        return true;
      }
    }
    if (this.dom?.profileLoadingScreen && !this.dom.profileLoadingScreen.classList.contains('hidden')) {
      return true;
    }
    return false;
  }

  renderUpdateToastContent(info) {
    if (!info) return;
    if (this.dom?.updateToastTitle) {
      this.dom.updateToastTitle.textContent = i18n.get('updateNotificationTitle');
    }
    if (this.dom?.updateToastDesc) {
      this.dom.updateToastDesc.textContent = i18n.get('updateNotificationBody', {
        latest: info.latestVersion,
        current: info.currentVersion || getCurrentVersion()
      });
    }
    if (this.dom?.updateToastPrompt) {
      this.dom.updateToastPrompt.textContent = i18n.get('updateToastPrompt');
    }
  }

  announceUpdateToast(info) {
    if (!info) return;
    const title = i18n.get('updateNotificationTitle');
    const desc = i18n.get('updateNotificationBody', {
      latest: info.latestVersion,
      current: info.currentVersion || getCurrentVersion()
    });
    const prompt = i18n.get('updateToastPrompt');
    const actionsAvailable = i18n.get('updateToastActionsAvailable');
    const announcement = `${title}. ${desc} ${prompt} ${actionsAvailable}`;

    if (typeof document !== 'undefined' && typeof document.ariaNotify === 'function') {
      try {
        document.ariaNotify(announcement);
        return;
      } catch { /* fallback to live region */ }
    }

    const liveRegion = this.dom?.toastLiveRegion;
    if (!liveRegion) return;
    liveRegion.textContent = '';
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        if (this.dom?.toastLiveRegion) {
          this.dom.toastLiveRegion.textContent = announcement;
        }
      });
    } else {
      liveRegion.textContent = announcement;
    }
  }

  showUpdateToast(info, { force = false } = {}) {
    const existing = this._activeUpdateToastInfo || this._pendingUpdateToastInfo;
    const normalized = this._normalizeUpdateInfo(info, existing);
    if (!normalized) return;

    if (!force && this._dismissedUpdateVersion === normalized.latestVersion) return;
    if (force) {
      this._dismissedUpdateVersion = null;
    }

    if (this.isUpdateToastVisible() && this._activeUpdateToastInfo?.latestVersion === normalized.latestVersion) {
      this._activeUpdateToastInfo = normalized;
      this.renderUpdateToastContent(normalized);
      return;
    }

    const toast = this.dom?.updateToast;
    if (!toast || this.isUpdateToastSuppressed()) {
      this._pendingUpdateToastInfo = normalized;
      return;
    }

    this._pendingUpdateToastInfo = null;
    this._activeUpdateToastInfo = normalized;
    this.renderUpdateToastContent(normalized);

    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    this._updateToastReturnFocus = (activeEl && activeEl !== document.body && !toast.contains?.(activeEl))
      ? activeEl
      : this._lastNonToastFocus;

    toast.classList.remove('hidden');
    toast.classList.add('is-open');
    if (typeof toast.showPopover === 'function') {
      try { toast.showPopover(); } catch { /* already open or unsupported */ }
    }
    this.announceUpdateToast(normalized);

    if (this._isTvNavigationMode?.() && !this.isPlayerFullscreen?.()) {
      const primaryBtn = this.dom?.btnToastUpdate || this.dom?.btnToastDismiss || this.dom?.btnToastClose;
      if (primaryBtn && !primaryBtn.disabled && typeof primaryBtn.focus === 'function') {
        primaryBtn.focus({ preventScroll: true });
      }
    }
  }

  dismissUpdateToast({ rememberDismissal = true, preservePending = false } = {}) {
    const toast = this.dom?.updateToast;
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    const hadFocus = Boolean(toast && activeEl && toast.contains?.(activeEl));
    const currentInfo = this._activeUpdateToastInfo || this._pendingUpdateToastInfo;

    if (rememberDismissal && currentInfo?.latestVersion) {
      this._dismissedUpdateVersion = currentInfo.latestVersion;
    }

    if (preservePending && this._activeUpdateToastInfo) {
      this._pendingUpdateToastInfo = this._activeUpdateToastInfo;
    } else if (!preservePending) {
      this._pendingUpdateToastInfo = null;
    }
    this._activeUpdateToastInfo = null;

    this._hidingUpdateToast = true;
    try {
      if (toast && typeof toast.hidePopover === 'function') {
        try { toast.hidePopover(); } catch { /* not open or unsupported */ }
      }
      toast?.classList.remove('is-open');
      toast?.classList.add('hidden');
    } finally {
      this._hidingUpdateToast = false;
    }

    if (hadFocus && !preservePending) {
      const returnEl = this._updateToastReturnFocus;
      if (returnEl && returnEl.isConnected !== false && typeof returnEl.focus === 'function' && (returnEl.offsetWidth === undefined || returnEl.offsetWidth > 0)) {
        returnEl.focus();
      } else {
        this._ensureScreenFocus?.(this.activeScreen);
      }
    }
  }

  flushPendingUpdateToast() {
    if (!this._pendingUpdateToastInfo || this.isUpdateToastSuppressed()) return;
    const next = this._pendingUpdateToastInfo;
    this._pendingUpdateToastInfo = null;
    this.showUpdateToast(next);
  }

  scheduleFlushPendingUpdateToast() {
    if (this._updateToastFlushTimer) {
      clearTimeout(this._updateToastFlushTimer);
      this._updateToastFlushTimer = null;
    }
    this._updateToastFlushTimer = setTimeout(() => {
      this._updateToastFlushTimer = null;
      this.flushPendingUpdateToast();
    }, 60);
  }

  addUpdateNotification(info, { showToast = true, forceToast = false } = {}) {
    if (!info || !info.latestVersion) return;
    const ver = String(info.latestVersion).replace(/^[vV]/, '');
    const list = storage.getNotifications();
    const existingIdx = list.findIndex(n => n.meta?.kind === 'app_update' && n.meta?.updateVersion === ver);
    const currentVersion = info.currentVersion || getCurrentVersion();
    const body = i18n.get('updateNotificationBody', {
      latest: ver,
      current: currentVersion
    });

    const existingMeta = existingIdx >= 0 ? list[existingIdx].meta : null;
    const normalized = this._normalizeUpdateInfo({ ...info, latestVersion: ver, currentVersion }, existingMeta);
    const meta = {
      kind: 'app_update',
      updateVersion: ver,
      downloadUrl: normalized.downloadUrl,
      macDmgDownloadUrl: normalized.macDmgDownloadUrl,
      macDmgAssetName: normalized.macDmgAssetName,
      apkDownloadUrl: normalized.apkDownloadUrl,
      apkAssetName: normalized.apkAssetName,
      sha256SumsUrl: normalized.sha256SumsUrl,
      releaseUrl: normalized.releaseUrl,
      releaseNotes: normalized.releaseNotes
    };

    if (existingIdx >= 0) {
      // Atualiza URLs/metadados sem duplicar o alerta no sino superior
      list[existingIdx].meta = { ...list[existingIdx].meta, ...meta };
      list[existingIdx].message = body;
      try { localStorage.setItem('fluistream_notifications', JSON.stringify(list)); } catch {}
      this.updateNotificationBadge();
      if (this.activeScreen === 'notifications') this.renderNotifications();
    } else {
      this.addAppNotification('info', i18n.get('notifUpdateTitle'), body, meta);
    }

    if (showToast) {
      this.showUpdateToast(normalized, { force: forceToast });
    }
  }

  notifyHostUpdateAvailable(latestVersion, downloadUrl, releaseNotes = '') {
    this.addUpdateNotification({
      latestVersion,
      currentVersion: i18n.get('settingsVersion')?.match(/\d+\.\d+\.\d+/)?.[0] || getCurrentVersion(),
      downloadUrl,
      releaseNotes
    });
  }

  isMacOSPlatform() {
    if (typeof window !== 'undefined' && window.__fluiHostPlatform === 'macos') return true;
    if (typeof navigator === 'undefined') return false;
    const ua = `${navigator.userAgent || ''} ${navigator.platform || ''}`;
    if (/(?:iPhone|iPad|iPod)/i.test(ua)) return false;
    return /(?:Macintosh|Mac OS X|MacIntel|MacPPC|Mac68K)/i.test(ua);
  }

  resolveMacDmgDownloadUrl(info) {
    if (info?.macDmgDownloadUrl) return info.macDmgDownloadUrl;
    if (typeof info?.downloadUrl === 'string' && info.downloadUrl.toLowerCase().endsWith('.dmg')) {
      return info.downloadUrl;
    }
    const ver = String(info?.updateVersion || info?.latestVersion || '').trim().replace(/^[vV]/, '');
    if (ver) {
      return `https://github.com/CesarOvies/FluiStream/releases/download/v${ver}/FluiStream-v${ver}-macOS.dmg`;
    }
    return info?.releaseUrl || 'https://github.com/CesarOvies/FluiStream/releases/latest';
  }

  openExternalUrl(url) {
    if (!url || typeof window === 'undefined') return;
    const localOrigin = (typeof window.__fluiLocalProxyUrl === 'string' && window.__fluiLocalProxyUrl)
      ? window.__fluiLocalProxyUrl
      : (window.location?.origin?.startsWith('http://127.0.0.1') ? window.location.origin : '');
    const isDesktopHost = !window.chrome?.webview && Boolean(
      window.__fluiLocalHostApp ||
      window.external?.sendMessage ||
      window.webkit?.messageHandlers?.photinointerop ||
      localOrigin
    );

    if (isDesktopHost) {
      this.player?.notifyDesktopHost?.('OPEN_URL', { url });
      if (localOrigin && typeof fetch === 'function') {
        const base = localOrigin.replace(/\/+$/, '');
        fetch(`${base}/api/window?action=OPEN_URL&url=${encodeURIComponent(url)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'OPEN_URL', url })
        }).catch(() => {});
      }
      return;
    }

    window.open?.(url, '_blank', 'noopener,noreferrer');
  }

  showMacUpdateInstructions(info, dmgUrl) {
    const ver = String(info?.updateVersion || info?.latestVersion || '').trim().replace(/^[vV]/, '');
    const assetLabel = info?.macDmgAssetName || (ver ? `FluiStream-v${ver}-macOS.dmg` : 'FluiStream-macOS.dmg');
    const lang = i18n.currentLanguage || 'pt-BR';
    const copyByLang = {
      'pt-BR': {
        summary: `Download de ${assetLabel} iniciado direto no navegador. Após concluir, abra o arquivo .dmg baixado e arraste o FluiStream para a pasta Aplicativos para atualizar.`,
        redownload: 'Baixar DMG Novamente',
        close: 'Entendi'
      },
      'en-US': {
        summary: `Download of ${assetLabel} started directly in your browser. Once finished, open the downloaded .dmg file and drag FluiStream into Applications to update.`,
        redownload: 'Download DMG Again',
        close: 'Got It'
      },
      'es': {
        summary: `Descarga de ${assetLabel} iniciada directamente en tu navegador. Al finalizar, abre el archivo .dmg descargado y arrastra FluiStream a la carpeta Aplicaciones para actualizar.`,
        redownload: 'Descargar DMG de Nuevo',
        close: 'Entendido'
      }
    };
    const copy = copyByLang[lang] || copyByLang['pt-BR'];

    if (this.dom?.settingsUpdateStatus) {
      this.dom.settingsUpdateStatus.textContent = copy.summary;
    }

    if (this.dom?.modalSettingsSub && this.dom?.modalSettingsSubBody && this.dom?.modalSettingsSubTitle) {
      this.dom.modalSettingsSubTitle.textContent = i18n.get('updateNotificationTitle');
      this.dom.modalSettingsSubFooter?.classList.add('hidden');
      this.dom.modalSettingsSubBody.innerHTML = `
        <div style="display:flex; flex-direction:column; gap:0.85rem;">
          <p style="margin:0; font-size:0.9rem; line-height:1.5; color:var(--text-primary);">${this.escapeHtml(copy.summary)}</p>
          <div style="font-size:0.78rem; color:var(--text-secondary); word-break:break-all; background:var(--bg-surface); border:1px solid var(--border-subtle); border-radius:8px; padding:0.6rem 0.75rem;">${this.escapeHtml(dmgUrl)}</div>
          <div style="display:flex; justify-content:flex-end; gap:0.5rem; flex-wrap:wrap; margin-top:0.25rem;">
            <button type="button" class="btn-secondary" id="btn-mac-update-redownload">${this.escapeHtml(copy.redownload)}</button>
            <button type="button" class="btn-amber" id="btn-mac-update-close">${this.escapeHtml(copy.close)}</button>
          </div>
        </div>
      `;
      document.getElementById('btn-mac-update-redownload')?.addEventListener('click', () => this.openExternalUrl(dmgUrl));
      document.getElementById('btn-mac-update-close')?.addEventListener('click', () => this.closeModal(this.dom.modalSettingsSub));
      this.openModal(this.dom.modalSettingsSub);
    }
  }

  triggerAppUpdate(info) {
    if (!info) return;
    if (window.androidBridge?.requestAppUpdate && info.apkDownloadUrl) {
      window.androidBridge.requestAppUpdate(
        info.updateVersion || info.latestVersion || '',
        info.releaseNotes || '',
        info.apkDownloadUrl,
        info.apkAssetName || '',
        info.sha256SumsUrl || '',
        info.releaseUrl || ''
      );
      return;
    }
    if (window.chrome?.webview && info.downloadUrl) {
      window.chrome.webview.postMessage({
        type: 'START_UPDATE',
        version: info.updateVersion || info.latestVersion || '',
        downloadUrl: info.downloadUrl
      });
      return;
    }
    if (this.isMacOSPlatform()) {
      const dmgUrl = this.resolveMacDmgDownloadUrl(info);
      this.openExternalUrl(dmgUrl);
      this.showMacUpdateInstructions(info, dmgUrl);
      return;
    }
    if (info.releaseUrl) {
      this.openExternalUrl(info.releaseUrl);
    }
  }

  pruneObsoleteUpdateNotifications() {
    try {
      const list = storage.getNotifications();
      if (!Array.isArray(list) || list.length === 0) return 0;
      const currentVer = getCurrentVersion();
      const filtered = list.filter(n => {
        if (n?.meta?.kind !== 'app_update' || !n.meta?.updateVersion) return true;
        return isNewerVersion(n.meta.updateVersion, currentVer);
      });
      const removed = list.length - filtered.length;
      if (removed > 0) {
        localStorage.setItem('fluistream_notifications', JSON.stringify(filtered));
        this.updateNotificationBadge();
        if (this.activeScreen === 'notifications') this.renderNotifications();
      }
      return removed;
    } catch {
      return 0;
    }
  }

  updateNotificationBadge() {
    if (!this.dom.notifBadge) return;
    const unread = storage.getNotifications().filter(n => !n.read).length;
    this.dom.notifBadge.textContent = String(unread);
    this.dom.notifBadge.classList.toggle('hidden', unread === 0);
  }

  renderNotifications() {
    if (!this.dom.notificationsList) return;
    const list = storage.getNotifications();
    if (list.length === 0) {
      this.dom.notificationsList.innerHTML = `<div class="notifications-empty">${this.escapeHtml(i18n.get('notificationsEmpty'))}</div>`;
      return;
    }

    let markedAny = false;
    list.forEach(n => {
      if (!n.read) { n.read = true; markedAny = true; }
    });
    if (markedAny) {
      try { localStorage.setItem('fluistream_notifications', JSON.stringify(list)); } catch {}
      this.updateNotificationBadge();
    }

    this.dom.notificationsList.innerHTML = list.map((n, idx) => {
      const dateStr = new Date(n.createdAt || Date.now()).toLocaleString(i18n.currentLanguage || 'pt-BR');
      const isUpdate = n.meta?.kind === 'app_update';
      return `
        <div class="notification-card notif-${this.escapeHtml(n.type || 'info')}${isUpdate ? ' is-clickable-update' : ''}" ${isUpdate ? `data-notif-idx="${idx}" style="cursor:pointer;"` : ''}>
          <div>
            <strong style="display:block; font-size:0.9rem; color:var(--text-primary);">${this.escapeHtml(n.title)}</strong>
            <span style="font-size:0.82rem; color:var(--text-secondary);">${this.escapeHtml(n.message || '')}</span>
          </div>
          <div class="notification-card-actions">
            <span class="help-text">${dateStr}</span>
            ${isUpdate ? `<button type="button" class="btn-amber btn-notif-update" data-notif-idx="${idx}" style="font-size:0.74rem; padding:0.28rem 0.65rem;">${this.escapeHtml(i18n.get('btnUpdateNow'))}</button>` : ''}
          </div>
        </div>
      `;
    }).join('');

    this.dom.notificationsList.querySelectorAll('.btn-notif-update').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.getAttribute('data-notif-idx'), 10);
        const target = list[idx];
        if (target?.meta) this.triggerAppUpdate(target.meta);
      });
    });

    this.dom.notificationsList.querySelectorAll('.notification-card.is-clickable-update').forEach(card => {
      card.addEventListener('click', () => {
        const idx = parseInt(card.getAttribute('data-notif-idx'), 10);
        const target = list[idx];
        if (target?.meta) this.triggerAppUpdate(target.meta);
      });
    });
  }

  // =====================================================
  // MASTER SEARCH (LIVE + MOVIES + SERIES + EPG)
  // =====================================================
  openMasterSearchModal() {
    if (this.dom.inputMasterSearch) this.dom.inputMasterSearch.value = '';
    this.renderMasterSearchResults();
    this.openModal(this.dom.modalMasterSearch);
    setTimeout(() => this.dom.inputMasterSearch?.focus(), 40);
  }

  renderMasterSearchResults() {
    if (!this.dom.masterSearchResults) return;
    const q = (this.dom.inputMasterSearch?.value || '').trim().toLowerCase();
    if (!q || q.length < 2) {
      this.dom.masterSearchResults.innerHTML = `<p class="help-text" style="text-align:center; padding:1.5rem;">${this.escapeHtml(i18n.get('masterSearchPlaceholder'))}</p>`;
      return;
    }

    this._ensurePlaylistIndexes();
    const items = this.playlist.items || [];
    const cfg = storage.getSettings();
    const hideAdult = Boolean(cfg.parentalPinHash) && !this.parentalUnlocked;

    const itemMatches = [];
    for (let i = 0; i < items.length; i++) {
      const x = items[i];
      if (hideAdult && PARENTAL_CATEGORY_RE.test(x.group || '')) continue;
      if ((x.name && x.name.toLowerCase().includes(q)) || (x.group && x.group.toLowerCase().includes(q))) {
        itemMatches.push(x);
        if (itemMatches.length >= 40) break;
      }
    }

    const epgMatches = [];
    for (const [chId, progs] of this.epg.programmes.entries()) {
      const ch = this._epgItemByChannelKey?.get(chId.toLowerCase()) || null;
      if (!ch) continue;
      if (hideAdult && PARENTAL_CATEGORY_RE.test(ch.group || '')) continue;
      for (let j = 0; j < progs.length; j++) {
        const p = progs[j];
        if ((p.title || '').toLowerCase().includes(q)) {
          epgMatches.push({ item: ch, program: p });
          if (epgMatches.length >= 15) break;
        }
      }
      if (epgMatches.length >= 15) break;
    }

    if (itemMatches.length === 0 && epgMatches.length === 0) {
      this.dom.masterSearchResults.innerHTML = `<p class="help-text" style="text-align:center; padding:1.5rem;">${this.escapeHtml(i18n.get('notificationsEmpty'))}</p>`;
      return;
    }

    const matchedMap = new Map();
    itemMatches.forEach(it => matchedMap.set(String(it.id), it));
    epgMatches.forEach(({ item }) => matchedMap.set(String(item.id), item));

    const rows = [
      ...itemMatches.map(it => `
        <div class="master-search-row" data-ms-item-id="${this.escapeHtml(it.id)}" tabindex="0" role="button">
          <div style="min-width:0;">
            <strong style="display:block; font-size:0.88rem; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${this.escapeHtml(it.name)}</strong>
            <span class="help-text">${this.escapeHtml(it.group || '')}</span>
          </div>
          <span class="channel-badge ${it.type || 'live'}">${(it.type || 'live').toUpperCase()}</span>
        </div>
      `),
      ...epgMatches.map(({ item, program }) => `
        <div class="master-search-row" data-ms-item-id="${this.escapeHtml(item.id)}" tabindex="0" role="button">
          <div style="min-width:0;">
            <strong style="display:block; font-size:0.88rem; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">EPG: ${this.escapeHtml(program.title)}</strong>
            <span class="help-text">${this.escapeHtml(item.name)} (${this.epg.formatTime(program.start)})</span>
          </div>
          <span class="channel-badge live">EPG</span>
        </div>
      `)
    ];

    this.dom.masterSearchResults.innerHTML = rows.join('');
    this.dom.masterSearchResults.querySelectorAll('[data-ms-item-id]').forEach(row => {
      const activate = () => {
        if (this.dom.modalMasterSearch?.classList.contains('hidden')) return;
        const id = row.getAttribute('data-ms-item-id');
        const item = matchedMap.get(String(id)) || this.playlist.items.find(x => String(x.id) === String(id));
        if (item) {
          this.openItemFromMasterSearch(item);
        }
      };
      row.addEventListener('click', activate);
      row.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          if (e.repeat) return;
          activate();
        }
      });
    });
  }

  _focusSidebarTargetRow(targetId, { markPlaying = false, focus = true } = {}) {
    if (targetId === undefined || targetId === null || typeof document === 'undefined') return null;
    const isSeries = this._isSeriesGroupingActive();
    const list = isSeries ? (this.currentFilteredSeries || []) : (this.currentFilteredItems || []);
    const idx = list.findIndex(x => x && String(x.id) === String(targetId));
    while (idx >= 0 && idx >= this.renderedCount && typeof this.appendSidebarItemsBatch === 'function') {
      const before = this.renderedCount;
      this.appendSidebarItemsBatch(this.PAGE_SIZE);
      if (this.renderedCount <= before) break;
    }

    const container = this.dom?.sidebarCategoryList || document;
    const rows = container.querySelectorAll?.('.sidebar-item-row') || [];
    let targetRow = null;
    rows.forEach(row => {
      const isMatch = String(row.getAttribute('data-id')) === String(targetId);
      if (markPlaying) row.classList.toggle('playing', isMatch);
      if (isMatch) targetRow = row;
    });

    if (targetRow) {
      if (typeof targetRow.scrollIntoView === 'function') {
        try {
          targetRow.scrollIntoView({ block: 'center', inline: 'nearest' });
        } catch {
          targetRow.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
      }
      if (focus && typeof targetRow.focus === 'function') {
        targetRow.focus({ preventScroll: false });
      }
    }
    return targetRow;
  }

  _findMatchingSeriesInList(item) {
    const list = this.currentFilteredSeries || [];
    if (!item || list.length === 0) return null;
    const sTitle = item.seriesTitle || (item.name || '').replace(/\s*[-–]\s*(?:T|S)?\d+.*$/i, '').trim();
    const baseTitle = sTitle.toLowerCase().replace(/[^a-z0-9]/g, '');
    const expectedSeriesId = baseTitle ? `series_${baseTitle}` : '';
    return list.find(s =>
      (s.xtreamSeriesId && item.xtreamSeriesId && String(s.xtreamSeriesId) === String(item.xtreamSeriesId))
      || (Array.isArray(s.episodes) && s.episodes.some(ep => String(ep.id) === String(item.id)))
      || (expectedSeriesId && String(s.id) === expectedSeriesId)
    ) || null;
  }

  openItemFromMasterSearch(item) {
    if (!item) return;
    this._pressedSidebarRow = null;
    this.closeModal(this.dom.modalMasterSearch, { restoreFocus: false });

    const itemType = item.type || ItemType.LIVE;
    const targetGroup = (item.group && String(item.group).trim()) ? item.group : 'Geral';

    if (itemType === ItemType.MOVIE) {
      if (this.currentPlayingItem) this.stopPlayback();
      this.openBrowseView(ItemType.MOVIE, targetGroup, true);
      let row = this._focusSidebarTargetRow(item.id, { markPlaying: false, focus: true });
      if (!row && targetGroup !== 'all') {
        this.openBrowseView(ItemType.MOVIE, 'all', true);
        row = this._focusSidebarTargetRow(item.id, { markPlaying: false, focus: true });
      }
      this.lastFocusedElement = row || null;
      this._pendingModalReturnFocusEl = row || null;
      this.openMovieDetailModal(item);
      return;
    }

    if (itemType === ItemType.SERIES) {
      if (this.currentPlayingItem) this.stopPlayback();
      this.openBrowseView(ItemType.SERIES, targetGroup, true);
      let matchedSeries = this._findMatchingSeriesInList(item);
      if (!matchedSeries && targetGroup !== 'all') {
        this.openBrowseView(ItemType.SERIES, 'all', true);
        matchedSeries = this._findMatchingSeriesInList(item);
      }
      const row = matchedSeries
        ? this._focusSidebarTargetRow(matchedSeries.id, { markPlaying: false, focus: true })
        : null;
      this.lastFocusedElement = row || null;
      this._pendingModalReturnFocusEl = row || null;
      if (matchedSeries) {
        this.openSeriesDetailModal(matchedSeries);
      } else {
        this._openLazySeriesPlaceholder(item);
      }
      return;
    }

    // Live TV (incluindo resultados vindos do EPG): reproduz imediatamente e mantém cursor no canal à esquerda
    this.openBrowseView(ItemType.LIVE, targetGroup, true);
    const existsInGroup = Array.isArray(this.currentFilteredItems)
      && this.currentFilteredItems.some(x => x && String(x.id) === String(item.id));
    if (!existsInGroup && targetGroup !== 'all') {
      this.openBrowseView(ItemType.LIVE, 'all', true);
    }
    this.playChannel(item);
    this._syncPlayingChannelSidebarRow(item, { forceFocus: true });
  }

  // =====================================================
  // MODALS, ACCESSIBILITY (inert), STATE & PROFILES
  // =====================================================
  setBackgroundInert(isInert) {
    [this.dom.appHeader, this.dom.mainLayout].forEach(el => {
      if (!el) return;
      if (isInert) el.setAttribute('inert', '');
      else el.removeAttribute('inert');
    });
  }

  openModal(modal) {
    if (!modal) return;
    const pendingReturnFocusEl = this._pendingModalReturnFocusEl || null;
    this._pendingModalReturnFocusEl = null;
    this._pressedSidebarRow = null;
    if (this.isUpdateToastVisible?.()) {
      this.dismissUpdateToast?.({ rememberDismissal: false, preservePending: true });
    }
    if (!document.querySelector('.modal-backdrop:not(.hidden)')) {
      this.lastFocusedElement = pendingReturnFocusEl || document.activeElement;
    }
    this.syncViewportCssVars?.();
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      try { window.scrollTo(0, 0); } catch (_) { /* ignore */ }
    }
    modal.classList.remove('hidden');
    modal.setAttribute('data-modal-open', 'true');
    this.setBackgroundInert(true);

    const modalSelector = 'button:not([disabled]), input:not([type="hidden"]):not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex="0"]';
    const isVisibleFocusable = (el) => {
      if (!el || el.closest('.hidden, [hidden]')) return false;
      const closedDetails = el.closest('details:not([open])');
      if (closedDetails && !el.closest('summary')) return false;
      return true;
    };
    const bodyCandidates = Array.from(modal.querySelectorAll(`.modal-body ${modalSelector}`)).filter(isVisibleFocusable);
    const footerCandidates = Array.from(modal.querySelectorAll(`.modal-footer ${modalSelector}`)).filter(isVisibleFocusable);
    const headerCandidates = Array.from(modal.querySelectorAll(`.modal-header ${modalSelector}`)).filter(isVisibleFocusable);
    const firstFocusable = bodyCandidates[0] || footerCandidates[0] || headerCandidates[0] || modal.querySelector(modalSelector);
    if (firstFocusable) {
      if (this._isTvNavigationMode() && this._isTextEntryElement(firstFocusable)) {
        firstFocusable.dataset.tvEditing = 'false';
        firstFocusable.readOnly = true;
      }
      firstFocusable.focus({ preventScroll: false });
      if (typeof firstFocusable.scrollIntoView === 'function') {
        firstFocusable.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    }

    this.updateNativeOverlayVisibility();
  }

  closeModal(modal, opts = null) {
    if (!modal) return;
    const restoreFocus = !opts || opts.restoreFocus !== false;
    this._pressedSidebarRow = null;
    if (modal === this.dom.modalSeries) {
      this.closeInlineTrailer();
      this._detailModalLoadToken = (this._detailModalLoadToken || 0) + 1;
      this.setDetailModalLoading(false);
    }
    try { window.androidBridge?.hideKeyboard?.(); } catch (_) { /* ignore */ }
    modal.classList.add('hidden');
    modal.removeAttribute('data-modal-open');
    if (modal === this.dom.modalParentalPin && typeof this._cancelParentalPinPrompt === 'function') {
      this._cancelParentalPinPrompt();
    }
    if (modal === this.dom.modalResumePlayback) {
      this._pendingResumePlayback = null;
    }

    const stillOpen = Boolean(document.querySelector('.modal-backdrop:not(.hidden)'));
    if (!stillOpen) {
      this.setBackgroundInert(false);
      if (restoreFocus && this.lastFocusedElement && this.lastFocusedElement.isConnected !== false && typeof this.lastFocusedElement.focus === 'function') {
        this.lastFocusedElement.focus();
      }
      this.scheduleFlushPendingUpdateToast?.();
    }

    this.updateNativeOverlayVisibility();
  }

  async loadSavedState() {
    const cfg = storage.getSettings();
    const isDesktop = Boolean(window.chrome?.webview);

    this.epg.setTimeshift(Number(cfg.epgTimeshift) || 0);
    this.setImageBoostMode(cfg.imageBoost || 'off', false);

    if (this.dom.streamModeSelect && cfg.streamMode) {
      this.dom.streamModeSelect.value = cfg.streamMode;
    }

    if (this.dom.playerEngineSelect) {
      if (!isDesktop) {
        const vlcOpt = this.dom.playerEngineSelect.querySelector('option[value="vlc"]');
        if (vlcOpt) {
          vlcOpt.disabled = true;
          vlcOpt.textContent += ` (${i18n.get('playerEngineWebOnlyHint')})`;
        }
        this.dom.playerEngineSelect.value = 'hls';
      } else {
        this.dom.playerEngineSelect.value = cfg.playerEngine || 'vlc';
      }
    }

    const activeProfile = storage.getActiveProfile();
    if (this.dom.headerProfileName) {
      this.dom.headerProfileName.textContent = activeProfile?.name || 'Perfil';
    }
    this._syncProfileAvatarUi(activeProfile);
    if (activeProfile) {
      this._preloadActiveProfilePromise = this._preloadLastActiveProfileCache(activeProfile);
    }
    this.pruneObsoleteUpdateNotifications();
  }

  async _preloadLastActiveProfileCache(activeProfile) {
    if (!activeProfile?.id) return;
    try {
      const saved = await storage.loadPlaylist(activeProfile.id);
      if (!saved || !Array.isArray(saved.items) || saved.items.length === 0) return;

      if (!activeProfile.playlistUpdatedAt && !activeProfile.updatedAt && saved.updatedAt) {
        activeProfile.playlistUpdatedAt = saved.updatedAt;
        activeProfile.updatedAt = saved.updatedAt;
        storage.saveProfile(activeProfile);
      }

      if (!saved.items[0]?.id) {
        M3UParser.ensureUniqueItemIds(saved.items);
      }

      if (!this._loadedProfileId) {
        this.playlist = saved;
        this._loadedProfileId = activeProfile.id;
      }

      if (this._loadedEpgProfileId !== activeProfile.id) {
        const rec = typeof storage.loadEpgRecord === 'function'
          ? await storage.loadEpgRecord(activeProfile.id)
          : { xml: await storage.loadEpg(activeProfile.id), updatedAt: 0 };
        if (rec?.xml) {
          this.epg.parse(rec.xml);
          const hasUsable = typeof this.epg.hasActiveOrUpcomingPrograms === 'function'
            ? this.epg.hasActiveOrUpcomingPrograms()
            : this.epg.programmes.size > 0;
          if (hasUsable) {
            this._loadedEpgProfileId = activeProfile.id;
            this._loadedEpgUpdatedAt = Number(rec.updatedAt) || 0;
            this._applyEpgUpdateToUi?.();
          }
        }
      }
    } catch (err) {
      console.warn('[PreloadCache] Failed to preload last active profile cache:', err);
    }
  }

  async ensureProfileEpgLoaded(prof, { background = true, forceRefresh = false, waitMs = 0 } = {}) {
    if (!prof?.id) return false;
    const EPG_STALE_MS = 6 * 3600 * 1000;
    const hasUsableInMemory = () => this._loadedEpgProfileId === prof.id && (
      typeof this.epg.hasActiveOrUpcomingPrograms === 'function'
        ? this.epg.hasActiveOrUpcomingPrograms()
        : this.epg.programmes.size > 0
    );

    if (!hasUsableInMemory()) {
      const rec = typeof storage.loadEpgRecord === 'function'
        ? await storage.loadEpgRecord(prof.id)
        : { xml: await storage.loadEpg(prof.id), updatedAt: 0 };
      if (rec?.xml) {
        this.epg.parse(rec.xml);
        const hasUsableCache = typeof this.epg.hasActiveOrUpcomingPrograms === 'function'
          ? this.epg.hasActiveOrUpcomingPrograms()
          : this.epg.programmes.size > 0;
        if (hasUsableCache) {
          this._loadedEpgProfileId = prof.id;
          this._loadedEpgUpdatedAt = Number(rec.updatedAt) || 0;
          this._applyEpgUpdateToUi?.();
        }
      }
    }

    const usableNow = hasUsableInMemory();
    const isCacheOld = usableNow && this._loadedEpgUpdatedAt > 0 && (Date.now() - this._loadedEpgUpdatedAt) >= EPG_STALE_MS;
    const sources = this.getResolvedEpgSources(prof.id);
    const hasEnabledSources = sources.some(s => s.enabled !== false);

    if (!hasEnabledSources) {
      if (!usableNow) {
        this.epg.parse('');
        this._loadedEpgProfileId = prof.id;
        this._applyEpgUpdateToUi?.();
      }
      return usableNow;
    }

    if (!usableNow || forceRefresh || isCacheOld) {
      const syncPromise = this.refreshAllEpgSources({ background, profileId: prof.id }).catch(() => {});
      if (!usableNow && waitMs > 0) {
        await Promise.race([syncPromise, this._loadingTick(waitMs)]);
      }
      return hasUsableInMemory();
    }

    return true;
  }

  openOnboardingModal() {
    const recommended = this.resolveEffectiveDeviceMode('auto');
    this.dom.onboardingCards?.forEach(card => {
      const cardMode = card.getAttribute('data-onboarding-mode');
      const isRec = cardMode === recommended;
      card.classList.toggle('is-recommended', isRec);
      const badge = card.querySelector('.onboarding-badge');
      if (badge) badge.classList.toggle('hidden', !isRec);
    });
    this.openModal(this.dom.modalOnboarding);
    const recCard = Array.from(this.dom.onboardingCards || []).find(c => c.classList.contains('is-recommended'));
    if (recCard && typeof recCard.focus === 'function') {
      recCard.focus();
    }
  }

  selectOnboardingDeviceMode(mode) {
    const chosen = ['mobile', 'desktop', 'tv'].includes(mode) ? mode : 'auto';
    storage.saveSettings({ deviceMode: chosen, onboardingCompleted: true });
    this.applyDeviceMode();
    this.closeModal(this.dom.modalOnboarding);
    this.openImportModal({ fromOnboarding: true, deviceMode: chosen });
  }

  openImportModal(opts = {}) {
    const mode = opts.deviceMode || this.resolveEffectiveDeviceMode();
    const isInitialSetup = Boolean(opts.fromOnboarding || storage.getProfiles().length === 0);
    const defaultTab = isInitialSetup && (mode === 'tv' || mode === 'mobile') ? 'panel-xtream' : 'panel-file';
    const tabBtn = Array.from(this.dom.importTabs || []).find(b => b.getAttribute('data-panel') === defaultTab)
      || this.dom.importTabs?.[0];
    if (tabBtn) {
      this.dom.importTabs?.forEach(b => b.classList.remove('active'));
      this.dom.importPanels?.forEach(p => p.classList.add('hidden'));
      tabBtn.classList.add('active');
      document.getElementById(tabBtn.getAttribute('data-panel'))?.classList.remove('hidden');
    }
    if (this.dom.btnImportBackDevice) {
      this.dom.btnImportBackDevice.classList.toggle('hidden', !isInitialSetup);
    }
    if (this.dom.importStatusMsg) {
      this.dom.importStatusMsg.textContent = '';
    }
    this._renderAvatarPicker(this.dom.importAvatarPicker, 'import-profile-avatar', '');
    this.openModal(this.dom.modalImport);
  }

  async loadDemoPlaylist() {
    const demoM3U = `#EXTM3U
#EXTINF:-1 tvg-id="test.mux" tvg-name="Mux Test Live Stream" tvg-logo="assets/logo.svg" group-title="Canais Teste" catchup="default" catchup-days="3",Mux Test Live Stream (HLS)
https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8

#EXTINF:-1 tvg-id="akamai.live" tvg-name="Akamai Live Stream" tvg-logo="assets/logo.svg" group-title="Notícias",Akamai Live Ao Vivo (HLS)
https://cph-p2p-msl.akamaized.net/hls/live/2000341/test/master.m3u8

#EXTINF:-1 tvg-id="mux.sports" tvg-name="Sports Test Stream" tvg-logo="assets/logo.svg" group-title="Esportes",Sports Multi-bitrate (HLS)
https://test-streams.mux.dev/test_001/stream.m3u8

#EXTINF:7200 tvg-id="vod.bbb" tvg-name="Big Buck Bunny 720p" tvg-logo="assets/logo.svg" group-title="Filmes Animação",Big Buck Bunny (2008)
https://archive.org/download/BigBuckBunny_124/Content/big_buck_bunny_720p_surround.mp4

#EXTINF:7200 tvg-id="vod.oceans" tvg-name="Oceans Nature Video" tvg-logo="assets/logo.svg" group-title="Filmes Ficção",Oceans Nature Documentary
https://vjs.zencdn.net/v/oceans.mp4

#EXTINF:3600 tvg-id="serie.pts.s01e01" tvg-name="PTS Shift S01E01 - O Começo" tvg-logo="assets/logo.svg" group-title="Séries Netflix",PTS Shift S01E01 - O Começo
https://test-streams.mux.dev/pts_shift/master.m3u8

#EXTINF:3600 tvg-id="serie.pts.s01e02" tvg-name="PTS Shift S01E02 - O Retorno" tvg-logo="assets/logo.svg" group-title="Séries Netflix",PTS Shift S01E02 - O Retorno
https://test-streams.mux.dev/pts_shift/master.m3u8

#EXTINF:3600 tvg-id="serie.pts.s02e01" tvg-name="PTS Shift S02E01 - Nova Era" tvg-logo="assets/logo.svg" group-title="Séries Netflix",PTS Shift S02E01 - Nova Era
https://test-streams.mux.dev/pts_shift/master.m3u8
`;

    const now = new Date();
    const demoXmltv = `<?xml version="1.0" encoding="UTF-8"?>
<tv>
  <channel id="test.mux"><display-name>Mux Test Live Stream</display-name></channel>
  <programme start="${this.formatXmltvDate(now, 0)}" stop="${this.formatXmltvDate(now, 2)}" channel="test.mux">
    <title>Transmissão Teste Ao Vivo</title>
    <desc>Fluxo contínuo de alta performance HLS.</desc>
  </programme>
  <channel id="akamai.live"><display-name>Akamai Live Stream</display-name></channel>
  <programme start="${this.formatXmltvDate(now, 0)}" stop="${this.formatXmltvDate(now, 3)}" channel="akamai.live">
    <title>Akamai Worldwide Feed</title>
    <desc>Cobertura internacional.</desc>
  </programme>
</tv>`;

    await this.processLoadedM3u(demoM3U, 'Demonstração FluiStream', demoXmltv, null, {
      name: 'Demonstração',
      type: 'm3u_file',
      sourceInfo: 'Demo Integrado'
    });
    this.closeModal(this.dom.modalImport);
  }

  formatXmltvDate(baseDate, addHours = 0) {
    const d = new Date(baseDate.getTime() + addHours * 3600000);
    return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}${String(d.getUTCHours()).padStart(2, '0')}${String(d.getUTCMinutes()).padStart(2, '0')}${String(d.getUTCSeconds()).padStart(2, '0')} +0000`;
  }

  async _fetchXtreamCatalogOrM3u(xtream, { sectionType = null, onProgress = null, timeoutMs = 120000 } = {}) {
    const lowMem = this.isLowMemoryDevice();
    const maxStructuredItems = lowMem ? 40000 : 0;
    const maxM3uItems = lowMem ? 25000 : 0;

    if (typeof xtream.fetchStructuredCatalog === 'function') {
      const structured = await xtream.fetchStructuredCatalog({
        sectionType,
        onProgress,
        maxItems: maxStructuredItems
      });
      if (structured && Array.isArray(structured.items) && structured.items.length > 0) {
        return structured;
      }
    }

    onProgress?.({ stage: 'm3u_fallback', count: 0 });
    const m3uText = await xtream.fetchM3uContent(timeoutMs);
    return M3UParser.parse(m3uText, { maxItems: maxM3uItems });
  }

  async handleImportSubmit() {
    const activeTab = document.querySelector('.import-tab-btn.active')?.getAttribute('data-panel');
    this.dom.importStatusMsg.textContent = i18n.get('statusParsingM3u');
    this.dom.btnSubmitImport.disabled = true;

    try {
      let parsedOrM3u = '';
      let listName = this.dom.profileNameInput?.value.trim() || 'Minha Lista';
      const selectedAvatar = this._getSelectedAvatarFromPicker(this.dom.importAvatarPicker);
      let externalEpgUrl = this.dom.externalEpgInput.value.trim();
      let profileMeta = null;

      if (activeTab === 'panel-file') {
        const file = this.dom.fileInput.files[0];
        if (!file) throw new Error(i18n.get('labelFileSelect'));
        listName = this.dom.profileNameInput?.value.trim() || file.name.replace(/\.[^/.]+$/, '');
        parsedOrM3u = await file.text();
        profileMeta = {
          name: listName,
          type: 'm3u_file',
          sourceInfo: `File : ${file.name}`,
          accountInfo: {
            username: listName,
            status: 'Active',
            expDate: i18n.get('accNoExpiration'),
            isTrial: 'No',
            activeCons: '0',
            createdAt: new Date().toLocaleDateString('pt-BR'),
            maxConnections: '5'
          }
        };
      } else if (activeTab === 'panel-url') {
        const url = this.dom.urlInput.value.trim();
        if (!url) throw new Error(i18n.get('labelUrlInput'));
        listName = this.dom.profileNameInput?.value.trim() || 'Lista URL';
        parsedOrM3u = await fetchRemoteText(url);
        profileMeta = {
          name: listName,
          type: 'm3u_url',
          sourceInfo: `URL : ${url}`,
          url,
          m3uUrl: url,
          accountInfo: {
            username: listName,
            status: 'Active',
            expDate: i18n.get('accNoExpiration'),
            isTrial: 'No',
            activeCons: '0',
            createdAt: new Date().toLocaleDateString('pt-BR'),
            maxConnections: '5'
          }
        };
      } else if (activeTab === 'panel-xtream') {
        const server = this.dom.xtreamServerInput.value.trim();
        const user = this.dom.xtreamUserInput.value.trim();
        const pass = this.dom.xtreamPassInput.value.trim();
        if (!server || !user || !pass) throw new Error('Preencha Servidor, Usuário e Senha');

        listName = this.dom.profileNameInput?.value.trim() || user;
        this.dom.importStatusMsg.textContent = i18n.get('statusAuthenticatingXtream');
        const cfg = storage.getSettings();
        const localProxyPrefix = (typeof window !== 'undefined' && typeof window.__fluiLocalProxyUrl === 'string' && window.__fluiLocalProxyUrl.trim())
          ? (window.__fluiLocalProxyUrl.trim().endsWith('/') ? window.__fluiLocalProxyUrl.trim() : `${window.__fluiLocalProxyUrl.trim()}/`)
          : '';
        const effectiveCorsProxy = (cfg.corsProxy || '').trim() || (localProxyPrefix ? `${localProxyPrefix}proxy?url=` : '');
        const xtream = new XtreamApi(server, user, pass, effectiveCorsProxy);
        const auth = await xtream.authenticate();
        if (!auth || !auth.success) {
          throw new Error(auth?.error || i18n.get('errorNetwork'));
        }

        this.dom.importStatusMsg.textContent = i18n.get('statusParsingM3u');
        parsedOrM3u = await this._fetchXtreamCatalogOrM3u(xtream, {
          onProgress: ({ stage, count }) => {
            if (!this.dom.importStatusMsg) return;
            const stageSuffix = stage === 'live' ? 'TV' : stage === 'movie' ? 'VOD' : stage === 'series' ? 'Series' : '';
            this.dom.importStatusMsg.textContent = stageSuffix
              ? `${i18n.get('statusParsingM3u')} (${stageSuffix}${count ? `: ${count}` : ''})`
              : i18n.get('statusParsingM3u');
          }
        });
        if (!externalEpgUrl) externalEpgUrl = xtream.getEpgUrl();

        const accInfo = auth.accountInfo || auth.user;
        const expFormatted = accInfo?.expDate ? accInfo.expDate.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short', year: 'numeric' }) : 'Active';
        const createdFormatted = accInfo?.createdAt ? accInfo.createdAt.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short', year: 'numeric' }) : 'N/A';

        profileMeta = {
          name: listName,
          type: 'xtream',
          sourceInfo: `Username : ${user}`,
          url: xtream.serverUrl,
          serverUrl: xtream.serverUrl,
          xtreamServer: xtream.serverUrl,
          username: user,
          xtreamUser: user,
          password: pass,
          xtreamPass: pass,
          epgUrl: externalEpgUrl,
          accountInfo: {
            username: accInfo?.username || user,
            status: accInfo?.status || 'Active',
            expDate: expFormatted,
            isTrial: accInfo?.isTrial || 'No',
            activeCons: String(accInfo?.activeCons || '0'),
            createdAt: createdFormatted,
            maxConnections: String(accInfo?.maxConnections || '1'),
            serverUrl: xtream.serverUrl
          }
        };
      }

      if (profileMeta && selectedAvatar) {
        profileMeta.avatar = selectedAvatar;
      }
      await this.processLoadedM3u(parsedOrM3u, listName, null, externalEpgUrl, profileMeta);
      this.closeModal(this.dom.modalImport);
    } catch (err) {
      this.dom.importStatusMsg.textContent = err.message;
      this.addAppNotification('error', i18n.get('errorNetwork'), err.message);
    } finally {
      this.dom.btnSubmitImport.disabled = false;
    }
  }

  async processLoadedM3u(m3uContent, name, embeddedXmltv = null, externalEpgUrl = null, profileMeta = null, options = {}) {
    const background = Boolean(options?.background);
    const maxM3uItems = this.isLowMemoryDevice() ? 25000 : 0;
    const parsed = (m3uContent && typeof m3uContent === 'object' && Array.isArray(m3uContent.items))
      ? m3uContent
      : M3UParser.parse(m3uContent, { maxItems: maxM3uItems });
    if (!parsed.items || parsed.items.length === 0) {
      throw new Error(i18n.get('errorM3uEmpty'));
    }

    const cfg = storage.getSettings();
    const isDesktop = Boolean(window.chrome?.webview);
    const profileId = profileMeta?.id || ('prof_' + Date.now());
    const profileName = profileMeta?.name || name || 'Perfil';

    const useEmbeddedEpg = profileMeta?.useEmbeddedEpg !== undefined
      ? Boolean(profileMeta.useEmbeddedEpg)
      : (!background ? this.dom.useEmbeddedEpgCheck?.checked !== false : true);
    const embeddedEpgUrl = parsed.epgUrl || profileMeta?.embeddedEpgUrl || null;
    const primaryEpgUrl = externalEpgUrl || profileMeta?.epgUrl || (useEmbeddedEpg ? embeddedEpgUrl : null) || null;

    const profile = {
      ...profileMeta,
      id: profileId,
      name: profileName,
      type: profileMeta?.type || 'm3u_file',
      sourceInfo: profileMeta?.sourceInfo || name || 'Lista M3U',
      streamMode: profileMeta?.streamMode || this.dom.streamModeSelect?.value || 'auto',
      playerEngine: profileMeta?.playerEngine || this.dom.playerEngineSelect?.value || (isDesktop ? 'vlc' : 'hls'),
      corsProxy: profileMeta?.corsProxy || cfg.corsProxy || '',
      autoRefresh: profileMeta?.autoRefresh ?? cfg.autoRefresh ?? false,
      autoRefreshIntervalHours: profileMeta?.autoRefreshIntervalHours ?? cfg.autoRefreshIntervalHours ?? 24,
      useEmbeddedEpg,
      embeddedEpgUrl,
      epgUrl: primaryEpgUrl,
      externalEpgUrl: externalEpgUrl || (useEmbeddedEpg ? embeddedEpgUrl : ''),
      accountInfo: profileMeta?.accountInfo || {
        username: profileName,
        status: 'Active',
        expDate: i18n.get('accNoExpiration'),
        isTrial: 'No',
        activeCons: '0',
        createdAt: new Date().toLocaleDateString('pt-BR'),
        maxConnections: '5'
      },
      summary: parsed.summary,
      sectionUpdatedAt: { [ItemType.LIVE]: Date.now(), [ItemType.MOVIE]: Date.now(), [ItemType.SERIES]: Date.now() },
      updatedAt: Date.now(),
      playlistUpdatedAt: Date.now(),
      createdAt: profileMeta?.createdAt || Date.now()
    };

    storage.saveProfile(profile);
    if (!background || !storage.getActiveProfileId()) {
      storage.setActiveProfileId(profile.id);
    }
    const isStillActive = storage.getActiveProfileId() === profile.id;

    // Seed / sync ranked EPG sources without overriding user order or re-enabling disabled embedded EPG
    const existingSources = Array.isArray(storage.getEpgSources(profile.id)) ? [...storage.getEpgSources(profile.id)] : [];
    const extTrim = String(externalEpgUrl || '').trim();
    const embTrim = String(embeddedEpgUrl || '').trim();
    if (extTrim && !existingSources.some(s => s.url === extTrim)) {
      const extEntry = { url: extTrim, enabled: true, status: 'pending', channels: 0, isEmbedded: Boolean(embTrim && extTrim === embTrim) };
      if (existingSources.length === 0) existingSources.push(extEntry);
      else existingSources.unshift(extEntry);
    }
    if (embTrim) {
      const embItem = existingSources.find(s => s.url === embTrim);
      if (embItem) {
        embItem.isEmbedded = true;
        if (!useEmbeddedEpg) {
          embItem.enabled = false;
          embItem.status = 'disabled';
          embItem.channels = 0;
        }
      } else if (useEmbeddedEpg) {
        existingSources.push({ url: embTrim, enabled: true, status: 'pending', channels: 0, isEmbedded: true });
      }
    }
    storage.saveEpgSources(existingSources, profile.id);

    const nextPlaylist = {
      name: profileName,
      items: parsed.items,
      epgUrl: useEmbeddedEpg ? profile.epgUrl : (extTrim || null),
      summary: parsed.summary
    };

    await storage.savePlaylist(nextPlaylist, profile.id);

    if (!background || isStillActive) {
      this.playlist = nextPlaylist;
      this._loadedProfileId = profile.id;
      if (this.dom.headerProfileName) {
        this.dom.headerProfileName.textContent = profile.name;
      }
      this._syncProfileAvatarUi(profile);
    }

    if (embeddedXmltv && useEmbeddedEpg) {
      await storage.saveEpg(embeddedXmltv, profile.id);
      if (!background || isStillActive) {
        this.epg.parse(embeddedXmltv);
        this._loadedEpgProfileId = profile.id;
        this._loadedEpgUpdatedAt = Date.now();
        this._applyEpgUpdateToUi?.();
      }
    } else if (!options?.deferEpgSync && this.getResolvedEpgSources(profile.id).some(s => s.enabled !== false)) {
      setTimeout(() => {
        this.refreshAllEpgSources({ background, profileId: profile.id });
      }, 300);
    }

    if (!background) {
      this.navigateToScreen('home');
    } else if (isStillActive && this.activeScreen === 'home') {
      this.renderHomeHub();
    }
  }

  async fetchAndParseEpg(epgUrl, profileId = null, options = {}) {
    const background = Boolean(options?.background);
    const targetProfileId = profileId || storage.getActiveProfileId();
    try {
      if (!background && this.dom.epgStatusBadge) this.dom.epgStatusBadge.textContent = 'Carregando EPG...';
      const xml = await fetchRemoteText(epgUrl);
      if (xml && xml.includes('<tv')) {
        await storage.saveEpg(xml, targetProfileId);
        if (!background || targetProfileId === storage.getActiveProfileId()) {
          this.epg.parse(xml);
          this._loadedEpgProfileId = targetProfileId;
          this._loadedEpgUpdatedAt = Date.now();
          this._applyEpgUpdateToUi?.();
          const totalProgs = Array.from(this.epg.programmes.values()).reduce((acc, p) => acc + p.length, 0);
          if (this.dom.epgStatusBadge) this.dom.epgStatusBadge.textContent = `EPG: ${totalProgs} progs`;
          if (!background) {
            this.addAppNotification('success', i18n.get('notifEpgLoaded'), i18n.get('epgChannelsFound', { count: this.epg.channels.size }));
          }
        }
      }
    } catch (e) {
      if (!background) {
        if (this.dom.epgStatusBadge) this.dom.epgStatusBadge.textContent = 'EPG Indisponível';
        this.addAppNotification('warning', i18n.get('notifEpgFailed'), e.message || '');
      }
    }
  }

  // =====================================================
  // ACCOUNT INFO (SCREEN 4 - LIVE REFRESH)
  // =====================================================
  async openAccountModal(targetProfile = null) {
    const prof = targetProfile || storage.getActiveProfile();
    this._activeAccountModalProfile = prof;
    this.renderAccountModalFields(prof);
    this.openModal(this.dom.modalAccount);

    const activeProf = storage.getActiveProfile();
    const isActiveProf = !targetProfile || (prof && activeProf && prof.id === activeProf.id);
    const candidateItems = isActiveProf ? (this.playlist?.items || []) : [];
    const creds = prof ? XtreamApi.extractCredentialsFromM3u(prof, candidateItems) : null;

    if (prof && creds) {
      const reqId = (this._accountRefreshSeq = (this._accountRefreshSeq || 0) + 1);
      this.dom.accRefreshSpinner?.classList.remove('hidden');
      try {
        const cfg = storage.getSettings();
        const localProxyPrefix = (typeof window !== 'undefined' && typeof window.__fluiLocalProxyUrl === 'string' && window.__fluiLocalProxyUrl.trim())
          ? (window.__fluiLocalProxyUrl.trim().endsWith('/') ? window.__fluiLocalProxyUrl.trim() : `${window.__fluiLocalProxyUrl.trim()}/`)
          : '';
        const effectiveCorsProxy = (prof.corsProxy || cfg.corsProxy || '').trim() || (localProxyPrefix ? `${localProxyPrefix}proxy?url=` : '');
        const xtream = new XtreamApi(creds.server, creds.user, creds.pass, effectiveCorsProxy);
        const auth = await xtream.authenticate();

        if (auth?.success && (auth.accountInfo || auth.user)) {
          const info = auth.accountInfo || auth.user;
          const locale = i18n.currentLanguage || 'pt-BR';
          const expMs = Number.isFinite(info.expDateTimestamp)
            ? info.expDateTimestamp
            : (info.expDate instanceof Date ? info.expDate.getTime() : null);
          const createdMs = info.createdAt instanceof Date ? info.createdAt.getTime() : null;
          const expFormatted = expMs
            ? new Date(expMs).toLocaleDateString(locale, { day: '2-digit', month: 'short', year: 'numeric' })
            : i18n.get('accStatusActive');
          const createdFormatted = createdMs
            ? new Date(createdMs).toLocaleDateString(locale, { day: '2-digit', month: 'short', year: 'numeric' })
            : '-';

          prof.accountInfo = {
            ...(prof.accountInfo || {}),
            username: info.username || creds.user,
            status: info.status || 'Active',
            expDate: expFormatted,
            expDateTimestamp: expMs,
            expDateRaw: info.expDateRaw,
            isTrial: info.isTrial || 'No',
            activeCons: String(info.activeCons || '0'),
            createdAt: createdFormatted,
            createdAtTimestamp: createdMs,
            maxConnections: String(info.maxConnections || '1'),
            serverUrl: creds.server,
            allowedOutputFormats: Array.isArray(info.allowedOutputFormats) ? info.allowedOutputFormats : [],
            message: String(info.message || '').trim(),
            serverHost: info.serverHost || '',
            serverProtocol: info.serverProtocol || '',
            serverPort: info.serverPort || '',
            serverHttpsPort: info.serverHttpsPort || '',
            serverTimezone: info.serverTimezone || '',
            serverTimeNow: info.serverTimeNow || '',
            serverPanel: info.serverPanel || ''
          };
          storage.saveProfile(prof);
          if (this._accountRefreshSeq === reqId) {
            this.renderAccountModalFields(prof);
          }

          if (expMs && (expMs - Date.now()) < 7 * 86400000) {
            this.addAppNotification('warning', i18n.get('notifExpirySoon'), `${prof.name} — ${expFormatted}`);
          }
        }
      } finally {
        if (this._accountRefreshSeq === reqId) {
          this.dom.accRefreshSpinner?.classList.add('hidden');
        }
      }
    }
  }

  renderAccountModalFields(prof) {
    const locale = i18n.currentLanguage || 'pt-BR';
    const acc = prof?.accountInfo || {
      username: prof?.name || 'Eu',
      status: 'Active',
      expDate: i18n.get('accNoExpiration'),
      isTrial: 'No',
      activeCons: '0',
      createdAt: new Date().toLocaleDateString(locale),
      maxConnections: '5'
    };
    const rawStatus = String(acc.status || 'Active').trim();
    const statusLower = rawStatus.toLowerCase();
    const statusLabel = statusLower === 'active'
      ? i18n.get('accStatusActive')
      : (statusLower === 'expired' ? i18n.get('accStatusExpired') : rawStatus);

    if (this.dom.accUsername) this.dom.accUsername.textContent = acc.username || prof?.name || '-';
    if (this.dom.accStatus) {
      this.dom.accStatus.textContent = statusLabel;
      this.dom.accStatus.className = `status-pill ${statusLower === 'active' ? 'status-pill--active' : 'status-pill--expired'}`;
    }

    const parsedRawExp = acc.expDateRaw ? parseInt(acc.expDateRaw, 10) : NaN;
    const expMs = Number.isFinite(acc.expDateTimestamp)
      ? acc.expDateTimestamp
      : (Number.isFinite(parsedRawExp) && parsedRawExp > 0 ? parsedRawExp * 1000 : null);
    if (this.dom.accExpDate) {
      this.dom.accExpDate.classList.remove('is-expiring-soon', 'is-expired');
      if (expMs) {
        const daysLeft = Math.ceil((expMs - Date.now()) / 86400000);
        const dateStr = new Date(expMs).toLocaleDateString(locale, { day: '2-digit', month: 'short', year: 'numeric' });
        if (daysLeft <= 0) {
          this.dom.accExpDate.textContent = `${dateStr} (${i18n.get('accExpired')})`;
          this.dom.accExpDate.classList.add('is-expired');
        } else if (daysLeft < 7) {
          this.dom.accExpDate.textContent = `${dateStr} (${i18n.get('accDaysRemaining', { days: daysLeft })})`;
          this.dom.accExpDate.classList.add('is-expiring-soon');
        } else {
          this.dom.accExpDate.textContent = `${dateStr} (${i18n.get('accDaysRemaining', { days: daysLeft })})`;
        }
      } else if (String(acc.expDate || '').toLowerCase() === 'active') {
        this.dom.accExpDate.textContent = i18n.get('accStatusActive');
      } else {
        this.dom.accExpDate.textContent = acc.expDate || i18n.get('accNoExpiration');
      }
    }

    const trialRaw = acc.isTrial;
    const isTrialBool = trialRaw === true || trialRaw === 1 || String(trialRaw || '').trim().toLowerCase() === '1' || String(trialRaw || '').trim().toLowerCase() === 'yes';
    if (this.dom.accTrial) this.dom.accTrial.textContent = isTrialBool ? i18n.get('accYes') : i18n.get('accNo');
    if (this.dom.accActiveCons) this.dom.accActiveCons.textContent = acc.activeCons || '0';
    if (this.dom.accCreatedAt) {
      this.dom.accCreatedAt.textContent = Number.isFinite(acc.createdAtTimestamp)
        ? new Date(acc.createdAtTimestamp).toLocaleDateString(locale, { day: '2-digit', month: 'short', year: 'numeric' })
        : (acc.createdAt || '-');
    }
    if (this.dom.accMaxCons) this.dom.accMaxCons.textContent = acc.maxConnections || '1';

    const setOptionalRow = (rowEl, valEl, value) => {
      const text = String(value || '').trim();
      if (valEl) valEl.textContent = text;
      if (rowEl) rowEl.classList.toggle('hidden', !text);
    };

    const formatsText = Array.isArray(acc.allowedOutputFormats) && acc.allowedOutputFormats.length > 0
      ? acc.allowedOutputFormats.map(f => String(f || '').trim().toUpperCase()).filter(Boolean).join(', ')
      : '';
    setOptionalRow(this.dom.accRowFormats, this.dom.accFormats, formatsText);

    let serverText = '';
    if (acc.serverHost) {
      const portParts = [];
      if (acc.serverPort) portParts.push(`HTTP:${acc.serverPort}`);
      if (acc.serverHttpsPort) portParts.push(`HTTPS:${acc.serverHttpsPort}`);
      const suffix = portParts.length > 0
        ? ` (${portParts.join(' / ')})`
        : (acc.serverProtocol ? ` (${String(acc.serverProtocol).toUpperCase()})` : '');
      serverText = `${acc.serverHost}${suffix}`;
    }
    setOptionalRow(this.dom.accRowServer, this.dom.accServer, serverText);

    const timeNowShort = acc.serverTimeNow
      ? String(acc.serverTimeNow).trim().replace(/^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}):\d{2}$/, '$1')
      : '';
    const tzText = [acc.serverTimezone, timeNowShort].map(s => String(s || '').trim()).filter(Boolean).join(' • ');
    setOptionalRow(this.dom.accRowTimezone, this.dom.accTimezone, tzText);

    setOptionalRow(this.dom.accRowPanel, this.dom.accPanel, acc.serverPanel || '');

    const activeProf = storage.getActiveProfile();
    const isActiveProf = !prof || (activeProf && prof.id === activeProf.id);
    const summary = (isActiveProf && this.playlist?.summary) ? this.playlist.summary : (prof?.summary || null);
    const catalogParts = [];
    if (summary) {
      if (summary.live > 0) catalogParts.push(`${summary.live} ${i18n.get('accChannels')}`);
      if (summary.movies > 0) catalogParts.push(`${summary.movies} ${i18n.get('navMovies')}`);
      if (summary.series > 0) catalogParts.push(`${summary.series} ${i18n.get('navSeries')}`);
    }
    setOptionalRow(this.dom.accRowCatalog, this.dom.accCatalog, catalogParts.join(' • '));

    setOptionalRow(this.dom.accRowMessage, this.dom.accMessage, acc.message || '');
  }

  async handleProfileLogout() {
    const activeProf = storage.getActiveProfile();
    if (activeProf && confirm(`Deseja sair do perfil "${activeProf.name}"?`)) {
      if (this._loadedProfileId === activeProf.id) this._loadedProfileId = null;
      if (this._loadedEpgProfileId === activeProf.id) this._loadedEpgProfileId = null;
      await storage.deleteProfile(activeProf.id);
      this.closeModal(this.dom.modalAccount);
      const remaining = storage.getProfiles();
      if (remaining.length > 0) {
        await this.switchProfile(remaining[0].id);
      } else {
        this.stopPlayback();
        this.playlist = { items: [], summary: { total: 0, live: 0, movies: 0, series: 0 }, name: '' };
        this._loadedProfileId = null;
        this._loadedEpgProfileId = null;
    this._loadedEpgUpdatedAt = 0;
    this._epgRefreshPromises = new Map();
        this.navigateToScreen('empty');
      }
    }
  }

  // =====================================================
  // PROFILES & EDIT PROFILE (NORMALIZED XTREAM FIELDS)
  // =====================================================
  _buildProfileSubText(profile) {
    const acc = profile?.accountInfo || {};
    const statusText = acc.status || '';
    const expText = acc.expDate ? `${i18n.get('homeExpiration')}: ${acc.expDate}` : '';
    const consText = acc.maxConnections ? `${acc.activeCons || '0'}/${acc.maxConnections}` : '';
    return [profile?.sourceInfo, statusText, expText, consText].filter(Boolean).join(' • ');
  }

  updateProfileCardSyncUi(profileId) {
    if (!this.dom.profilesGrid || !profileId) return;
    const prof = storage.getProfiles().find(p => p.id === profileId);
    const subEl = Array.from(this.dom.profilesGrid.querySelectorAll('[data-profile-sub]'))
      .find(el => el.getAttribute('data-profile-sub') === profileId);
    if (!subEl) return;
    const isSyncing = this._syncingProfileIds.has(profileId);
    const baseText = this._buildProfileSubText(prof);
    subEl.innerHTML = `${this.escapeHtml(baseText)}${isSyncing ? `<span class="profile-sync-badge">${this.escapeHtml(i18n.get('profileSyncingBadge'))}</span>` : ''}`;
  }

  startBackgroundProfilesSync() {
    const profiles = storage.getProfiles();
    const tasks = [];
    for (const p of profiles) {
      if (!storage.shouldRefreshProfile(p)) continue;
      if (this._syncingProfileIds.has(p.id)) continue;
      this._syncingProfileIds.add(p.id);
      this.updateProfileCardSyncUi(p.id);
      const task = this.reloadRemoteProfileData(p, { silent: true, background: true })
        .catch(() => {})
        .finally(() => {
          this._syncingProfileIds.delete(p.id);
          this.updateProfileCardSyncUi(p.id);
        });
      tasks.push(task);
    }
    return Promise.allSettled(tasks);
  }

  _defaultProfileAvatarSvg(size = 15) {
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>`;
  }

  _syncProfileAvatarUi(profile) {
    const el = this.dom.headerProfileAvatar;
    if (!el) return;
    const src = resolveProfileAvatarSrc(profile?.avatar);
    if (src) {
      el.innerHTML = `<img src="${this.escapeHtml(src)}" alt="" class="profile-avatar-badge-img" decoding="async" />`;
    } else {
      el.innerHTML = this._defaultProfileAvatarSvg(15);
    }
  }

  _renderAvatarPicker(container, groupName, selectedAvatarId = '') {
    if (!container) return;
    const current = resolveProfileAvatarSrc(selectedAvatarId) ? String(selectedAvatarId).trim() : '';
    const isDefault = !current;
    const optionsHtml = [
      `<label class="avatar-option ${isDefault ? 'is-selected' : ''}" title="${this.escapeHtml(i18n.get('profileAvatarDefault'))}">
        <input class="sr-only-radio" type="radio" name="${this.escapeHtml(groupName)}" value="" ${isDefault ? 'checked' : ''} />
        ${this._defaultProfileAvatarSvg(24)}
        <span class="avatar-option-check" aria-hidden="true">✓</span>
      </label>`,
      ...PROFILE_AVATARS.map(av => {
        const label = i18n.get(av.labelKey);
        const checked = current === av.id || current === av.src;
        return `<label class="avatar-option ${checked ? 'is-selected' : ''}" title="${this.escapeHtml(label)}">
          <input class="sr-only-radio" type="radio" name="${this.escapeHtml(groupName)}" value="${this.escapeHtml(av.id)}" ${checked ? 'checked' : ''} />
          <img src="${this.escapeHtml(av.src)}" alt="${this.escapeHtml(label)}" class="avatar-option-img" width="64" height="64" loading="lazy" decoding="async" />
          <span class="avatar-option-check" aria-hidden="true">✓</span>
        </label>`;
      })
    ].join('');
    container.innerHTML = optionsHtml;
    const syncSelected = () => {
      container.querySelectorAll('.avatar-option').forEach(opt => {
        const input = opt.querySelector('input[type="radio"]');
        opt.classList.toggle('is-selected', Boolean(input?.checked));
      });
    };
    container.querySelectorAll('input[type="radio"]').forEach(input => {
      input.addEventListener('change', syncSelected);
    });
    if (!container.dataset.wheelBound) {
      container.dataset.wheelBound = '1';
      container.addEventListener('wheel', (e) => {
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && container.scrollWidth > container.clientWidth) {
          e.preventDefault();
          container.scrollLeft += e.deltaY;
        }
      }, { passive: false });
    }
    const selectedEl = container.querySelector('.avatar-option.is-selected');
    if (typeof selectedEl?.scrollIntoView === 'function') {
      selectedEl.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }
  }

  _getSelectedAvatarFromPicker(container) {
    if (!container) return '';
    const checked = container.querySelector('input[type="radio"]:checked');
    return checked ? String(checked.value || '').trim() : '';
  }

  openProfilesModal(options = {}) {
    const profiles = storage.getProfiles();
    const activeId = storage.getActiveProfileId();
    const isStartup = Boolean(options?.isStartup);
    if (this.dom.modalProfilesTitle) {
      const titleKey = isStartup ? 'chooseProfileTitle' : 'listPlaylist';
      this.dom.modalProfilesTitle.setAttribute('data-i18n', titleKey);
      this.dom.modalProfilesTitle.textContent = i18n.get(titleKey);
    }
    if (this.dom.btnCloseProfiles) {
      this.dom.btnCloseProfiles.style.display = (isStartup && (this.activeScreen === 'empty' || !this.playlist?.items || this.playlist.items.length === 0)) ? 'none' : '';
    }
    if (!this.dom.profilesGrid) return;

    if (profiles.length === 0) {
      this.dom.profilesGrid.innerHTML = `<div style="grid-column: 1 / -1; padding: 2rem; text-align: center; color: var(--text-secondary);">Nenhum perfil cadastrado.</div>`;
    } else {
      this.dom.profilesGrid.innerHTML = profiles.map(p => {
        const isActive = p.id === activeId;
        const isSyncing = this._syncingProfileIds.has(p.id);
        const subText = this._buildProfileSubText(p);
        const avatarSrc = resolveProfileAvatarSrc(p.avatar);
        const avatarHtml = avatarSrc
          ? `<img src="${this.escapeHtml(avatarSrc)}" alt="" class="profile-card-avatar-img" width="96" height="96" decoding="async" />`
          : this._defaultProfileAvatarSvg(42);
        return `
          <article class="profile-card ${isActive ? 'active-profile' : ''}" data-profile-id="${this.escapeHtml(p.id)}" tabindex="0">
            <div class="profile-card-icon">${avatarHtml}</div>
            <div class="profile-card-details">
              <div class="profile-card-title">
                <span class="profile-card-name">${this.escapeHtml(p.name)}</span>
                ${isActive ? `<span class="profile-tag-active">${this.escapeHtml(i18n.get('profileActiveBadge'))}</span>` : ''}
              </div>
              <div class="profile-card-sub" data-profile-sub="${this.escapeHtml(p.id)}">${this.escapeHtml(subText)}${isSyncing ? `<span class="profile-sync-badge">${this.escapeHtml(i18n.get('profileSyncingBadge'))}</span>` : ''}</div>
            </div>
            <div class="profile-card-actions">
              <button class="btn-icon btn-profile-info" data-info-id="${this.escapeHtml(p.id)}" title="${this.escapeHtml(i18n.get('btnAccountInfo'))}" aria-label="${this.escapeHtml(i18n.get('btnAccountInfo'))}">ℹ</button>
              <button class="btn-icon btn-profile-edit" data-edit-id="${this.escapeHtml(p.id)}" title="${this.escapeHtml(i18n.get('btnEditProfile'))}" aria-label="${this.escapeHtml(i18n.get('btnEditProfile'))}">✎</button>
              <button class="btn-icon btn-profile-del" data-del-id="${this.escapeHtml(p.id)}" title="${this.escapeHtml(i18n.get('btnDeleteProfile'))}" aria-label="${this.escapeHtml(i18n.get('btnDeleteProfile'))}" style="color: var(--error-red);">✕</button>
            </div>
          </article>
        `;
      }).join('');

      this.dom.profilesGrid.querySelectorAll('.profile-card').forEach(card => {
        card.addEventListener('click', async (e) => {
          if (e.target.closest('.profile-card-actions')) return;
          await this.switchProfile(card.getAttribute('data-profile-id'));
        });
        card.addEventListener('keydown', async (e) => {
          if (e.target !== card) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            await this.switchProfile(card.getAttribute('data-profile-id'));
          }
        });
      });
      this.dom.profilesGrid.querySelectorAll('.btn-profile-info').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const p = profiles.find(x => x.id === btn.getAttribute('data-info-id'));
          this.closeModal(this.dom.modalProfiles);
          this.openAccountModal(p);
        });
      });
      this.dom.profilesGrid.querySelectorAll('.btn-profile-edit').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          this.closeModal(this.dom.modalProfiles);
          this.openEditProfileModal(btn.getAttribute('data-edit-id'));
        });
      });
      this.dom.profilesGrid.querySelectorAll('.btn-profile-del').forEach(btn => {
        btn.addEventListener('click', async (e) => {
          e.stopPropagation();
          if (confirm(i18n.get('confirmDeleteProfile'))) {
            const deletedId = btn.getAttribute('data-del-id');
            if (this._loadedProfileId === deletedId) this._loadedProfileId = null;
            if (this._loadedEpgProfileId === deletedId) this._loadedEpgProfileId = null;
            await storage.deleteProfile(deletedId);
            const remaining = storage.getProfiles();
            if (remaining.length > 0) await this.switchProfile(remaining[0].id);
            else {
              this.stopPlayback();
              this.playlist = { items: [], summary: { total: 0, live: 0, movies: 0, series: 0 }, name: '' };
              this._loadedProfileId = null;
              this._loadedEpgProfileId = null;
              this._loadedEpgUpdatedAt = 0;
              this._epgRefreshPromises = new Map();
              this._syncProfileAvatarUi(null);
              this.navigateToScreen('empty');
            }
            this.openProfilesModal();
          }
        });
      });
    }
    this.openModal(this.dom.modalProfiles);
    const preferredCard = this.dom.profilesGrid.querySelector('.profile-card.active-profile, .profile-card');
    if (preferredCard && typeof preferredCard.focus === 'function') {
      preferredCard.focus();
    }
  }

  _loadingTick(ms = 30) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  showProfileLoading(profile) {
    if (!this.dom.profileLoadingScreen) return;
    if (this.dom.profileLoadingName) {
      this.dom.profileLoadingName.textContent = profile?.name || 'Perfil';
    }
    if (this.dom.profileLoadingAvatar) {
      const avatarSrc = resolveProfileAvatarSrc(profile?.avatar);
      if (avatarSrc) {
        this.dom.profileLoadingAvatar.innerHTML = `<img src="${this.escapeHtml(avatarSrc)}" alt="" decoding="async" />`;
      } else {
        this.dom.profileLoadingAvatar.textContent = profile?.avatar && !profile.avatar.startsWith('assets/') ? profile.avatar : '👤';
      }
    }
    this.updateProfileLoadingStatus(i18n.get('profileLoadingInit') || 'Iniciando perfil...', 15);
    this.dom.profileLoadingScreen.classList.remove('hidden', 'fade-out');
    this.setBackgroundInert(true);
  }

  updateProfileLoadingStatus(text, progressPercent = null) {
    if (this.dom.profileLoadingStatus && text) {
      this.dom.profileLoadingStatus.textContent = text;
    }
    if (this.dom.profileLoadingProgressBar && typeof progressPercent === 'number') {
      const pct = Math.max(0, Math.min(100, progressPercent));
      this.dom.profileLoadingProgressBar.style.width = `${pct}%`;
      this.dom.profileLoadingProgressBar.setAttribute('aria-valuenow', String(pct));
    }
  }

  async hideProfileLoading() {
    if (!this.dom.profileLoadingScreen) return;
    this.dom.profileLoadingScreen.classList.add('fade-out');
    await this._loadingTick(350);
    this.dom.profileLoadingScreen.classList.add('hidden');
    this.dom.profileLoadingScreen.classList.remove('fade-out');
    if (this.dom.profileLoadingProgressBar) {
      this.dom.profileLoadingProgressBar.style.width = '0%';
    }
    this.setBackgroundInert(false);
    this.scheduleFlushPendingUpdateToast();
  }

  async switchProfile(profileId) {
    if (!profileId) return;
    const prevActiveId = storage.getActiveProfileId();
    const isSameAsLastActive = Boolean(prevActiveId && prevActiveId === profileId);
    if (isSameAsLastActive && this._preloadActiveProfilePromise) {
      await this._preloadActiveProfilePromise;
    }

    const profiles = storage.getProfiles();
    const prof = profiles.find(p => p.id === profileId) || storage.getActiveProfile();
    if (!prof) return;

    const isAlreadyLoaded = this._loadedProfileId === prof.id && Array.isArray(this.playlist?.items) && this.playlist.items.length > 0;
    const needsRefresh = storage.shouldRefreshProfile(prof);

    if (isAlreadyLoaded && !needsRefresh) {
      this.closeModal(this.dom.modalProfiles);
      storage.setActiveProfileId(prof.id);
      if (this.dom.headerProfileName) {
        this.dom.headerProfileName.textContent = prof.name || 'Perfil';
      }
      this._syncProfileAvatarUi(prof);
      if (prof.streamMode && this.dom.streamModeSelect) {
        this.dom.streamModeSelect.value = prof.streamMode;
      }
      if (prof.playerEngine && this.dom.playerEngineSelect) {
        this.dom.playerEngineSelect.value = prof.playerEngine;
      }
      if (prof.playerEngine === 'hls') {
        this.ensureLocalProxyStarted();
      }
      this.ensureProfileEpgLoaded(prof, { background: true, waitMs: 0 }).catch(() => {});
      this.parentalUnlocked = false;
      this.navigateToScreen('home');
      return;
    }

    this.closeModal(this.dom.modalProfiles);
    this.showProfileLoading(prof);

    try {
      storage.setActiveProfileId(prof.id);
      if (this.dom.headerProfileName) {
        this.dom.headerProfileName.textContent = prof.name || 'Perfil';
      }
      this._syncProfileAvatarUi(prof);

      if (prof.streamMode && this.dom.streamModeSelect) {
        this.dom.streamModeSelect.value = prof.streamMode;
      }
      if (prof.playerEngine && this.dom.playerEngineSelect) {
        this.dom.playerEngineSelect.value = prof.playerEngine;
      }
      if (prof.playerEngine === 'hls') {
        this.ensureLocalProxyStarted();
      }

      this.updateProfileLoadingStatus(i18n.get('profileLoadingInit') || 'Iniciando perfil...', 20);
      await this._loadingTick(40);

      this.updateProfileLoadingStatus(i18n.get('profileLoadingReading') || 'Carregando lista de canais...', 35);
      await this._loadingTick(40);

      let saved = (this._loadedProfileId === prof.id && Array.isArray(this.playlist?.items) && this.playlist.items.length > 0)
        ? this.playlist
        : await storage.loadPlaylist(prof.id);
      if (saved?.items?.length > 0 && !prof.playlistUpdatedAt && !prof.updatedAt && saved.updatedAt) {
        prof.playlistUpdatedAt = saved.updatedAt;
        prof.updatedAt = saved.updatedAt;
        storage.saveProfile(prof);
      }
      const isRemote = prof.type === 'xtream' || prof.type === 'm3u_url';
      const hasNoItems = !saved || !saved.items || saved.items.length === 0;
      const shouldReloadRemote = storage.shouldRefreshProfile(prof);

      let didReloadRemote = false;
      if (isRemote && (hasNoItems || shouldReloadRemote)) {
        this.updateProfileLoadingStatus(
          hasNoItems ? (i18n.get('statusParsingM3u') || 'Baixando canais...') : (i18n.get('profileLoadingSyncing') || 'Sincronizando conteúdo...'),
          55
        );
        await this._loadingTick(60);
        try {
          await this.reloadRemoteProfileData(prof, { silent: true, background: false, deferEpgSync: true });
          didReloadRemote = true;
          saved = (await storage.loadPlaylist(prof.id)) || this.playlist;
        } catch (fetchErr) {
          console.warn('[ProfileLoading] Remote reload failed, falling back to cache:', fetchErr);
        }
      }

      this.updateProfileLoadingStatus(i18n.get('profileLoadingProcessing') || 'Processando categorias e canais...', 75);
      await this._loadingTick(40);

      if (saved && saved.items && saved.items.length > 0) {
        if (!saved.items[0]?.id) {
          M3UParser.ensureUniqueItemIds(saved.items);
        }
        this.playlist = saved;
        this._loadedProfileId = prof.id;
      } else if (this.playlist && this.playlist.items && this.playlist.items.length > 0 && storage.getActiveProfileId() === prof.id) {
        // Already populated by reloadRemoteProfileData
        this._loadedProfileId = prof.id;
      } else {
        this.playlist = { items: [], summary: { total: 0, live: 0, movies: 0, series: 0 }, name: prof.name || '' };
        this._loadedProfileId = null;
      }

      this.updateProfileLoadingStatus(i18n.get('profileLoadingEpg') || 'Carregando guia de programação (EPG)...', 88);
      await this._loadingTick(40);

      await this.ensureProfileEpgLoaded(prof, { background: true, forceRefresh: didReloadRemote, waitMs: 4500 });

      this.updateProfileLoadingStatus(i18n.get('profileLoadingReady') || 'Tudo pronto!', 100);
      await this._loadingTick(150);

      this.parentalUnlocked = false;
      if (this.playlist.items.length > 0) {
        this.navigateToScreen('home');
      } else {
        this.navigateToScreen('empty');
      }
    } catch (err) {
      console.error('[ProfileLoading] Error loading profile:', err);
      this.addAppNotification('error', i18n.get('errorNetwork') || 'Erro', err.message || 'Falha ao carregar perfil');
      this.navigateToScreen(this.playlist.items.length > 0 ? 'home' : 'empty');
    } finally {
      await this.hideProfileLoading();
    }
  }

  openEditProfileModal(profileId) {
    const profiles = storage.getProfiles();
    const prof = profiles.find(p => p.id === profileId) || storage.getActiveProfile();
    if (!prof || !this.dom.modalEditProfile) return;

    this.dom.editProfileId.value = prof.id;
    this.dom.editProfileType.value = prof.type || 'm3u_file';
    this.dom.inputEditProfileName.value = prof.name || '';
    this._renderAvatarPicker(this.dom.editAvatarPicker, 'edit-profile-avatar', prof.avatar || '');

    if (prof.type === 'xtream') {
      this.dom.editSectionXtream?.classList.remove('hidden');
      this.dom.editSectionM3uUrl?.classList.add('hidden');
      this.dom.inputEditXtreamServer.value = prof.url || prof.serverUrl || prof.xtreamServer || prof.accountInfo?.serverUrl || '';
      this.dom.inputEditXtreamUser.value = prof.username || prof.xtreamUser || prof.accountInfo?.username || '';
      this.dom.inputEditXtreamPass.value = prof.password || prof.xtreamPass || prof.accountInfo?.password || '';
      if (this.dom.btnReloadEditProfile) this.dom.btnReloadEditProfile.style.display = 'inline-flex';
    } else if (prof.type === 'm3u_url') {
      this.dom.editSectionXtream?.classList.add('hidden');
      this.dom.editSectionM3uUrl?.classList.remove('hidden');
      this.dom.inputEditM3uUrl.value = prof.url || prof.m3uUrl || '';
      if (this.dom.btnReloadEditProfile) this.dom.btnReloadEditProfile.style.display = 'inline-flex';
    } else {
      this.dom.editSectionXtream?.classList.add('hidden');
      this.dom.editSectionM3uUrl?.classList.add('hidden');
      if (this.dom.btnReloadEditProfile) this.dom.btnReloadEditProfile.style.display = 'none';
    }

    this.dom.inputEditExternalEpg.value = prof.epgUrl || '';
    if (this.dom.chkEditUseEmbeddedEpg) {
      this.dom.chkEditUseEmbeddedEpg.checked = prof.useEmbeddedEpg !== false;
    }
    this.dom.selectEditStreamMode.value = prof.streamMode || 'auto';
    if (this.dom.selectEditPlayerEngine) {
      const effectiveEngine = this._syncPlayerEngineSelect(this.dom.selectEditPlayerEngine, prof.playerEngine || 'hls');
      this.updatePlayerEngineNotice(effectiveEngine, this.dom.editPlayerEngineNotice);
    }
    if (this.dom.chkEditAutoRefresh) {
      this.dom.chkEditAutoRefresh.checked = prof.autoRefresh !== undefined
        ? Boolean(prof.autoRefresh)
        : Boolean(storage.getSettings().autoRefresh);
      const syncEditRefreshDisabled = () => {
        const isChecked = Boolean(this.dom.chkEditAutoRefresh.checked);
        if (this.dom.selectEditRefreshInterval) {
          this.dom.selectEditRefreshInterval.disabled = !isChecked;
        }
        if (this.dom.editRefreshIntervalGroup) {
          this.dom.editRefreshIntervalGroup.classList.toggle('is-disabled', !isChecked);
        }
      };
      this.dom.chkEditAutoRefresh.onchange = syncEditRefreshDisabled;
      syncEditRefreshDisabled();
    }
    if (this.dom.selectEditRefreshInterval) {
      const intervalStr = String(prof.autoRefreshIntervalHours || storage.getSettings().autoRefreshIntervalHours || 24);
      if (![...this.dom.selectEditRefreshInterval.options].some(o => o.value === intervalStr)) {
        const opt = document.createElement('option');
        opt.value = intervalStr;
        opt.textContent = `${intervalStr}h`;
        this.dom.selectEditRefreshInterval.appendChild(opt);
      }
      this.dom.selectEditRefreshInterval.value = intervalStr;
    }
    if (this.dom.editProfileAdvancedDetails) this.dom.editProfileAdvancedDetails.open = false;
    this.dom.inputEditCorsProxy.value = prof.corsProxy || '';
    this.dom.editProfileStatus.textContent = '';

    this.openModal(this.dom.modalEditProfile);
  }

  async handleSaveProfileEdit(reloadContent = false) {
    const profId = this.dom.editProfileId?.value;
    if (!profId) return;
    const prof = storage.getProfiles().find(p => p.id === profId);
    if (!prof) return;

    prof.name = this.dom.inputEditProfileName?.value.trim() || prof.name;
    if (this.dom.editAvatarPicker) {
      prof.avatar = this._getSelectedAvatarFromPicker(this.dom.editAvatarPicker);
    }
    const prevUseEmbedded = prof.useEmbeddedEpg !== false;
    const newUseEmbedded = this.dom.chkEditUseEmbeddedEpg ? Boolean(this.dom.chkEditUseEmbeddedEpg.checked) : prevUseEmbedded;
    prof.useEmbeddedEpg = newUseEmbedded;
    const newEpgUrl = this.dom.inputEditExternalEpg?.value.trim() || null;
    prof.epgUrl = newEpgUrl;
    const profSources = storage.getEpgSources(prof.id);
    if (Array.isArray(profSources) && profSources.length > 0) {
      let changed = false;
      for (const s of profSources) {
        if (s.isEmbedded || (prof.embeddedEpgUrl && s.url === prof.embeddedEpgUrl)) {
          s.isEmbedded = true;
          s.enabled = newUseEmbedded;
          if (!newUseEmbedded) {
            s.status = 'disabled';
            s.channels = 0;
          } else if (s.status === 'disabled') {
            s.status = 'pending';
          }
          changed = true;
        }
      }
      if (changed) storage.saveEpgSources(profSources, prof.id);
    }
    prof.streamMode = this.dom.selectEditStreamMode?.value || 'auto';
    prof.playerEngine = this.dom.selectEditPlayerEngine?.value || 'hls';
    if (prof.playerEngine === 'hls') {
      this.ensureLocalProxyStarted();
    }
    if (this.dom.chkEditAutoRefresh) {
      prof.autoRefresh = Boolean(this.dom.chkEditAutoRefresh.checked);
    }
    if (this.dom.selectEditRefreshInterval) {
      prof.autoRefreshIntervalHours = parseInt(this.dom.selectEditRefreshInterval.value, 10) || 24;
    }
    if (!prof.playlistUpdatedAt && prof.updatedAt) {
      prof.playlistUpdatedAt = prof.updatedAt;
    }
    prof.updatedAt = Date.now();
    prof.corsProxy = this.dom.inputEditCorsProxy?.value.trim() || '';

    let sourceChanged = false;
    if (prof.type === 'xtream') {
      const s = this.dom.inputEditXtreamServer?.value.trim() || '';
      const u = this.dom.inputEditXtreamUser?.value.trim() || '';
      const p = this.dom.inputEditXtreamPass?.value.trim() || '';
      if (s !== (prof.url || prof.xtreamServer) || u !== (prof.username || prof.xtreamUser) || p !== (prof.password || prof.xtreamPass)) {
        sourceChanged = true;
      }
      prof.url = s;
      prof.serverUrl = s;
      prof.xtreamServer = s;
      prof.username = u;
      prof.xtreamUser = u;
      prof.password = p;
      prof.xtreamPass = p;
      prof.sourceInfo = `Username : ${u}`;
      if (!prof.accountInfo) prof.accountInfo = {};
      prof.accountInfo.username = u;
      prof.accountInfo.serverUrl = s;
    } else if (prof.type === 'm3u_url') {
      const u = this.dom.inputEditM3uUrl?.value.trim() || '';
      if (u !== (prof.url || prof.m3uUrl)) sourceChanged = true;
      prof.url = u;
      prof.m3uUrl = u;
      prof.sourceInfo = `URL : ${u}`;
    }

    storage.saveProfile(prof);
    if (prof.id === storage.getActiveProfileId()) {
      if (this.dom.headerProfileName) this.dom.headerProfileName.textContent = prof.name;
      this._syncProfileAvatarUi(prof);
      if (this.dom.streamModeSelect) this.dom.streamModeSelect.value = prof.streamMode;
      if (this.dom.playerEngineSelect) this.dom.playerEngineSelect.value = prof.playerEngine;
      this.updateSettingsTileSubtitles();
    }

    if ((reloadContent || sourceChanged) && (prof.type === 'xtream' || prof.type === 'm3u_url')) {
      if (this.dom.editProfileStatus) this.dom.editProfileStatus.textContent = i18n.get('statusParsingM3u');
      try {
        await this.reloadRemoteProfileData(prof);
      } catch (err) {
        this.addAppNotification('error', i18n.get('errorNetwork'), err.message);
      }
    } else if ((newEpgUrl && newEpgUrl !== this.playlist?.epgUrl) || newUseEmbedded !== prevUseEmbedded) {
      await this.refreshAllEpgSources({ profileId: prof.id });
    }

    this.closeModal(this.dom.modalEditProfile);
    this.openProfilesModal();
  }

  // Atualiza apenas a seção clicada (live/movie/series), preservando os itens das demais.
  async refreshHomePlaylist(clickedBtn) {
    const prof = storage.getActiveProfile();
    if (!prof || !clickedBtn || this._isRefreshingPlaylist) return;
    const sections = {
      'btn-refresh-live': { type: ItemType.LIVE, label: this.dom.homeUpdatedLive },
      'btn-refresh-movies': { type: ItemType.MOVIE, label: this.dom.homeUpdatedMovies },
      'btn-refresh-series': { type: ItemType.SERIES, label: this.dom.homeUpdatedSeries }
    };
    const section = sections[clickedBtn.id];
    if (!section) return;
    const { type } = section;

    this._isRefreshingPlaylist = true;
    const hadFocus = typeof document !== 'undefined' && document.activeElement === clickedBtn;
    const buttons = [this.dom.btnRefreshLive, this.dom.btnRefreshMovies, this.dom.btnRefreshSeries].filter(Boolean);
    buttons.forEach(b => { b.disabled = true; });
    clickedBtn.classList.add('spinning');
    if (section.label) section.label.textContent = i18n.get('homeRefreshing');

    try {
      if (prof.type === 'xtream' || prof.type === 'm3u_url') {
        let parsed = null;
        if (prof.type === 'xtream') {
          const cfg = storage.getSettings();
          const xtream = new XtreamApi(
            prof.url || prof.serverUrl || prof.xtreamServer || '',
            prof.username || prof.xtreamUser || '',
            prof.password || prof.xtreamPass || '',
            prof.corsProxy || cfg.corsProxy
          );
          parsed = await this._fetchXtreamCatalogOrM3u(xtream, { sectionType: type });
        } else {
          const m3uUrl = prof.url || prof.m3uUrl;
          parsed = M3UParser.parse(await fetchRemoteText(m3uUrl), { maxItems: this.isLowMemoryDevice() ? 25000 : 0 });
        }
        if (!parsed.items || parsed.items.length === 0) throw new Error(i18n.get('errorM3uEmpty'));
        const items = FluiStreamApp.mergeSectionItems(this.playlist.items || [], parsed.items, type);
        const nextPlaylist = { name: this.playlist.name || prof.name, items, epgUrl: this.playlist.epgUrl || prof.epgUrl || null, summary: FluiStreamApp.summarizeItems(items) };
        await storage.savePlaylist(nextPlaylist, prof.id);
        this.playlist = nextPlaylist;
        this._loadedProfileId = prof.id;
        storage.saveProfile({ ...prof, summary: nextPlaylist.summary, updatedAt: Date.now(), playlistUpdatedAt: Date.now(), sectionUpdatedAt: { ...(prof.sectionUpdatedAt || {}), [type]: Date.now() } });
      } else {
        if (type === ItemType.LIVE && storage.getEpgSources(prof.id).length > 0) {
          await this.refreshAllEpgSources();
        }
        storage.saveProfile({ ...prof, updatedAt: Date.now(), sectionUpdatedAt: { ...(prof.sectionUpdatedAt || {}), [type]: Date.now() } });
      }
    } catch (err) {
      this.addAppNotification('warning', prof.name || 'FluiStream', err?.message || 'Erro ao atualizar lista');
    } finally {
      this._isRefreshingPlaylist = false;
      buttons.forEach(b => { b.disabled = false; });
      clickedBtn.classList.remove('spinning');
      this.renderHomeHub();
      if (hadFocus && !clickedBtn.disabled) {
        clickedBtn.focus({ preventScroll: true });
      }
    }
  }

  // Substitui os itens do tipo `type` pelos novos, no lugar onde estavam (ordem estável para IDs).
  static mergeSectionItems(oldItems, freshItems, type) {
    const fresh = freshItems.filter(x => x.type === type);
    const merged = [];
    let inserted = false;
    const appendFresh = () => {
      for (let i = 0; i < fresh.length; i++) {
        merged.push(fresh[i]);
      }
      inserted = true;
    };
    for (let i = 0; i < oldItems.length; i++) {
      const it = oldItems[i];
      if (it.type !== type) { merged.push(it); continue; }
      if (!inserted) appendFresh();
    }
    if (!inserted) appendFresh();
    M3UParser.ensureUniqueItemIds(merged);
    return merged;
  }

  static summarizeItems(items) {
    return {
      total: items.length,
      live: items.filter(x => x.type === ItemType.LIVE).length,
      movies: items.filter(x => x.type === ItemType.MOVIE).length,
      series: items.filter(x => x.type === ItemType.SERIES).length
    };
  }

  async reloadRemoteProfileData(prof, options = false) {
    if (!prof) return;
    const silent = typeof options === 'boolean' ? options : Boolean(options?.silent);
    const background = typeof options === 'object' && options !== null ? Boolean(options.background) : false;
    const deferEpgSync = typeof options === 'object' && options !== null ? Boolean(options.deferEpgSync) : false;
    if (prof.type === 'xtream') {
      const cfg = storage.getSettings();
      const server = prof.url || prof.serverUrl || prof.xtreamServer || '';
      const user = prof.username || prof.xtreamUser || '';
      const pass = prof.password || prof.xtreamPass || '';
      const localProxyPrefix = (typeof window !== 'undefined' && typeof window.__fluiLocalProxyUrl === 'string' && window.__fluiLocalProxyUrl.trim())
        ? (window.__fluiLocalProxyUrl.trim().endsWith('/') ? window.__fluiLocalProxyUrl.trim() : `${window.__fluiLocalProxyUrl.trim()}/`)
        : '';
      const effectiveCorsProxy = (prof.corsProxy || cfg.corsProxy || '').trim() || (localProxyPrefix ? `${localProxyPrefix}proxy?url=` : '');
      const xtream = new XtreamApi(server, user, pass, effectiveCorsProxy);
      let nextProfile = prof;
      try {
        const auth = await xtream.authenticate();
        if (auth && auth.success) {
          const accInfo = auth.accountInfo || auth.user;
          if (accInfo) {
            nextProfile = {
              ...prof,
              accountInfo: {
                ...(prof.accountInfo || {}),
                username: accInfo.username || user,
                status: accInfo.status || prof.accountInfo?.status || 'Active',
                expDate: accInfo.expDate ? accInfo.expDate.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short', year: 'numeric' }) : (prof.accountInfo?.expDate || 'Active'),
                isTrial: accInfo.isTrial ?? prof.accountInfo?.isTrial ?? 'No',
                activeCons: String(accInfo.activeCons ?? prof.accountInfo?.activeCons ?? '0'),
                maxConnections: String(accInfo.maxConnections ?? prof.accountInfo?.maxConnections ?? '1')
              }
            };
          }
        }
      } catch (_) { /* Keep cached accountInfo if only M3U endpoint responds */ }
      const catalogData = await this._fetchXtreamCatalogOrM3u(xtream);
      const xtreamEpgUrl = xtream.getEpgUrl();
      if (xtreamEpgUrl) nextProfile.embeddedEpgUrl = xtreamEpgUrl;
      const epgUrl = nextProfile.epgUrl || (nextProfile.useEmbeddedEpg !== false ? xtreamEpgUrl : null);
      await this.processLoadedM3u(catalogData, nextProfile.name, null, epgUrl, nextProfile, { background, deferEpgSync });
    } else if (prof.type === 'm3u_url') {
      const m3uContent = await fetchRemoteText(prof.url || prof.m3uUrl);
      await this.processLoadedM3u(m3uContent, prof.name, null, prof.epgUrl, prof, { background, deferEpgSync });
    }
    if (!background && (!silent || this.activeScreen === 'home')) this.renderHomeHub();
  }

  // =====================================================
  // CHANNEL CONTEXT MENU & ACTIONS (TV LONG PRESS / RIGHT CLICK)
  // =====================================================
  _clearChannelLongPressTimer() {
    if (this._channelLongPressTimer) {
      clearTimeout(this._channelLongPressTimer);
      this._channelLongPressTimer = null;
    }
  }

  activateChannelRow(row) {
    if (!row) return;
    const id = row.getAttribute('data-id');
    if (this._isSeriesGroupingActive()) {
      const series = (this.currentFilteredSeries || []).find(s => String(s.id) === String(id));
      if (series) {
        this.setMobileSidebarOpen(false);
        this.openSeriesDetailModal(series);
        return;
      }
    }
    const item = (this.currentFilteredItems || []).find(x => String(x.id) === String(id));
    if (item) {
      this.setMobileSidebarOpen(false);
      if (item.type === ItemType.MOVIE) {
        this.openMovieDetailModal(item);
      } else if (this.currentPlayingItem && String(this.currentPlayingItem.id) === String(item.id) && !this.player?.isStopped) {
        if (!this.isPlayerFullscreen()) {
          this.player?.toggleFullscreen();
        }
      } else {
        this.playChannel(item);
      }
    }
  }

  _resolveFavoriteId(entry) {
    if (!entry) return '';
    if (entry.totalSeasons) {
      return String(entry.sampleItem?.id || entry.episodes?.[0]?.id || entry.id || '');
    }
    return String(entry.id || '');
  }

  _isEntryFavorited(entry) {
    const favId = this._resolveFavoriteId(entry);
    return Boolean((favId && storage.isFavorite(favId)) || (entry?.id && storage.isFavorite(entry.id)));
  }

  _toggleEntryFavorite(entry) {
    const favId = this._resolveFavoriteId(entry);
    if (!favId) return false;
    const wasFav = this._isEntryFavorited(entry);
    if (wasFav) {
      if (storage.isFavorite(favId)) storage.toggleFavorite(favId);
      if (entry?.id && String(entry.id) !== favId && storage.isFavorite(entry.id)) {
        storage.toggleFavorite(entry.id);
      }
      return false;
    }
    return storage.toggleFavorite(favId);
  }

  _syncFavoriteUiAfterToggle(entry, isNowFav) {
    const favId = this._resolveFavoriteId(entry);
    const ids = new Set([favId, entry?.id ? String(entry.id) : ''].filter(Boolean));
    ids.forEach(targetId => {
      const safeId = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(targetId) : targetId.replace(/["\\]/g, '\\$&');
      document.querySelectorAll(`.sidebar-item-fav[data-fav-id="${safeId}"]`).forEach(star => {
        star.classList.toggle('is-fav', Boolean(isNowFav));
      });
    });

    if (this.dom.homeCountFav) {
      this.dom.homeCountFav.textContent = this._formatFavSub(storage.getFavorites().length);
    }

    if (
      this.currentView === 'favorites'
      || this.selectedGroup === '__favorites__'
      || this.selectedGroup === '__fav_movie__'
      || this.selectedGroup === '__fav_series__'
      || this.selectedGroup === '__fav_live__'
    ) {
      this.renderSidebarItems();
    }
  }

  updateDetailModalFavButton(entry = this.activeMovie || this.activeSeries) {
    const btn = this.dom.btnMediaToggleFav;
    if (!btn) return;
    const isFav = this._isEntryFavorited(entry);
    btn.classList.toggle('is-fav', isFav);
    btn.setAttribute('aria-pressed', isFav ? 'true' : 'false');
    if (this.dom.btnMediaFavLabel) {
      this.dom.btnMediaFavLabel.textContent = isFav
        ? i18n.get('channelActionRemoveFromFavorites')
        : i18n.get('channelActionAddToFavorites');
    }
  }

  toggleActiveDetailFavorite() {
    const entry = this.activeMovie || this.activeSeries;
    if (!entry) return false;
    const isNowFav = this._toggleEntryFavorite(entry);
    this.updateDetailModalFavButton(entry);
    this._syncFavoriteUiAfterToggle(entry, isNowFav);
    return isNowFav;
  }

  _getEntryWatchedState(item) {
    if (!item || (item.type === ItemType.LIVE && !item.totalSeasons)) {
      return { supported: false, isWatched: false, ids: [] };
    }
    if (item.totalSeasons) {
      const epIds = (item.episodes || []).filter(e => !e?.isLazySeriesPlaceholder && e?.id).map(e => e.id);
      if (epIds.length > 0) {
        return { supported: true, isWatched: storage.areAllWatched(epIds), ids: epIds };
      }
      return { supported: true, isWatched: Boolean(item.id && storage.isWatched(item.id)), ids: item.id ? [item.id] : [] };
    }
    return { supported: true, isWatched: Boolean(item.id && storage.isWatched(item.id)), ids: item.id ? [item.id] : [] };
  }

  _updateChannelActionsWatchedButton(isWatched, visible = true) {
    const btn = this.dom.btnChannelActionToggleWatched;
    if (!btn) return;
    btn.classList.toggle('hidden', !visible);
    btn.classList.toggle('is-watched', Boolean(isWatched));
    btn.setAttribute('aria-pressed', isWatched ? 'true' : 'false');
    if (this.dom.channelActionWatchedText) {
      this.dom.channelActionWatchedText.textContent = isWatched
        ? i18n.get('btnUnmarkWatched')
        : i18n.get('btnMarkWatched');
    }
  }

  openChannelActionsModal(id, targetRow = null) {
    if (!id) return;
    this._clearChannelLongPressTimer();
    this._channelLongPressFired = true;
    this._suppressChannelClickUntil = Date.now() + 600;
    const item = (this.currentFilteredItems || []).find(x => String(x.id) === String(id))
      || (this.playlist.items || []).find(x => String(x.id) === String(id))
      || (this.currentFilteredSeries || []).find(s => String(s.id) === String(id));
    if (!item) return;

    this._activeChannelActionId = String(id);
    this._activeChannelActionItem = item;
    const safeId = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(String(id)) : String(id).replace(/["\\]/g, '\\$&');
    this._activeChannelActionRow = targetRow || document.querySelector(`.sidebar-item-row[data-id="${safeId}"]`);

    const isFav = this._isEntryFavorited(item);
    const isSeries = Boolean(item.totalSeasons || item.type === ItemType.SERIES);
    const logoUrl = this._getCachedPoster?.(item, isSeries) || M3UParser.normalizeLogoUrl(item.logo) || 'assets/logo.svg';

    let subText = item.group || '';
    if (item.type === ItemType.LIVE) {
      const curProg = this.epg?.getCurrentProgram?.(item.tvgId, item.name);
      if (curProg?.title) subText = curProg.title;
    } else if (item.totalSeasons) {
      const sText = item.totalSeasons === 1 ? i18n.get('seasonLabel', { num: 1 }) : i18n.get('seasonsCount', { count: item.totalSeasons });
      const epText = i18n.get('episodesCount', { count: item.totalEpisodes });
      subText = `${sText} • ${epText}`;
    }

    if (this.dom.channelActionsLogo) {
      this.dom.channelActionsLogo.referrerPolicy = 'no-referrer';
      this.dom.channelActionsLogo.src = logoUrl;
    }
    if (this.dom.channelActionsName) {
      this.dom.channelActionsName.textContent = item.seriesTitle || item.name || '';
    }
    if (this.dom.channelActionsSub) {
      this.dom.channelActionsSub.textContent = subText;
    }

    this._updateChannelActionsFavButton(isFav);
    const ws = this._getEntryWatchedState(item);
    this._updateChannelActionsWatchedButton(ws.isWatched, ws.supported);
    this.openModal(this.dom.modalChannelActions);
  }

  _updateChannelActionsFavButton(isFav) {
    if (!this.dom.btnChannelActionToggleFav) return;
    this.dom.btnChannelActionToggleFav.classList.toggle('is-fav', Boolean(isFav));
    if (this.dom.channelActionFavStar) {
      this.dom.channelActionFavStar.textContent = '★';
      this.dom.channelActionFavStar.classList.toggle('is-fav', Boolean(isFav));
    }
    if (this.dom.channelActionFavText) {
      this.dom.channelActionFavText.textContent = Boolean(isFav)
        ? i18n.get('channelActionRemoveFromFavorites')
        : i18n.get('channelActionAddToFavorites');
    }
  }

  // =====================================================
  // SERIES MODAL & PLAYBACK
  // =====================================================
  closeInlineTrailer() {
    if (this.dom.movieTrailerFrameWrap) this.dom.movieTrailerFrameWrap.innerHTML = '';
    this.dom.movieTrailerBox?.classList.add('hidden');
  }

  _buildActiveXtreamApi() {
    const prof = storage.getActiveProfile();
    if (!prof) return null;
    const creds = XtreamApi.extractCredentialsFromM3u(prof, this.playlist?.items || []);
    const server = creds?.server || prof.xtream?.server || prof.url || prof.serverUrl || prof.xtreamServer || '';
    const user = creds?.user || prof.xtream?.user || prof.username || prof.xtreamUser || '';
    const pass = creds?.pass || prof.xtream?.pass || prof.password || prof.xtreamPass || '';
    if (!creds && prof.type !== 'xtream') return null;
    if (!server || !user || !pass) return null;
    const cfg = storage.getSettings();
    const localProxyPrefix = (typeof window !== 'undefined' && typeof window.__fluiLocalProxyUrl === 'string' && window.__fluiLocalProxyUrl.trim())
      ? (window.__fluiLocalProxyUrl.trim().endsWith('/') ? window.__fluiLocalProxyUrl.trim() : `${window.__fluiLocalProxyUrl.trim()}/`)
      : '';
    const effectiveCorsProxy = (prof.corsProxy || cfg.corsProxy || '').trim() || (localProxyPrefix ? `${localProxyPrefix}proxy?url=` : '');
    return new XtreamApi(server, user, pass, effectiveCorsProxy);
  }

  setDetailModalLoading(isLoading) {
    const busy = Boolean(isLoading);
    if (this.dom.modalSeries) {
      this.dom.modalSeries.setAttribute('aria-busy', busy ? 'true' : 'false');
    }
    const spinnerEl = this.dom.seriesDescLoading?.querySelector?.('progress.loading-spinner');
    if (spinnerEl) {
      spinnerEl.setAttribute('aria-label', i18n.get('loading') || 'Carregando...');
    }
    this.dom.seriesDescLoading?.classList.toggle('hidden', !busy);
    this.dom.seriesDesc?.classList.toggle('hidden', busy);
  }

  async openSeriesDetailModal(series) {
    if (!series) return;
    const loadToken = (this._detailModalLoadToken || 0) + 1;
    this._detailModalLoadToken = loadToken;
    this.activeSeries = series;
    this.activeMovie = null;
    this.activeMovieMeta = null;
    this.closeInlineTrailer();
    const seasonKeys = Object.keys(series.seasons || {}).map(k => parseInt(k, 10)).filter(Number.isFinite).sort((a, b) => a - b);
    this.selectedSeason = seasonKeys[0] || 1;

    if (this.dom.seriesModalHeading) this.dom.seriesModalHeading.textContent = i18n.get('seriesInformation');
    this.dom.btnMovieTrailer?.classList.add('hidden');
    this.dom.btnMovieToggleWatched?.classList.add('hidden');
    this.dom.btnSeriesSeasonSelect?.classList.remove('hidden');
    this.dom.seriesTabsBar?.classList.remove('hidden');
    this.dom.seriesEpisodesContainer?.classList.remove('hidden');
    this.updateDetailModalFavButton(series);
    this.updateSeasonWatchedButton(this.selectedSeason);

    if (this.dom.seriesPoster) {
      this.dom.seriesPoster.referrerPolicy = 'no-referrer';
      this.dom.seriesPoster.src = series.logo || 'assets/logo.svg';
    }
    this._applyImdbRatingToSeriesModal?.(series.rating || '');
    if (this.dom.seriesTitle) this.dom.seriesTitle.textContent = series.seriesTitle;
    if (this.dom.seriesGenre) this.dom.seriesGenre.textContent = series.group || 'Série';

    const needsEpisodeLoad = Boolean(series.xtreamSeriesId) &&
      !series._xtreamEpisodesLoaded &&
      (!series.episodes?.length || series.episodes.every(ep => !ep?.url));

    if (this.dom.seriesStats) {
      this.dom.seriesStats.textContent = needsEpisodeLoad
        ? ''
        : `${i18n.get('seasonsCount', { count: series.totalSeasons })} • ${i18n.get('episodesCount', { count: series.totalEpisodes })}`;
    }
    const initialDesc = String(series.sampleItem?.desc || '').trim();
    if (this.dom.seriesDesc) {
      this.dom.seriesDesc.textContent = initialDesc;
    }
    this.setDetailModalLoading(!initialDesc);

    try {
      if (needsEpisodeLoad) {
        this.updateSeasonButton();
        if (this.dom.seriesEpisodesContainer) {
          this.dom.seriesEpisodesContainer.innerHTML = `<div class="series-episodes-loading"><progress class="loading-spinner" aria-label="${this.escapeHtml(i18n.get('loading') || 'Carregando...')}"></progress></div>`;
        }
        this.openModal(this.dom.modalSeries);

        const xtream = this._buildActiveXtreamApi();
        const seriesInfo = xtream && typeof xtream.getSeriesInfo === 'function'
          ? await xtream.getSeriesInfo(series.xtreamSeriesId)
          : null;
        if (this._detailModalLoadToken !== loadToken || this.activeSeries?.id !== series.id || this.dom.modalSeries?.classList.contains('hidden')) return;

        const rawEpisodes = seriesInfo?.episodes;
        const nextSeasons = {};
        const nextEpisodes = [];

        const appendEp = (sNum, epRaw, fallbackIdx) => {
          const epId = epRaw?.id ?? epRaw?.stream_id;
          if (!epId || !xtream) return;
          const ext = String(epRaw.container_extension || 'mp4').replace(/^\./, '') || 'mp4';
          const epNum = parseInt(epRaw.episode_num ?? epRaw.num ?? fallbackIdx, 10) || fallbackIdx;
          const epCover = M3UParser.normalizeLogoUrl(epRaw.info?.movie_image || series.logo || '');
          const epObj = {
            id: `${series.id}_s${sNum}e${epNum}_${epId}`,
            name: epRaw.title || `${series.seriesTitle} S${String(sNum).padStart(2, '0')}E${String(epNum).padStart(2, '0')}`,
            seriesTitle: series.seriesTitle,
            group: series.group || 'Séries',
            logo: epCover,
            url: xtream.buildSeriesEpisodeUrl(epId, ext),
            season: sNum,
            episode: epNum,
            duration: parseInt(epRaw.info?.duration_secs ?? epRaw.info?.duration, 10) || 0,
            desc: epRaw.info?.plot || '',
            xtreamSeriesId: series.xtreamSeriesId || '',
            rating: seriesInfo?.info?.rating || series.rating || '',
            type: ItemType.SERIES
          };
          if (!nextSeasons[sNum]) nextSeasons[sNum] = [];
          nextSeasons[sNum].push(epObj);
          nextEpisodes.push(epObj);
        };

        if (rawEpisodes && typeof rawEpisodes === 'object' && !Array.isArray(rawEpisodes)) {
          for (const [k, list] of Object.entries(rawEpisodes)) {
            if (!Array.isArray(list)) continue;
            const sNum = parseInt(k, 10) || 1;
            for (let i = 0; i < list.length; i++) {
              appendEp(sNum, list[i], i + 1);
            }
          }
        } else if (Array.isArray(rawEpisodes)) {
          for (let i = 0; i < rawEpisodes.length; i++) {
            const epRaw = rawEpisodes[i];
            const sNum = parseInt(epRaw?.season ?? 1, 10) || 1;
            appendEp(sNum, epRaw, i + 1);
          }
        }

        if (nextEpisodes.length > 0) {
          for (const k of Object.keys(nextSeasons)) {
            nextSeasons[k].sort((a, b) => (a.episode || 0) - (b.episode || 0));
          }
          series.seasons = nextSeasons;
          series.episodes = nextEpisodes;
          series.totalSeasons = Object.keys(nextSeasons).length;
          series.totalEpisodes = nextEpisodes.length;
          series._xtreamEpisodesLoaded = true;

          const loadedKeys = Object.keys(nextSeasons).map(k => parseInt(k, 10)).sort((a, b) => a - b);
          this.selectedSeason = loadedKeys[0] || 1;
          if (this.dom.seriesStats) {
            this.dom.seriesStats.textContent = `${i18n.get('seasonsCount', { count: series.totalSeasons })} • ${i18n.get('episodesCount', { count: series.totalEpisodes })}`;
          }
          this.updateSeasonButton();
          this.renderSeasonEpisodes(this.selectedSeason);
          this.syncEpisodeNavButtons();
        } else if (this.dom.seriesEpisodesContainer) {
          series._xtreamEpisodesLoaded = true;
          this.updateSeasonWatchedButton(this.selectedSeason);
          this.dom.seriesStats && (this.dom.seriesStats.textContent = `${i18n.get('seasonsCount', { count: 0 })} • ${i18n.get('episodesCount', { count: 0 })}`);
          this.dom.seriesEpisodesContainer.innerHTML = `<div class="help-text" style="padding: 1rem; text-align: center;">${this.escapeHtml(i18n.get('errorM3uEmpty') || 'Nenhum episódio disponível')}</div>`;
        }

        if (seriesInfo?.info) {
          if (seriesInfo.info.plot) {
            series.desc = seriesInfo.info.plot;
            if (this.dom.seriesDesc) this.dom.seriesDesc.textContent = seriesInfo.info.plot;
            this.setDetailModalLoading(false);
          }
          if (seriesInfo.info.rating) {
            series.rating = String(seriesInfo.info.rating);
            this._cacheResolvedRating?.(series, series.rating, true);
            this._applyImdbRatingToSeriesModal?.(series.rating);
          }
          if (seriesInfo.info.genre && this.dom.seriesGenre) this.dom.seriesGenre.textContent = seriesInfo.info.genre;
          const infoCover = M3UParser.normalizeLogoUrl(seriesInfo.info.cover || '');
          if (infoCover) {
            series.logo = infoCover;
            if (this.dom.seriesPoster) this.dom.seriesPoster.src = infoCover;
          }
        }
      } else {
        this.updateSeasonButton();
        this.renderSeasonEpisodes(this.selectedSeason);
        this.openModal(this.dom.modalSeries);
      }

      const needEpisodeThumbs = this._seriesHasMissingOrRepeatedEpisodeThumbs(series);
      const meta = await resolveMediaMetadata(series, {
        kind: 'series',
        xtreamApi: this._buildActiveXtreamApi(),
        lang: i18n.currentLanguage,
        needEpisodeThumbs
      });
      if (this._detailModalLoadToken !== loadToken || this.activeSeries?.id !== series.id || this.dom.modalSeries?.classList.contains('hidden')) return;
      if (meta.episodeThumbs && Object.keys(meta.episodeThumbs).length > 0) {
        this._applyEpisodeThumbsToSeries(series, meta.episodeThumbs);
      }
      if (meta.synopsis && this.dom.seriesDesc) {
        this.dom.seriesDesc.textContent = meta.synopsis;
      } else if (this.dom.seriesDesc && !String(this.dom.seriesDesc.textContent || '').trim()) {
        this.dom.seriesDesc.textContent = series.sampleItem?.rawTitle || '';
      }
      const hasOriginalPoster = Boolean(series.logo && series.logo !== 'assets/logo.svg' && !series._logoFailed);
      if (!hasOriginalPoster && meta.poster) {
        series.logo = meta.poster;
        series._usingFallbackLogo = true;
        this._posterCacheMap.set(this._getPosterCacheKey(series, true), meta.poster);
        this._savePosterCache();
        this._applyResolvedPosterToDom(series, meta.poster, true);
      }
      if (meta.rating) {
        const normRating = normalizeRating10(meta.rating);
        if (normRating) {
          series.rating = normRating;
          this._cacheResolvedRating?.(series, normRating, true);
          this._applyImdbRatingToSeriesModal?.(normRating);
          if (this.dom.seriesStats) {
            const curStats = String(this.dom.seriesStats.textContent || '').trim();
            if (!curStats.includes('IMDb')) {
              this.dom.seriesStats.textContent = curStats ? `${curStats} • IMDb ★ ${normRating}` : `IMDb ★ ${normRating}`;
            }
          }
        }
      }
      if (meta.genre && this.dom.seriesGenre) this.dom.seriesGenre.textContent = meta.genre;
    } finally {
      if (this._detailModalLoadToken === loadToken) {
        this.setDetailModalLoading(false);
      }
    }
  }

  async playMovieTrailerInline() {
    if (!this.activeMovie || !this.dom.movieTrailerBox || !this.dom.movieTrailerFrameWrap) return;
    const isVisible = !this.dom.movieTrailerBox.classList.contains('hidden');
    if (isVisible) {
      this.closeInlineTrailer();
      return;
    }

    this.dom.movieTrailerBox.classList.remove('hidden');
    this.dom.movieTrailerFrameWrap.innerHTML = `<div class="help-text">${this.escapeHtml(i18n.get('loading') || 'Carregando...')}</div>`;

    const movieRef = this.activeMovie;
    const playback = await resolveTrailerPlayback(movieRef, this.activeMovieMeta);
    if (this.activeMovie?.id !== movieRef.id || this.dom.movieTrailerBox.classList.contains('hidden')) return;

    if (playback.type === 'video' && playback.src) {
      this.dom.movieTrailerFrameWrap.innerHTML = `<video class="movie-trailer-video" src="${this.escapeHtml(playback.src)}" controls autoplay playsinline></video>`;
    } else if (playback.type === 'youtube' && playback.src) {
      this.dom.movieTrailerFrameWrap.innerHTML = `<iframe class="movie-trailer-iframe" src="${this.escapeHtml(playback.src)}" allow="autoplay; encrypted-media; fullscreen" allowfullscreen referrerpolicy="strict-origin-when-cross-origin"></iframe>`;
    } else {
      this.dom.movieTrailerFrameWrap.innerHTML = `<div class="help-text" style="padding: 1rem; text-align: center;">${this.escapeHtml(i18n.get('movieTrailerUnavailable'))}</div>`;
    }
  }

  async openMovieDetailModal(movie) {
    if (!movie) return;
    const loadToken = (this._detailModalLoadToken || 0) + 1;
    this._detailModalLoadToken = loadToken;
    this.activeSeries = null;
    this.activeMovie = movie;
    this.activeMovieMeta = null;
    this.closeInlineTrailer();

    if (this.dom.seriesModalHeading) this.dom.seriesModalHeading.textContent = i18n.get('movieInformation');
    this.dom.btnMovieTrailer?.classList.remove('hidden');
    this.dom.btnMovieToggleWatched?.classList.remove('hidden');
    this.dom.btnSeriesSeasonSelect?.classList.add('hidden');
    this.dom.btnSeasonToggleWatched?.classList.add('hidden');
    this.dom.seasonsPopup?.classList.add('hidden');
    this.dom.seriesTabsBar?.classList.add('hidden');
    this.dom.seriesEpisodesContainer?.classList.add('hidden');
    this.updateDetailModalFavButton(movie);
    this.updateMovieWatchedButton(movie);

    if (this.dom.seriesPoster) {
      this.dom.seriesPoster.referrerPolicy = 'no-referrer';
      this.dom.seriesPoster.src = movie.logo || 'assets/logo.svg';
    }
    this._applyImdbRatingToSeriesModal?.(movie.rating || '');
    if (this.dom.seriesTitle) this.dom.seriesTitle.textContent = movie.name || 'Filme';
    if (this.dom.seriesGenre) this.dom.seriesGenre.textContent = movie.group || 'VOD';
    if (this.dom.seriesStats) {
      this.dom.seriesStats.textContent = movie.duration > 0 ? this.formatDuration(movie.duration) : 'VOD';
    }
    const initialDesc = String(movie.desc || movie.plot || '').trim();
    if (this.dom.seriesDesc) {
      this.dom.seriesDesc.textContent = initialDesc;
    }
    this.setDetailModalLoading(!initialDesc);

    this.openModal(this.dom.modalSeries);

    try {
      const meta = await resolveMediaMetadata(movie, {
        kind: 'movie',
        xtreamApi: this._buildActiveXtreamApi(),
        lang: i18n.currentLanguage
      });
      if (this._detailModalLoadToken !== loadToken || this.activeMovie?.id !== movie.id || this.dom.modalSeries?.classList.contains('hidden')) return;

      this.activeMovieMeta = meta;
      if (meta.synopsis && this.dom.seriesDesc) {
        this.dom.seriesDesc.textContent = meta.synopsis;
      } else if (!initialDesc && this.dom.seriesDesc) {
        this.dom.seriesDesc.textContent = i18n.get('movieNoSynopsis');
      }
      const hasOriginalPoster = Boolean(movie.logo && movie.logo !== 'assets/logo.svg' && !movie._logoFailed);
      if (!hasOriginalPoster && meta.poster) {
        movie.logo = meta.poster;
        movie._usingFallbackLogo = true;
        this._posterCacheMap.set(this._getPosterCacheKey(movie, false), meta.poster);
        this._savePosterCache();
        this._applyResolvedPosterToDom(movie, meta.poster, false);
      }
      const parts = [];
      if (meta.year) parts.push(meta.year);
      if (meta.duration) parts.push(meta.duration);
      else if (movie.duration > 0) parts.push(this.formatDuration(movie.duration));
      if (meta.rating) {
        const normRating = normalizeRating10(meta.rating);
        if (normRating) {
          movie.rating = normRating;
          this._cacheResolvedRating?.(movie, normRating, false);
        }
        this._applyImdbRatingToSeriesModal?.(normRating || meta.rating);
        parts.push(normRating ? `IMDb ★ ${normRating}` : `★ ${meta.rating}`);
      }
      if (parts.length > 0 && this.dom.seriesStats) this.dom.seriesStats.textContent = parts.join(' • ');
      if (meta.genre && this.dom.seriesGenre) this.dom.seriesGenre.textContent = meta.genre;
    } finally {
      if (this._detailModalLoadToken === loadToken) {
        this.setDetailModalLoading(false);
      }
    }
  }

  getAdjacentEpisodes(item = this.currentPlayingItem) {
    const empty = { series: null, orderedEpisodes: [], currentIndex: -1, prevEpisode: null, nextEpisode: null };
    if (!item || item.type !== ItemType.SERIES) return empty;

    const matchesEp = (a, b) => {
      if (!a || !b) return false;
      if (a.id && b.id && String(a.id) === String(b.id)) return true;
      if (a.url && b.url && String(a.url) === String(b.url)) return true;
      return false;
    };

    const normTitle = (raw) => String(raw || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const targetNorm = normTitle(item.seriesTitle || item.name?.replace(/\s*[-–]\s*(?:T|S)?\d+.*$/i, ''));

    let series = null;
    if (this.activeSeries && Array.isArray(this.activeSeries.episodes) && this.activeSeries.episodes.some(ep => matchesEp(ep, item))) {
      series = this.activeSeries;
    }
    if (!series && Array.isArray(this.currentFilteredSeries)) {
      series = this.currentFilteredSeries.find(s =>
        (Array.isArray(s?.episodes) && s.episodes.some(ep => matchesEp(ep, item)))
        || (targetNorm && normTitle(s?.seriesTitle) === targetNorm)
      ) || null;
    }
    if (!series && targetNorm && Array.isArray(this.playlist?.items)) {
      const siblingEps = this.playlist.items.filter(it =>
        it?.type === ItemType.SERIES && Boolean(it.url) && normTitle(it.seriesTitle || it.name?.replace(/\s*[-–]\s*(?:T|S)?\d+.*$/i, '')) === targetNorm
      );
      if (siblingEps.length > 0) {
        const seasons = {};
        for (let i = 0; i < siblingEps.length; i++) {
          const ep = siblingEps[i];
          const sNum = parseInt(ep.season, 10) || 1;
          if (!seasons[sNum]) seasons[sNum] = [];
          seasons[sNum].push(ep);
        }
        series = {
          id: `series_${targetNorm}`,
          seriesTitle: item.seriesTitle || siblingEps[0].seriesTitle || siblingEps[0].name,
          seasons,
          episodes: siblingEps
        };
      }
    }
    if (!series || !series.seasons) return empty;

    const seasonKeys = Object.keys(series.seasons)
      .map(k => parseInt(k, 10))
      .filter(Number.isFinite)
      .sort((a, b) => a - b);

    const orderedEpisodes = [];
    for (let i = 0; i < seasonKeys.length; i++) {
      const sNum = seasonKeys[i];
      const eps = Array.isArray(series.seasons[sNum]) ? [...series.seasons[sNum]] : [];
      eps.sort((a, b) => (parseInt(a?.episode, 10) || 0) - (parseInt(b?.episode, 10) || 0));
      for (let j = 0; j < eps.length; j++) {
        if (eps[j]?.url) orderedEpisodes.push(eps[j]);
      }
    }

    let currentIndex = orderedEpisodes.findIndex(ep => ep.id && item.id && String(ep.id) === String(item.id));
    if (currentIndex < 0) {
      currentIndex = orderedEpisodes.findIndex(ep => ep.url && item.url && String(ep.url) === String(item.url));
    }
    if (currentIndex < 0) {
      const sCur = parseInt(item.season, 10) || 1;
      const eCur = parseInt(item.episode, 10) || 0;
      currentIndex = orderedEpisodes.findIndex(ep => (parseInt(ep.season, 10) || 1) === sCur && (parseInt(ep.episode, 10) || 0) === eCur);
    }

    return {
      series,
      orderedEpisodes,
      currentIndex,
      prevEpisode: currentIndex > 0 ? orderedEpisodes[currentIndex - 1] : null,
      nextEpisode: (currentIndex >= 0 && currentIndex + 1 < orderedEpisodes.length) ? orderedEpisodes[currentIndex + 1] : null
    };
  }

  _formatEpisodeShortTag(ep) {
    if (!ep) return '';
    const s = String(parseInt(ep.season, 10) || 1).padStart(2, '0');
    const e = String(parseInt(ep.episode, 10) || 1).padStart(2, '0');
    return `S${s}E${e}`;
  }

  syncEpisodeNavButtons() {
    const { prevEpisode, nextEpisode } = this.getAdjacentEpisodes();
    const prevLabel = prevEpisode
      ? `${i18n.get('playerPrevEpisodeTitle')}: ${this._formatEpisodeShortTag(prevEpisode)}`
      : i18n.get('playerPrevEpisodeTitle');
    const nextLabel = nextEpisode
      ? `${i18n.get('playerNextEpisodeTitle')}: ${this._formatEpisodeShortTag(nextEpisode)}`
      : i18n.get('playerNextEpisodeTitle');

    for (const btn of [this.dom.btnPlayerPrevEpisode, this.dom.btnToolsPrevEpisode]) {
      if (!btn) continue;
      btn.classList.toggle('hidden', !prevEpisode);
      btn.title = prevLabel;
      btn.setAttribute('aria-label', prevLabel);
    }
    for (const btn of [this.dom.btnPlayerNextEpisode, this.dom.btnToolsNextEpisode]) {
      if (!btn) continue;
      btn.classList.toggle('hidden', !nextEpisode);
      btn.title = nextLabel;
      btn.setAttribute('aria-label', nextLabel);
    }
    this.dom.playerToolsEpisodeNav?.classList.toggle('hidden', !prevEpisode && !nextEpisode);
  }

  playAdjacentEpisode(delta) {
    const { series, prevEpisode, nextEpisode } = this.getAdjacentEpisodes();
    const target = delta < 0 ? prevEpisode : nextEpisode;
    if (!target) return false;
    if (series) {
      this.activeSeries = series;
      this.selectedSeason = parseInt(target.season, 10) || 1;
    }
    this.closePlayerToolsMenu(false);
    this.playChannel(target, { skipResumePrompt: true, startTimeSec: 0 });
    return true;
  }

  updateMovieWatchedButton(movie = this.activeMovie) {
    const btn = this.dom.btnMovieToggleWatched;
    if (!btn) return;
    const isWatched = Boolean(movie?.id && storage.isWatched(movie.id));
    btn.classList.toggle('is-watched', isWatched);
    btn.setAttribute('aria-pressed', isWatched ? 'true' : 'false');
    if (this.dom.btnMovieWatchedLabel) {
      this.dom.btnMovieWatchedLabel.textContent = isWatched ? i18n.get('btnWatched') : i18n.get('btnMarkWatched');
    }
  }

  updateSeasonWatchedButton(seasonNum = this.selectedSeason) {
    const btn = this.dom.btnSeasonToggleWatched;
    if (!btn) return;
    const episodes = this.activeSeries?.seasons?.[seasonNum] || [];
    const epIds = episodes.map(ep => ep?.id).filter(Boolean);
    if (!this.activeSeries || epIds.length === 0) {
      btn.classList.add('hidden');
      return;
    }
    btn.classList.remove('hidden');
    const watchedCount = storage.countWatched(epIds);
    const allWatched = watchedCount === epIds.length;
    btn.classList.toggle('is-watched', allWatched);
    btn.setAttribute('aria-pressed', allWatched ? 'true' : 'false');
    if (this.dom.btnSeasonWatchedLabel) {
      if (allWatched) {
        this.dom.btnSeasonWatchedLabel.textContent = i18n.get('btnSeasonWatched');
      } else if (watchedCount > 0) {
        this.dom.btnSeasonWatchedLabel.textContent = `${i18n.get('btnMarkSeasonWatched')} (${watchedCount}/${epIds.length})`;
      } else {
        this.dom.btnSeasonWatchedLabel.textContent = i18n.get('btnMarkSeasonWatched');
      }
    }
  }

  toggleActiveMovieWatched() {
    if (!this.activeMovie?.id) return false;
    const isNowWatched = storage.toggleWatched(this.activeMovie.id);
    this.updateMovieWatchedButton(this.activeMovie);
    this._refreshWatchedUi();
    return isNowWatched;
  }

  toggleActiveSeasonWatched() {
    if (!this.activeSeries) return false;
    const episodes = this.activeSeries.seasons?.[this.selectedSeason] || [];
    const epIds = episodes.map(ep => ep?.id).filter(Boolean);
    if (epIds.length === 0) return false;
    const allWatched = storage.areAllWatched(epIds);
    const nextState = !allWatched;
    storage.setManyWatched(epIds, nextState);
    this.renderSeasonEpisodes(this.selectedSeason);
    this._refreshWatchedUi();
    return nextState;
  }

  _refreshWatchedUi() {
    if (this.activeMovie && !this.dom.modalSeries?.classList.contains('hidden')) {
      this.updateMovieWatchedButton(this.activeMovie);
    }
    if (this.activeSeries && !this.dom.modalSeries?.classList.contains('hidden')) {
      this.updateSeasonWatchedButton(this.selectedSeason);
      if (this.dom.seriesEpisodesContainer) {
        this.dom.seriesEpisodesContainer.querySelectorAll('.episode-item-row').forEach(row => {
          const epId = row.getAttribute('data-ep-id');
          if (!epId) return;
          const watched = storage.isWatched(epId);
          row.classList.toggle('is-watched', watched);
          const btn = row.querySelector('.episode-watched-btn');
          if (btn) {
            btn.classList.toggle('is-watched', watched);
            btn.setAttribute('aria-pressed', watched ? 'true' : 'false');
            btn.title = watched ? i18n.get('btnUnmarkEpisodeWatched') : i18n.get('btnMarkEpisodeWatched');
          }
        });
      }
    }
    if (!this.dom.sidebarCategoryList) return;
    const isSeriesView = this._isSeriesGroupingActive();
    const rows = this.dom.sidebarCategoryList.querySelectorAll('.sidebar-item-row');
    rows.forEach(row => {
      const id = row.getAttribute('data-id');
      if (!id) return;
      const subEl = row.querySelector('.sidebar-item-sub');
      const existingPill = subEl?.querySelector('.sidebar-watched-pill');
      if (isSeriesView) {
        const ser = (this.currentFilteredSeries || []).find(s => String(s.id) === String(id));
        if (!ser) return;
        const epIds = (ser.episodes || []).filter(e => !e?.isLazySeriesPlaceholder && e?.id).map(e => e.id);
        const watchedCount = epIds.length > 0 ? storage.countWatched(epIds) : 0;
        const isAllWatched = epIds.length > 0 ? watchedCount === epIds.length : storage.isWatched(ser.id);
        row.classList.toggle('is-watched', isAllWatched);
        if (!isAllWatched && watchedCount === 0) {
          existingPill?.remove();
        } else if (subEl) {
          const text = isAllWatched ? `✓ ${i18n.get('badgeWatched')}` : `✓ ${watchedCount}/${epIds.length}`;
          if (existingPill) {
            existingPill.textContent = text;
            existingPill.classList.toggle('is-complete', isAllWatched);
          } else {
            const span = document.createElement('span');
            span.className = `sidebar-watched-pill${isAllWatched ? ' is-complete' : ''}`;
            span.textContent = text;
            subEl.prepend(span);
          }
        }
      } else if (row.getAttribute('data-item-type') === ItemType.MOVIE) {
        const isWatched = storage.isWatched(id);
        row.classList.toggle('is-watched', isWatched);
        if (!isWatched) {
          existingPill?.remove();
        } else if (subEl && !existingPill) {
          const span = document.createElement('span');
          span.className = 'sidebar-watched-pill is-complete';
          span.textContent = `✓ ${i18n.get('badgeWatched')}`;
          subEl.prepend(span);
        }
      }
    });
  }

  _getRepeatedEpisodeLogoSet(series) {
    const counts = new Map();
    const eps = series?.episodes || [];
    for (let i = 0; i < eps.length; i++) {
      const logo = String(eps[i]?.logo || '').trim();
      if (!logo || logo === 'assets/logo.svg') continue;
      counts.set(logo, (counts.get(logo) || 0) + 1);
    }
    const repeated = new Set();
    for (const [logo, count] of counts.entries()) {
      if (count >= 2) repeated.add(logo);
    }
    return repeated;
  }

  _episodeNeedsThumbEnrichment(ep, series, repeatedLogoSet) {
    const logo = String(ep?.logo || '').trim();
    if (!logo || logo === 'assets/logo.svg') return true;
    if (series?.logo && logo === String(series.logo).trim()) return true;
    return Boolean(repeatedLogoSet?.has?.(logo));
  }

  _seriesHasMissingOrRepeatedEpisodeThumbs(series) {
    const eps = (series?.episodes || []).filter(e => !e?.isLazySeriesPlaceholder);
    if (eps.length === 0) return false;
    const repeated = this._getRepeatedEpisodeLogoSet(series);
    return eps.some(ep => this._episodeNeedsThumbEnrichment(ep, series, repeated));
  }

  _applyEpisodeThumbsToSeries(series, episodeThumbs) {
    if (!series || !episodeThumbs || typeof episodeThumbs !== 'object') return 0;
    const eps = series.episodes || [];
    if (eps.length === 0) return 0;
    const repeated = this._getRepeatedEpisodeLogoSet(series);
    const updatedIds = [];
    for (let i = 0; i < eps.length; i++) {
      const ep = eps[i];
      if (!this._episodeNeedsThumbEnrichment(ep, series, repeated)) continue;
      const key = `${parseInt(ep?.season, 10) || 1}:${parseInt(ep?.episode, 10) || 0}`;
      const nextThumb = episodeThumbs[key];
      if (nextThumb && nextThumb !== ep.logo) {
        ep.logo = nextThumb;
        if (ep.id) updatedIds.push({ id: String(ep.id), thumb: nextThumb });
      }
    }
    if (updatedIds.length > 0 && this.activeSeries?.id === series.id && this.dom.seriesEpisodesContainer) {
      for (const { id, thumb } of updatedIds) {
        const safeId = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(id) : id.replace(/["\\]/g, '\\$&');
        const img = this.dom.seriesEpisodesContainer.querySelector(`.episode-item-row[data-ep-id="${safeId}"] .episode-thumb-box img`);
        if (img && img.getAttribute('src') !== thumb) {
          img.src = thumb;
        }
      }
    }
    return updatedIds.length;
  }

  updateSeasonButton() {
    if (this.dom.btnSeriesSeasonSelect) this.dom.btnSeriesSeasonSelect.textContent = `SEASON - ${this.selectedSeason} ▾`;
  }

  openSeasonsPopup() {
    if (!this.activeSeries || !this.dom.seasonsPopupList) return;
    const seasonKeys = Object.keys(this.activeSeries.seasons).map(k => parseInt(k, 10)).sort((a, b) => a - b);
    this.dom.seasonsPopupList.innerHTML = seasonKeys.map(sNum => {
      const epIds = (this.activeSeries.seasons[sNum] || []).map(ep => ep?.id).filter(Boolean);
      const watchedCount = epIds.length > 0 ? storage.countWatched(epIds) : 0;
      const allWatched = epIds.length > 0 && watchedCount === epIds.length;
      const tag = allWatched
        ? `<span class="season-watched-tag">✓ ${this.escapeHtml(i18n.get('badgeWatched'))}</span>`
        : (watchedCount > 0 ? `<span class="season-watched-tag">${watchedCount}/${epIds.length}</span>` : '');
      return `<button class="season-select-item ${sNum === this.selectedSeason ? 'active' : ''}" data-season="${sNum}"><span>Season - ${sNum}</span>${tag}</button>`;
    }).join('');
    this.dom.seasonsPopupList.querySelectorAll('.season-select-item').forEach(btn => {
      btn.addEventListener('click', () => {
        this.selectedSeason = parseInt(btn.getAttribute('data-season'), 10);
        this.updateSeasonButton();
        this.renderSeasonEpisodes(this.selectedSeason);
        this.updateSeasonWatchedButton(this.selectedSeason);
        this.dom.seasonsPopup?.classList.add('hidden');
      });
    });
    this.dom.seasonsPopup?.classList.remove('hidden');
  }

  renderSeasonEpisodes(seasonNum) {
    if (!this.activeSeries || !this.dom.seriesEpisodesContainer) return;
    const episodes = this.activeSeries.seasons[seasonNum] || [];
    this.dom.seriesEpisodesContainer.innerHTML = episodes.map((ep, idx) => {
      const epNum = ep.episode || (idx + 1);
      const epTitle = `${this.activeSeries.seriesTitle} - S${String(seasonNum).padStart(2, '0')}E${String(epNum).padStart(2, '0')} - ${i18n.get('episodeNumber', { num: epNum })}`;
      const durText = ep.duration > 0 ? this.formatDuration(ep.duration) : '00:45:00';
      const thumb = ep.logo || this.activeSeries.logo || 'assets/logo.svg';
      const isEpWatched = storage.isWatched(ep.id);
      const watchTitle = isEpWatched ? i18n.get('btnUnmarkEpisodeWatched') : i18n.get('btnMarkEpisodeWatched');
      return `
        <div class="episode-item-row ${isEpWatched ? 'is-watched' : ''}" data-ep-id="${this.escapeHtml(ep.id)}" tabindex="0" role="button">
          <div class="episode-thumb-box"><img src="${thumb}" alt="" loading="lazy" referrerpolicy="no-referrer" /></div>
          <div class="episode-row-info">
            <div class="episode-row-title">${this.escapeHtml(epTitle)}</div>
            <div class="episode-row-duration">⏱ ${durText}</div>
          </div>
          <button type="button" class="episode-watched-btn ${isEpWatched ? 'is-watched' : ''}" data-watched-ep-id="${this.escapeHtml(ep.id)}" aria-pressed="${isEpWatched ? 'true' : 'false'}" title="${this.escapeHtml(watchTitle)}">✓</button>
          <div class="episode-play-icon">▶</div>
        </div>
      `;
    }).join('');

    this.dom.seriesEpisodesContainer.querySelectorAll('.episode-watched-btn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const epId = btn.getAttribute('data-watched-ep-id');
        if (!epId) return;
        const isNowWatched = storage.toggleWatched(epId);
        btn.classList.toggle('is-watched', isNowWatched);
        btn.setAttribute('aria-pressed', isNowWatched ? 'true' : 'false');
        btn.title = isNowWatched ? i18n.get('btnUnmarkEpisodeWatched') : i18n.get('btnMarkEpisodeWatched');
        btn.closest('.episode-item-row')?.classList.toggle('is-watched', isNowWatched);
        this.updateSeasonWatchedButton(seasonNum);
        this._refreshWatchedUi();
      });
    });

    this.dom.seriesEpisodesContainer.querySelectorAll('.episode-item-row').forEach(row => {
      const playEp = () => {
        const ep = episodes.find(x => x.id === row.getAttribute('data-ep-id'));
        if (ep) {
          this.closeModal(this.dom.modalSeries, { restoreFocus: false });
          this.playChannel(ep);
        }
      };
      row.addEventListener('click', (e) => {
        if (e.target.closest('.episode-watched-btn')) return;
        playEp();
      });
      row.addEventListener('keydown', (e) => {
        if (e.target.closest('.episode-watched-btn')) return;
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); playEp(); }
      });
    });

    this.updateSeasonWatchedButton(seasonNum);
  }

  _openLazySeriesPlaceholder(item) {
    return this.openSeriesDetailModal({
      id: `series_${(item.seriesTitle || item.name || '').toLowerCase().replace(/[^a-z0-9]/g, '')}`,
      seriesTitle: item.seriesTitle || item.name,
      group: item.group || 'Séries',
      logo: item.logo,
      type: ItemType.SERIES,
      xtreamSeriesId: item.xtreamSeriesId,
      seasons: {},
      episodes: [item],
      sampleItem: item
    });
  }

  openResumePlaybackModal(item, progress, opts = {}) {
    if (!item || !progress || !this.dom.modalResumePlayback) {
      this.playChannel(item, { ...opts, skipResumePrompt: true, startTimeSec: Math.floor(Number(progress?.posSec) || 0) });
      return;
    }
    this._pendingResumePlayback = { item, progress, opts };
    const posSec = Math.max(0, Math.floor(Number(progress.posSec) || 0));
    const durSec = Math.max(0, Math.floor(Number(progress.durSec) || 0));
    const pct = durSec > 0 ? Math.min(100, Math.max(0, Math.round((posSec / durSec) * 100))) : 0;
    const posText = this.formatDuration(posSec);
    const durText = durSec > 0 ? this.formatDuration(durSec) : '';

    if (this.dom.resumeModalItemName) {
      this.dom.resumeModalItemName.textContent = item.name || '';
    }
    if (this.dom.resumeModalTimeInfo) {
      this.dom.resumeModalTimeInfo.textContent = durText
        ? `${i18n.get('resumePlaybackStoppedAt')} ${posText} ${i18n.get('resumePlaybackOf')} ${durText}`
        : `${i18n.get('resumePlaybackStoppedAt')} ${posText}`;
    }
    if (this.dom.resumeModalTimePill) {
      this.dom.resumeModalTimePill.textContent = posText;
    }
    if (this.dom.resumeModalProgressBar) {
      this.dom.resumeModalProgressBar.style.width = `${pct}%`;
    }
    if (this.dom.resumeModalLogo) {
      this.dom.resumeModalLogo.referrerPolicy = 'no-referrer';
      const resolvedLogo = this._getCachedPoster?.(item, false) || M3UParser.normalizeLogoUrl(item.logo) || 'assets/logo.svg';
      this.dom.resumeModalLogo.src = resolvedLogo;
    }
    this.openModal(this.dom.modalResumePlayback);
  }

  playChannel(item, opts = {}) {
    if (!item) return;
    if (item.type === ItemType.SERIES && !item.url && item.xtreamSeriesId) return this._openLazySeriesPlaceholder(item);

    // Feature 1: Perguntar se deseja voltar de onde parou ou começar do início (10s <= pos < 95%)
    if (item.type !== ItemType.LIVE && !opts.skipResumePrompt && this.dom.modalResumePlayback) {
      const savedProgress = storage.getWatchProgress(item.id);
      if (storage.isResumableProgress(savedProgress)) {
        this.openResumePlaybackModal(item, savedProgress, opts);
        return;
      }
    }

    // Salva progresso do vídeo anterior antes de trocar
    if (this.currentPlayingItem && this.currentPlayingItem.type !== ItemType.LIVE) {
      this._flushCurrentWatchProgress();
    }

    const startTimeSec = (item.type !== ItemType.LIVE && Number(opts.startTimeSec) > 0)
      ? Math.floor(Number(opts.startTimeSec))
      : 0;
    this._lastPlaybackTime = 0;
    this._lastPlaybackDuration = 0;
    this.lastProgressSaveAt = Date.now();

    this.currentPlayingItem = item;
    this._suppressAutoFullscreenUntil = Date.now() + 450;
    if (item.type === ItemType.LIVE) {
      if (!opts.preserveEpgMode) this.browseEpgMode = 'channel';
    } else {
      this.browseEpgMode = 'all';
    }
    this._lastExtendedEpgSig = '';
    storage.addRecent(item);

    const cfg = storage.getSettings();
    const activeStreamMode = this.dom.streamModeSelect?.value || cfg.streamMode || 'auto';
    const activeEngine = this.dom.playerEngineSelect?.value || cfg.playerEngine || (window.chrome?.webview ? 'vlc' : 'hls');
    if (activeEngine === 'hls') {
      this.ensureLocalProxyStarted();
    }

    this.dom.playerCenterHit?.classList.toggle(
      'hidden',
      (activeEngine === 'vlc' && Boolean(window.chrome?.webview)) || Boolean(window.androidBridge)
    );
    this.clearPlayerIdleTimer();
    this.syncVolumeUi();

    if (this.dom.currentChannelName) this.dom.currentChannelName.textContent = item.name;
    if (this.dom.currentChannelGroup) this.dom.currentChannelGroup.textContent = item.group || '';
    if (this.dom.currentChannelLogo) {
      this.dom.currentChannelLogo.referrerPolicy = 'no-referrer';
      const resolvedLogo = this._getCachedPoster?.(item, false) || M3UParser.normalizeLogoUrl(item.logo) || '';
      if (resolvedLogo) {
        this.dom.currentChannelLogo.src = resolvedLogo;
        this.dom.currentChannelLogo.classList.remove('hidden');
      } else {
        this.dom.currentChannelLogo.classList.add('hidden');
      }
    }

    if (this.activeScreen === 'browse') {
      this.syncBrowseViewLayout();
      this._syncPlayingChannelSidebarRow(item, { forceFocus: true });
    } else {
      this._syncPlayingChannelSidebarRow(item, { forceFocus: false });
      this.updateCurrentEpgDisplay();
      this.updateVodInfoDisplay();
    }

    this._syncPlayerAutoReconnect(cfg);
    this.syncEpisodeNavButtons();
    this.player.playStream(item, cfg.corsProxy, activeStreamMode, activeEngine, { startTimeSec });
    this._skyEpgManualHidden = false;
    this.syncLiveSkyEpgOverlay?.({ resetFocus: true, wake: true });
    this._schedulePlayingRowFocusSync(item);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => this.updateNativeOverlayVisibility());
    }
    setTimeout(() => {
      if (this.currentPlayingItem) this.updateNativeOverlayVisibility();
    }, 120);
  }

  stopPlayback() {
    this._flushCurrentWatchProgress();
    this._lastPlaybackTime = 0;
    this._lastPlaybackDuration = 0;
    if (this.player) {
      this.player.stop();
      this.player.setOverlayVisible(false);
    }
    this.currentPlayingItem = null;
    this._isPlayerPlaying = false;
    this.syncEpisodeNavButtons();
    this._skyEpgPrograms = [];
    this._skyEpgChannelId = null;
    this._skyEpgCurrentIndex = -1;
    this._skyEpgFocusIdx = 0;
    this._skyEpgHovering = false;
    this._skyEpgManualHidden = false;
    this._lastAndroidSkySig = '';
    this.dom.playerContainer?.classList.remove('is-live-sky-active', 'sky-epg-pinned');
    this.dom.liveSkyEpgOverlay?.classList.add('hidden');
    this.clearPlayerIdleTimer();
    this.browseEpgMode = 'all';
    this._lastExtendedEpgSig = '';
    this.closePlayerToolsMenu(false);
    this.updatePlayPauseUi(false);
    this.dom.playerCenterHit?.classList.add('hidden');
    this.dom.playerCenterHit?.classList.remove('is-paused');
    this.dom.playerIdleOverlay?.classList.remove('hidden');
    if (this.dom.currentChannelName) this.dom.currentChannelName.textContent = i18n.get('appName');
    if (this.dom.currentChannelGroup) this.dom.currentChannelGroup.textContent = '';
    if (this.dom.currentChannelLogo) this.dom.currentChannelLogo.classList.add('hidden');
    if (this.dom.currentProgramTitle) this.dom.currentProgramTitle.textContent = i18n.get('noEpgAvailable');
    if (this.dom.currentProgramTime) { this.dom.currentProgramTime.textContent = ''; this.dom.currentProgramTime.classList.add('hidden'); }
    if (this.dom.currentProgramRemaining) this.dom.currentProgramRemaining.textContent = '';
    if (this.dom.currentProgramProgress) this.dom.currentProgramProgress.style.width = '0%';
    if (this.dom.progressThumb) this.dom.progressThumb.style.left = '0%';
    document.querySelectorAll('.sidebar-item-row.playing').forEach(r => r.classList.remove('playing'));
    this._lastVodInfoItemId = null;
    if (this.activeScreen === 'browse') {
      this.syncBrowseViewLayout();
    } else {
      this.updateCurrentEpgDisplay();
      this.updateVodInfoDisplay();
    }
  }

  closePlayerAndReset() {
    this.stopPlayback();
    const fallbackTarget = this.dom.sidebarCategoryList?.querySelector('.sidebar-item-row, .sidebar-cat-btn')
      || this.dom.btnSidebarHome;
    setTimeout(() => fallbackTarget?.focus(), 20);
  }

  isLiveTvPlaybackActive() {
    return Boolean(this.currentPlayingItem && this.currentPlayingItem.type === ItemType.LIVE && !this.player?.isStopped);
  }

  handleNativeChannelStep(delta) {
    return this.navigateChannel(delta);
  }

  _resolveSidebarTargetIdForItem(item) {
    if (!item) return null;
    if (this._isSeriesGroupingActive?.()) {
      const active = this.activeSeries;
      if (active && active.id) {
        const matchesActive = String(active.id) === String(item.id)
          || (Array.isArray(active.episodes) && active.episodes.some(ep => ep && String(ep.id) === String(item.id)))
          || (active.xtreamSeriesId && item.xtreamSeriesId && String(active.xtreamSeriesId) === String(item.xtreamSeriesId));
        if (matchesActive) return String(active.id);
      }
      const matched = this._findMatchingSeriesInList?.(item);
      if (matched && matched.id) return String(matched.id);
    }
    return String(item.id);
  }

  _schedulePlayingRowFocusSync(item) {
    if (!item) return;
    const runSync = () => {
      if (!this.currentPlayingItem || String(this.currentPlayingItem.id) !== String(item.id)) return;
      if (this.activeScreen !== 'browse') return;
      if (this.isPlayerFullscreen?.()) return;
      if (typeof document !== 'undefined' && document.querySelector?.('.modal-backdrop:not(.hidden)')) return;
      this._syncPlayingChannelSidebarRow(item, { forceFocus: true });
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(runSync);
    }
    setTimeout(runSync, 60);
  }

  _syncPlayingChannelSidebarRow(item, opts = null) {
    if (!item || typeof document === 'undefined') return null;
    const forceFocus = Boolean(opts && opts.forceFocus);
    const isSeries = Boolean(this._isSeriesGroupingActive?.());
    const targetId = this._resolveSidebarTargetIdForItem?.(item) || String(item.id);
    const list = isSeries ? this.currentFilteredSeries : this.currentFilteredItems;
    if (
      this.activeScreen === 'browse' &&
      this.sidebarDrillMode === 'items' &&
      Array.isArray(list)
    ) {
      const idx = list.findIndex(x => x && String(x.id) === String(targetId));
      while (idx >= 0 && idx >= this.renderedCount && typeof this.appendSidebarItemsBatch === 'function') {
        const before = this.renderedCount;
        this.appendSidebarItemsBatch(this.PAGE_SIZE);
        if (this.renderedCount <= before) break;
      }
    }
    const container = this.dom?.sidebarCategoryList || document;
    const rows = container.querySelectorAll?.('.sidebar-item-row') || [];
    let playingRow = null;
    rows.forEach(row => {
      const isMatch = String(row.getAttribute('data-id')) === String(targetId);
      row.classList.toggle('playing', isMatch);
      if (isMatch) playingRow = row;
    });
    if (playingRow) {
      if (typeof playingRow.scrollIntoView === 'function') {
        try {
          playingRow.scrollIntoView({ block: 'center', inline: 'nearest' });
        } catch {
          playingRow.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }
      }
      const activeEl = document.activeElement;
      const canFocus = !this.isPlayerFullscreen?.() && !document.querySelector?.('.modal-backdrop:not(.hidden)');
      if (canFocus && (forceFocus || (activeEl && activeEl.classList?.contains('sidebar-item-row'))) && typeof playingRow.focus === 'function') {
        playingRow.focus({ preventScroll: !forceFocus });
      }
    }
    return playingRow;
  }

  navigateChannel(delta) {
    if (!this.isLiveTvPlaybackActive()) return false;
    const step = Number(delta) < 0 ? -1 : 1;
    let liveItems = Array.isArray(this.currentFilteredItems) && this.currentFilteredItems.length > 0
      ? this.currentFilteredItems.filter(x => x && x.type === ItemType.LIVE)
      : [];
    let curIdx = liveItems.findIndex(x => x.id === this.currentPlayingItem.id);
    if (liveItems.length === 0 || curIdx === -1) {
      liveItems = Array.isArray(this.playlist?.items)
        ? this.playlist.items.filter(x => x && x.type === ItemType.LIVE)
        : [];
      curIdx = liveItems.findIndex(x => x.id === this.currentPlayingItem.id);
    }
    if (liveItems.length === 0) return false;
    const nextIndex = curIdx !== -1
      ? (curIdx + step + liveItems.length) % liveItems.length
      : 0;
    const nextItem = liveItems[nextIndex];
    if (!nextItem) return false;
    this.playChannel(nextItem, { preserveEpgMode: true });
    this._syncPlayingChannelSidebarRow(nextItem);
    return true;
  }

  seekRelative(secondsDelta) {
    if (!this.player) return;
    const cur = this.dom.video?.currentTime || 0;
    const dur = this.currentDuration || this.dom.video?.duration || 0;
    if (dur > 0) {
      const targetSec = Math.max(0, Math.min(dur, cur + secondsDelta));
      this.player.seek(targetSec / dur, targetSec);
    }
  }

  handlePlayerState(state, details = null) {
    if (!this.dom.playerLoadingOverlay || !this.dom.playerErrorOverlay) return;
    const hideCorsErrorHint = () => {
      if (this.dom.playerErrorHint) { this.dom.playerErrorHint.textContent = ''; this.dom.playerErrorHint.classList.add('hidden'); }
      this.dom.btnPlayerOpenSettings?.classList.add('hidden');
    };

    switch (state) {
      case 'loading':
      case 'buffering':
        this._isPlayerPlaying = false;
        this.clearPlayerIdleTimer();
        this.dom.playerLoadingOverlay.classList.remove('hidden');
        this.dom.playerErrorOverlay.classList.add('hidden');
        hideCorsErrorHint();
        if (this.dom.playerLoadingText) {
          this.dom.playerLoadingText.textContent = state === 'buffering' ? 'Buffering...' : i18n.get('playerLoading');
        }
        break;
      case 'reconnecting':
        this._isPlayerPlaying = false;
        this.clearPlayerIdleTimer();
        this.dom.playerLoadingOverlay.classList.remove('hidden');
        this.dom.playerErrorOverlay.classList.add('hidden');
        hideCorsErrorHint();
        if (this.dom.playerLoadingText) {
          const maxRetries = Number(details?.maxRetries ?? 0);
          const attempt = Number(details?.attempt ?? 1);
          this.dom.playerLoadingText.textContent = maxRetries > 0
            ? i18n.get('playerReconnecting', { attempt, max: maxRetries })
            : i18n.get('playerReconnectingInfinite', { attempt });
        }
        break;
      case 'playing':
        this._isPlayerPlaying = true;
        this.dom.playerLoadingOverlay.classList.add('hidden');
        this.dom.playerErrorOverlay.classList.add('hidden');
        hideCorsErrorHint();
        if (this.player?.currentEngine === 'vlc' && typeof window !== 'undefined' && window.chrome?.webview) {
          this.dom.playerCenterHit?.classList.add('hidden');
          this.closePlayerToolsMenu(false);
        }
        this.updatePlayPauseUi(true);
        this.wakePlayerControls();
        break;
      case 'paused':
      case 'idle':
      case 'ready':
        this._isPlayerPlaying = false;
        this.dom.playerLoadingOverlay.classList.add('hidden');
        this.dom.playerErrorOverlay.classList.add('hidden');
        hideCorsErrorHint();
        this.updatePlayPauseUi(false);
        this.clearPlayerIdleTimer();
        break;
      case 'error':
        this._isPlayerPlaying = false;
        this.clearPlayerIdleTimer();
        this.dom.playerLoadingOverlay.classList.add('hidden');
        this.dom.playerErrorOverlay.classList.remove('hidden');
        this.updatePlayPauseUi(false);
        const detailStr = details?.details || details?.type || '';
        const baseErrorText = (details?.retriesExhausted && Number(details?.attempts) > 0)
          ? i18n.get('playerErrorRetriesExhausted', { max: details.attempts })
          : i18n.get('playerErrorPlayback');
        if (this.dom.playerErrorMsg) this.dom.playerErrorMsg.textContent = `${baseErrorText} ${detailStr}`.trim();
        this.addAppNotification('error', baseErrorText, `${this.currentPlayingItem?.name || ''} ${detailStr}`.trim());
        if (!this.isNativeApp() && details?.isCorsOrMixedContent) {
          if (this.dom.playerErrorHint) {
            this.dom.playerErrorHint.textContent = i18n.get('playerErrorCorsHint');
            this.dom.playerErrorHint.classList.remove('hidden');
          }
          this.dom.btnPlayerOpenSettings?.classList.remove('hidden');
        } else {
          hideCorsErrorHint();
        }
        break;
    }
  }

  updatePlayPauseUi(isPlaying) {
    if (!this.dom.iconPlayerPause || !this.dom.iconPlayerPlay) return;
    this.dom.iconPlayerPlay.classList.toggle('hidden', isPlaying);
    this.dom.iconPlayerPause.classList.toggle('hidden', !isPlaying);
    if (this.dom.iconCenterPlay && this.dom.iconCenterPause) {
      this.dom.iconCenterPlay.classList.toggle('hidden', isPlaying);
      this.dom.iconCenterPause.classList.toggle('hidden', !isPlaying);
    }
    this.dom.playerCenterHit?.classList.toggle('is-paused', Boolean(this.currentPlayingItem) && !isPlaying);
  }

  updateTimelineDisplay(currentTime, duration, position, isSeekable) {
    const isVod = Boolean(this.currentPlayingItem && this.currentPlayingItem.type !== ItemType.LIVE);
    const showDuration = isVod || (isSeekable && duration > 0);
    if (showDuration) {
      this.dom.playerTimelineRow?.classList.remove('hidden');
      if (this.dom.timeCurrent) { this.dom.timeCurrent.textContent = this.formatDuration(currentTime); this.dom.timeCurrent.classList.remove('hidden'); }
      if (this.dom.timeTotal) { this.dom.timeTotal.textContent = this.formatDuration(duration); this.dom.timeTotal.classList.remove('hidden'); }
      if (this.dom.currentProgramProgress) this.dom.currentProgramProgress.style.width = `${Math.min(100, Math.max(0, position * 100))}%`;
      if (this.dom.progressThumb) this.dom.progressThumb.style.left = `${Math.min(100, Math.max(0, position * 100))}%`;
      if (this.dom.currentProgramRemaining) this.dom.currentProgramRemaining.textContent = '';
    } else {
      this.dom.timeCurrent?.classList.add('hidden');
      this.dom.timeTotal?.classList.add('hidden');
      this.updateCurrentEpgDisplay();
    }
  }

  _renderImdbStarsHtml(breakdown) {
    const fullPath = 'M12 2.5l2.92 5.91 6.53.95-4.72 4.6 1.11 6.5L12 17.39 6.16 20.46l1.11-6.5-4.72-4.6 6.53-.95L12 2.5z';
    const fullCount = breakdown ? breakdown.full : 0;
    const halfCount = breakdown ? breakdown.half : 0;
    const stars = [];
    for (let i = 0; i < 5; i++) {
      if (i < fullCount) {
        stars.push(`<svg class="vod-star vod-star--filled" width="15" height="15" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="${fullPath}"/></svg>`);
      } else if (i === fullCount && halfCount === 1) {
        stars.push(`<svg class="vod-star vod-star--half" width="15" height="15" viewBox="0 0 24 24" aria-hidden="true"><path fill="rgba(148,163,184,0.32)" d="${fullPath}"/><path fill="currentColor" d="M12 2.5v14.89l-5.84 3.07 1.11-6.5-4.72-4.6 6.53-.95L12 2.5z"/></svg>`);
      } else {
        stars.push(`<svg class="vod-star vod-star--empty" width="15" height="15" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="${fullPath}"/></svg>`);
      }
    }
    return stars.join('');
  }

  _applyImdbRatingToSeriesModal(rawRating) {
    const el = this.dom.seriesModalRatingStars;
    if (!el) return;
    const breakdown = getRatingStarBreakdown(rawRating);
    const starsHtml = `<span class="vod-imdb-stars" aria-hidden="true">${this._renderImdbStarsHtml(breakdown)}</span>`;
    if (breakdown) {
      el.innerHTML = `${starsHtml}<span class="series-rating-score">IMDb ${this.escapeHtml(breakdown.scoreText)}</span>`;
      el.setAttribute('aria-label', `${i18n.get('vodImdbLabel')} ${breakdown.scoreText}/10`);
    } else {
      el.innerHTML = starsHtml;
      el.setAttribute('aria-label', `${i18n.get('vodImdbLabel')}: ${i18n.get('vodRatingUnavailable')}`);
    }
  }

  _applyImdbRatingToVodCard(rawRating) {
    const breakdown = getRatingStarBreakdown(rawRating);
    if (this.dom.vodInfoImdbScore) {
      this.dom.vodInfoImdbScore.textContent = breakdown ? `${breakdown.scoreText}/10` : '—';
    }
    if (this.dom.vodInfoImdbStars) {
      this.dom.vodInfoImdbStars.innerHTML = this._renderImdbStarsHtml(breakdown);
    }
    if (this.dom.vodInfoImdbBadge) {
      this.dom.vodInfoImdbBadge.classList.toggle('is-unavailable', !breakdown);
      const aria = breakdown
        ? `${i18n.get('vodImdbLabel')} ${breakdown.scoreText}/10`
        : `${i18n.get('vodImdbLabel')}: ${i18n.get('vodRatingUnavailable')}`;
      this.dom.vodInfoImdbBadge.setAttribute('aria-label', aria);
    }
  }

  async updateVodInfoDisplay() {
    const item = this.currentPlayingItem;
    const isVod = Boolean(item && item.type !== ItemType.LIVE);
    const mainPane = this.dom.playerSection?.parentElement;
    const hadVodInfo = Boolean(mainPane?.classList?.contains('has-vod-info'));

    if (!isVod) {
      this._vodInfoLoadToken = (this._vodInfoLoadToken || 0) + 1;
      this._lastVodInfoItemId = null;
      this.dom.playerVodInfoCard?.classList.add('hidden');
      this.dom.vodInfoSpinner?.classList.add('hidden');
      mainPane?.classList.remove('has-vod-info');
      if (hadVodInfo && typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => this.player?.reportLayout());
      }
      return;
    }

    this.dom.playerVodInfoCard?.classList.remove('hidden');
    mainPane?.classList.add('has-vod-info');
    if (!hadVodInfo && typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => this.player?.reportLayout());
    }

    if (this._lastVodInfoItemId === item.id) return;
    const loadToken = (this._vodInfoLoadToken || 0) + 1;
    this._vodInfoLoadToken = loadToken;
    this._lastVodInfoItemId = item.id;

    const isSeries = item.type === ItemType.SERIES;
    const matchingSeries = (isSeries && this.activeSeries)
      ? (
        (item.xtreamSeriesId && String(this.activeSeries.xtreamSeriesId || '') === String(item.xtreamSeriesId)) ||
        (item.seriesTitle && String(this.activeSeries.seriesTitle || '').toLowerCase() === String(item.seriesTitle).toLowerCase())
          ? this.activeSeries
          : null
      )
      : null;

    if (this.dom.vodInfoTypeBadge) {
      this.dom.vodInfoTypeBadge.textContent = i18n.get(isSeries ? 'homeSeries' : 'homeMovies');
    }
    if (this.dom.vodInfoTitle) {
      this.dom.vodInfoTitle.textContent = item.name || item.seriesTitle || '';
    }

    const metaPartsInitial = [];
    if (item.group) metaPartsInitial.push(item.group);
    if (item.duration > 0) metaPartsInitial.push(this.formatDuration(item.duration));
    if (this.dom.vodInfoMeta) {
      this.dom.vodInfoMeta.textContent = metaPartsInitial.join(' • ');
    }

    const initialPoster = this._getCachedPoster?.(item, false)
      || M3UParser.normalizeLogoUrl(item.logo)
      || (matchingSeries?.logo ? M3UParser.normalizeLogoUrl(matchingSeries.logo) : '')
      || '';
    if (this.dom.vodInfoPoster) {
      if (initialPoster && initialPoster !== 'assets/logo.svg') {
        this.dom.vodInfoPoster.referrerPolicy = 'no-referrer';
        this.dom.vodInfoPoster.src = initialPoster;
        this.dom.vodInfoPoster.classList.remove('hidden');
      } else {
        this.dom.vodInfoPoster.classList.add('hidden');
      }
    }

    const initialSynopsis = String(item.desc || item.plot || matchingSeries?.desc || '').trim();
    const initialRating = item.rating || matchingSeries?.rating || '';
    if (this.dom.vodInfoSynopsis) {
      this.dom.vodInfoSynopsis.textContent = initialSynopsis;
    }
    this._applyImdbRatingToVodCard(initialRating);

    const needsFetch = !initialSynopsis || !normalizeRating10(initialRating);
    if (!needsFetch) {
      this.dom.vodInfoSpinner?.classList.add('hidden');
      return;
    }

    this.dom.vodInfoSpinner?.classList.remove('hidden');
    try {
      const lookupItem = isSeries
        ? {
          ...item,
          name: item.seriesTitle || item.name,
          seriesTitle: item.seriesTitle || item.name,
          xtreamSeriesId: item.xtreamSeriesId || matchingSeries?.xtreamSeriesId || ''
        }
        : item;
      const meta = await resolveMediaMetadata(lookupItem, {
        kind: isSeries ? 'series' : 'movie',
        xtreamApi: this._buildActiveXtreamApi(),
        lang: i18n.currentLanguage
      });
      if (this._vodInfoLoadToken !== loadToken || this.currentPlayingItem?.id !== item.id) return;

      if (this.dom.vodInfoSynopsis) {
        const finalSynopsis = (initialSynopsis.length >= 20 ? initialSynopsis : (meta.synopsis || initialSynopsis))
          || i18n.get('movieNoSynopsis');
        this.dom.vodInfoSynopsis.textContent = finalSynopsis;
      }
      this._applyImdbRatingToVodCard(meta.rating || initialRating);
      if (meta.rating) {
        this._cacheResolvedRating?.(isSeries ? (matchingSeries || item) : item, meta.rating, isSeries);
      }

      const finalParts = [];
      if (meta.year) finalParts.push(meta.year);
      if (meta.genre) finalParts.push(meta.genre);
      else if (item.group) finalParts.push(item.group);
      if (meta.duration) finalParts.push(meta.duration);
      else if (item.duration > 0) finalParts.push(this.formatDuration(item.duration));
      if (this.dom.vodInfoMeta && finalParts.length > 0) {
        this.dom.vodInfoMeta.textContent = finalParts.join(' • ');
      }
      if (this.dom.vodInfoPoster && (!initialPoster || initialPoster === 'assets/logo.svg') && meta.poster) {
        this.dom.vodInfoPoster.referrerPolicy = 'no-referrer';
        this.dom.vodInfoPoster.src = meta.poster;
        this.dom.vodInfoPoster.classList.remove('hidden');
      }
    } catch {
      if (this._vodInfoLoadToken === loadToken && this.dom.vodInfoSynopsis && !initialSynopsis) {
        this.dom.vodInfoSynopsis.textContent = i18n.get('movieNoSynopsis');
      }
    } finally {
      if (this._vodInfoLoadToken === loadToken) {
        this.dom.vodInfoSpinner?.classList.add('hidden');
      }
    }
  }

  updateCurrentEpgDisplay() {
    const hasPlayingLive = Boolean(this.currentPlayingItem && this.currentPlayingItem.type === ItemType.LIVE);
    const shouldShowEpg = hasPlayingLive;

    if (!shouldShowEpg) {
      // Filmes e Séries: não exibir nada de EPG abaixo do player
      this._lastExtendedEpgSig = '';
      const mainPane = this.dom.playerSection?.parentElement;
      const hadLiveEpg = Boolean(mainPane?.classList?.contains('has-live-epg'));
      mainPane?.classList.remove('has-live-epg');
      if (hadLiveEpg && typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => this.player?.reportLayout());
      }
      if (!this.currentPlayingItem) this.dom.playerTimelineRow?.classList.add('hidden');
      this.dom.playerEpgCard?.classList.add('hidden');
      this.dom.browseEpgLoadMoreWrap?.classList.add('hidden');
      if (this.dom.browseEpgLoadMoreWrap) this.dom.browseEpgLoadMoreWrap.dataset.hasMore = 'false';
      if (this.dom.playerEpgExtendedList) this.dom.playerEpgExtendedList.innerHTML = '';
      if (this.dom.playerEpgExtendedCount) this.dom.playerEpgExtendedCount.textContent = '';
      return;
    }

    this.dom.playerEpgCard?.classList.remove('hidden');
    const mainPane = this.dom.playerSection?.parentElement;
    const hadLiveEpg = Boolean(mainPane?.classList?.contains('has-live-epg'));
    mainPane?.classList.add('has-live-epg');
    if (!hadLiveEpg && typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => this.player?.reportLayout());
    }

    const mode = (hasPlayingLive && this.browseEpgMode === 'channel') ? 'channel' : 'all';
    this.dom.btnEpgModeChannel?.classList.toggle('hidden', !hasPlayingLive);
    this.dom.btnEpgModeChannel?.classList.toggle('active', mode === 'channel');
    this.dom.btnEpgModeAll?.classList.toggle('active', mode === 'all');
    this.dom.inputBrowseEpgSearch?.classList.toggle('hidden', mode !== 'all');
    this.dom.playerEpgExtendedHeader?.classList.toggle('hidden', mode === 'channel');
    this.dom.playerEpgCard?.classList.toggle('is-all-channels', mode === 'all');
    this.dom.playerEpgExtendedList?.classList.toggle('is-channel-timeline', mode === 'channel');
    if (mode !== 'channel') {
      this.dom.epgTimelineNavBtns?.classList.add('hidden');
    }

    let prog = null;
    if (hasPlayingLive) {
      prog = this.epg.getCurrentProgram(this.currentPlayingItem.tvgId, this.currentPlayingItem.name);
      // Horário sempre oculto no topo pois já aparece no card da grade (evita repetição)
      this.dom.currentProgramTime?.classList.add('hidden');
      if (prog) {
        this.dom.playerTimelineRow?.classList.remove('hidden');
        this.dom.currentProgramTitle.textContent = prog.title;
        if (this.dom.currentProgramRemaining) this.dom.currentProgramRemaining.textContent = `${prog.remainingMinutes} min ${i18n.get('epgTimeRemaining')}`;
        if (this.dom.currentProgramProgress) this.dom.currentProgramProgress.style.width = `${prog.progress}%`;
        if (this.dom.progressThumb) this.dom.progressThumb.style.left = `${prog.progress}%`;
      } else {
        this.dom.playerTimelineRow?.classList.add('hidden');
        this.dom.currentProgramTitle.textContent = i18n.get('noEpgAvailable');
        if (this.dom.currentProgramRemaining) this.dom.currentProgramRemaining.textContent = '';
        if (this.dom.currentProgramProgress) this.dom.currentProgramProgress.style.width = '0%';
        if (this.dom.progressThumb) this.dom.progressThumb.style.left = '0%';
      }
      this.dom.currentProgramTitle?.classList.toggle('hidden', mode === 'channel' && Boolean(prog));
    } else {
      this.dom.playerTimelineRow?.classList.add('hidden');
      this.dom.currentProgramTime?.classList.add('hidden');
      this.dom.currentProgramTitle?.classList.remove('hidden');
      if (this.dom.currentProgramRemaining) this.dom.currentProgramRemaining.textContent = '';
      if (this.dom.currentProgramProgress) this.dom.currentProgramProgress.style.width = '0%';
      if (this.dom.progressThumb) this.dom.progressThumb.style.left = '0%';
    }

    if (!this.dom.playerEpgExtendedList) return;

    if (mode === 'channel') {
      this.dom.browseEpgLoadMoreWrap?.classList.add('hidden');
      const now = new Date();
      const nowMs = now.getTime();
      const timeline = typeof this.epg.getChannelTimeline === 'function'
        ? this.epg.getChannelTimeline(this.currentPlayingItem.tvgId, this.currentPlayingItem.name, now, { pastHours: 2, futureHours: 36 })
        : { programs: this.epg.getChannelPrograms(this.currentPlayingItem.tvgId, this.currentPlayingItem.name), currentIndex: 0 };
      const list = (timeline.programs || []).filter(p => p.stop.getTime() >= nowMs - 300000);
      const displayList = list.length > 0 ? list : (timeline.programs || []);
      this.dom.epgTimelineNavBtns?.classList.toggle('hidden', displayList.length <= 1);
      const minBucket = Math.floor(nowMs / 60000);
      const sig = `ch-tl|${this.currentPlayingItem.id}|${this.epg.timeshiftHours}|${prog?.title || ''}|${displayList.length}|${this.epg.channels.size}|${minBucket}`;
      if (displayList.length === 0) {
        this.dom.currentProgramTitle?.classList.remove('hidden');
      } else {
        const hasCurrentInTimeline = Boolean(prog && displayList.some(p =>
          p.title === prog.title || (nowMs >= p.start.getTime() && nowMs < p.stop.getTime())
        ));
        this.dom.currentProgramTitle?.classList.toggle('hidden', hasCurrentInTimeline);
      }
      if (sig === this._lastExtendedEpgSig) {
        this.syncLiveSkyEpgOverlay?.({ resetFocus: false, wake: false });
        return;
      }
      this._lastExtendedEpgSig = sig;

      if (this.dom.playerEpgExtendedCount) {
        this.dom.playerEpgExtendedCount.textContent = displayList.length > 0 ? `${displayList.length}` : '';
      }

      if (displayList.length === 0) {
        this._clearEpgDetailsForScope('browse');
        this.dom.playerEpgExtendedList.innerHTML = `<p class="help-text">${this.escapeHtml(i18n.get('noEpgAvailable'))}</p>`;
      } else {
        this._clearEpgDetailsForScope('browse');
        const viewDetailsTitle = this.escapeHtml(i18n.get('epgProgramViewDetails'));
        const todayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
        const lang = i18n.currentLanguage || 'pt-BR';
        this.dom.playerEpgExtendedList.innerHTML = displayList.map(p => {
          const startMs = p.start.getTime();
          const stopMs = p.stop.getTime();
          const isNow = nowMs >= startMs && nowMs < stopMs;
          const isPast = stopMs <= nowMs;
          const startStr = this.epg.formatTime(p.start);
          const stopStr = this.epg.formatTime(p.stop);
          const dayKey = `${p.start.getFullYear()}-${p.start.getMonth()}-${p.start.getDate()}`;
          const dateLabel = (dayKey !== todayKey && typeof this.epg.formatShortDate === 'function')
            ? `${this.epg.formatShortDate(p.start, lang)} • `
            : '';
          const totalMin = Math.max(1, Math.round((stopMs - startMs) / 60000));
          const remMin = isNow ? Math.max(0, Math.round((stopMs - nowMs) / 60000)) : 0;
          const pct = isNow && stopMs > startMs ? Math.min(100, Math.max(0, Math.round(((nowMs - startMs) / (stopMs - startMs)) * 100))) : 0;
          const metaRight = isNow
            ? `${remMin} min ${this.escapeHtml(i18n.get('epgTimeRemaining'))}`
            : (isPast ? this.escapeHtml(i18n.get('epgEnded')) : `${totalMin} min`);
          const detailKey = this._registerEpgDetail({
            title: p.title,
            desc: p.desc || '',
            channelName: this.currentPlayingItem?.name || '',
            startStr,
            stopStr,
            dateLabel,
            totalMin,
            remMin,
            isNow,
            isPast,
            pct
          }, 'browse');
          return `
            <div class="player-epg-extended-item ${isNow ? 'is-now' : (isPast ? 'is-past' : '')}" tabindex="0" role="button" data-epg-detail-key="${detailKey}" title="${viewDetailsTitle}">
              <div class="epg-ext-header">
                <span class="epg-ext-time">${isNow ? `<span class="epg-ext-live-dot" aria-hidden="true"></span>${this.escapeHtml(i18n.get('epgTimelineNow'))} • ` : this.escapeHtml(dateLabel)}${startStr} - ${stopStr}</span>
                <span class="epg-ext-duration">${metaRight}</span>
              </div>
              ${isNow ? `<div class="epg-ext-progress"><div class="epg-ext-progress-fill" style="width:${pct}%"></div></div>` : ''}
              <div class="epg-ext-body">
                <div class="epg-ext-title">${this.escapeHtml(p.title)}</div>
                ${p.desc ? `<div class="epg-ext-desc">${this.escapeHtml(p.desc)}</div>` : ''}
              </div>
            </div>
          `;
        }).join('');
        if (this.dom.playerEpgExtendedList.scrollLeft !== 0) {
          this.dom.playerEpgExtendedList.scrollLeft = 0;
        }
      }
      this.syncLiveSkyEpgOverlay?.({ resetFocus: false, wake: false });
      return;
    }

    const q = (this.dom.inputBrowseEpgSearch?.value || '').trim();
    const limit = Math.max(60, this.browseEpgAllLimit || 60);
    const minBucket = Math.floor(Date.now() / 60000);
    const ordered = this._collectLiveEpgRows(q, 12);
    const visible = ordered.slice(0, limit);
    const sig = `all|${hasPlayingLive ? this.currentPlayingItem.id : ''}|${this.epg.timeshiftHours}|${q}|${visible.length}|${ordered.length}|${this.epg.channels.size}|${minBucket}`;
    if (sig === this._lastExtendedEpgSig) return;
    this._lastExtendedEpgSig = sig;

    if (this.dom.playerEpgExtendedCount) {
      this.dom.playerEpgExtendedCount.textContent = ordered.length > 0
        ? i18n.get('epgChannelsFound', { count: `${visible.length}/${ordered.length}` })
        : '';
    }

    if (visible.length === 0) {
      this.dom.playerEpgExtendedList.innerHTML = `<p class="help-text">${this.escapeHtml(i18n.get('epgNoData'))}</p>`;
      this.dom.browseEpgLoadMoreWrap?.classList.add('hidden');
      return;
    }

    const activeBrowseEpgId = document.activeElement?.getAttribute?.('data-browse-epg-play-id');
    this.dom.playerEpgExtendedList.innerHTML = this._buildLiveEpgChannelRowsHtml(
      visible,
      'data-browse-epg-play-id',
      hasPlayingLive ? this.currentPlayingItem.id : null
    );
    if (activeBrowseEpgId) {
      const escaped = activeBrowseEpgId.replace(/["\\]/g, '\\$&');
      const refocused = this.dom.playerEpgExtendedList.querySelector(`[data-browse-epg-play-id="${escaped}"]`);
      if (refocused) refocused.focus({ preventScroll: true });
    }

    if (this.dom.browseEpgLoadMoreWrap && this.dom.btnBrowseEpgLoadMore) {
      this.dom.browseEpgLoadMoreWrap.classList.add('hidden');
      this.dom.browseEpgLoadMoreWrap.dataset.hasMore = visible.length < ordered.length ? 'true' : 'false';
      if (visible.length < ordered.length) {
        this.dom.btnBrowseEpgLoadMore.textContent = i18n.get('btnLoadMore', { shown: visible.length, total: ordered.length });
      }
    }
    this.syncLiveSkyEpgOverlay?.({ resetFocus: false, wake: false });
  }

  _getLiveChannelNumber(item) {
    if (!item) return '';
    const liveList = (Array.isArray(this.currentFilteredItems) && this.currentFilteredItems.some(x => x?.type === ItemType.LIVE))
      ? this.currentFilteredItems.filter(x => x?.type === ItemType.LIVE)
      : (this.playlist?.items || []).filter(x => x?.type === ItemType.LIVE);
    const idx = liveList.findIndex(x => String(x.id) === String(item.id));
    return idx >= 0 ? String(idx + 1) : '';
  }

  syncLiveSkyEpgOverlay(opts = {}) {
    const isLive = Boolean(this.isLiveTvPlaybackActive?.());
    const inFs = Boolean(this.isPlayerFullscreen?.());
    this.dom.playerContainer?.classList.toggle('is-live-sky-active', isLive);
    if (!isLive) {
      this.dom.liveSkyEpgOverlay?.classList.add('hidden');
      this._skyEpgPrograms = [];
      this._skyEpgChannelId = null;
      this._skyEpgCurrentIndex = -1;
      return;
    }

    const item = this.currentPlayingItem;
    const now = new Date();
    const nowMs = now.getTime();
    const lang = i18n.currentLanguage || 'pt-BR';
    const timeline = typeof this.epg.getChannelTimeline === 'function'
      ? this.epg.getChannelTimeline(item.tvgId, item.name, now, { pastHours: 12, futureHours: 36 })
      : { programs: [], currentIndex: -1 };
    const channelChanged = String(this._skyEpgChannelId) !== String(item.id);
    this._skyEpgChannelId = item.id;
    this._skyEpgPrograms = timeline.programs || [];
    this._skyEpgCurrentIndex = timeline.currentIndex;

    if (channelChanged || opts.resetFocus || this._skyEpgFocusIdx < 0 || this._skyEpgFocusIdx >= this._skyEpgPrograms.length) {
      this._skyEpgFocusIdx = Math.max(0, timeline.currentIndex);
    }

    if (typeof window !== 'undefined' && typeof window.androidBridge?.setLiveEpgOverlayData === 'function') {
      const qualityBadge = EPGParser.extractQualityBadge ? EPGParser.extractQualityBadge(item.name) : '';
      const payloadPrograms = this._skyEpgPrograms.map(p => ({
        title: p.title || '',
        desc: p.desc || '',
        category: p.category || '',
        startMs: p.startMs ?? p.start.getTime(),
        stopMs: p.stopMs ?? p.stop.getTime(),
        formattedStart: p.formattedStart || this.epg.formatTime(p.start),
        formattedStop: p.formattedStop || this.epg.formatTime(p.stop),
        dateLabel: typeof this.epg.formatShortDate === 'function' ? this.epg.formatShortDate(p.start, lang) : ''
      }));
      const payload = {
        channelId: String(item.id || ''),
        channelNumber: this._getLiveChannelNumber(item),
        channelName: item.name || '',
        qualityBadge,
        nowMs,
        currentIndex: timeline.currentIndex,
        noEpgLabel: i18n.get('noEpgAvailable'),
        endedLabel: i18n.get('epgEnded'),
        nowLabel: i18n.get('epgBackToNow'),
        minus12Label: i18n.get('epgJumpMinus12h'),
        plus12Label: i18n.get('epgJumpPlus12h'),
        remainingSuffix: i18n.get('epgTimeRemaining'),
        navHint: i18n.get('epgNavHint'),
        programs: payloadPrograms
      };
      const sig = `${payload.channelId}|${payload.currentIndex}|${Math.floor(nowMs / 60000)}|${payloadPrograms.length}|${payloadPrograms[0]?.title || ''}`;
      if (sig !== this._lastAndroidSkySig || channelChanged) {
        this._lastAndroidSkySig = sig;
        try {
          window.androidBridge.setLiveEpgOverlayData(JSON.stringify(payload));
        } catch (_) { /* ignore bridge serialization errors */ }
      }
    }

    if (!this.dom.liveSkyEpgOverlay) return;
    const shouldShow = isLive && inFs && !this._skyEpgManualHidden;
    this.dom.liveSkyEpgOverlay.classList.toggle('hidden', !shouldShow);
    if (!shouldShow) return;

    this._renderSkyEpgOverlayState(now);
    if (opts.wake) {
      this.wakePlayerControls(5000);
    }
  }

  _renderSkyEpgOverlayState(now = new Date()) {
    const item = this.currentPlayingItem;
    if (!item || !this.dom.liveSkyEpgOverlay) return;
    const nowMs = now instanceof Date ? now.getTime() : Date.now();
    const lang = i18n.currentLanguage || 'pt-BR';
    const programs = this._skyEpgPrograms || [];
    const curIdx = this._skyEpgCurrentIndex;
    const focusIdx = programs.length > 0 ? Math.max(0, Math.min(programs.length - 1, this._skyEpgFocusIdx)) : -1;
    this._skyEpgFocusIdx = focusIdx;
    const focused = focusIdx >= 0 ? programs[focusIdx] : null;
    const qualityBadge = typeof EPGParser.extractQualityBadge === 'function' ? EPGParser.extractQualityBadge(item.name) : '';

    // Row 1: Date, 30-min ruler & white now tick
    if (this.dom.skyEpgDate) {
      const refDate = focused?.start || now;
      this.dom.skyEpgDate.textContent = typeof this.epg.formatShortDate === 'function'
        ? this.epg.formatShortDate(refDate, lang)
        : refDate.toLocaleDateString(lang);
    }
    if (this.dom.skyEpgClock) {
      this.dom.skyEpgClock.textContent = this.dom.headerClockTime?.textContent || this.epg.formatTime(now);
    }
    const anchorMs = focused ? focused.startMs : nowMs;
    const anchorDate = new Date(anchorMs);
    anchorDate.setSeconds(0, 0);
    anchorDate.setMinutes(anchorDate.getMinutes() >= 30 ? 30 : 0);
    const rulerStartMs = anchorDate.getTime();
    const rulerSpanMs = 90 * 60000; // 3 half-hour intervals = 4 markers (e.g. 14:00, 14:30, 15:00, 15:30)
    if (this.dom.skyEpgTimeMarkers) {
      const markers = [];
      for (let i = 0; i < 4; i++) {
        markers.push(`<span>${this.epg.formatTime(new Date(rulerStartMs + i * 30 * 60000))}</span>`);
      }
      this.dom.skyEpgTimeMarkers.innerHTML = markers.join('');
    }
    if (this.dom.skyEpgNowTick) {
      if (nowMs >= rulerStartMs && nowMs <= rulerStartMs + rulerSpanMs) {
        const pct = Math.min(100, Math.max(0, ((nowMs - rulerStartMs) / rulerSpanMs) * 100));
        this.dom.skyEpgNowTick.style.left = `${pct}%`;
        this.dom.skyEpgNowTick.classList.remove('hidden');
      } else {
        this.dom.skyEpgNowTick.classList.add('hidden');
      }
    }

    // Row 2: Channel cell + Horizontal program track
    if (this.dom.skyEpgChNum) {
      this.dom.skyEpgChNum.textContent = this._getLiveChannelNumber(item);
    }
    if (this.dom.skyEpgChName) {
      this.dom.skyEpgChName.textContent = item.name || '';
    }
    if (this.dom.skyEpgChLogo) {
      const logoUrl = this._getCachedPoster?.(item, false) || M3UParser.normalizeLogoUrl(item.logo) || '';
      if (logoUrl) {
        this.dom.skyEpgChLogo.src = logoUrl;
        this.dom.skyEpgChLogo.classList.remove('hidden');
      } else {
        this.dom.skyEpgChLogo.classList.add('hidden');
      }
    }

    if (this.dom.skyEpgTrack) {
      if (programs.length === 0) {
        this.dom.skyEpgTrack.innerHTML = `
          <div class="sky-epg-prog is-focused">
            <span class="sky-epg-prog-title">${this.escapeHtml(item.name || i18n.get('noEpgAvailable'))}</span>
            ${qualityBadge ? `<span class="sky-epg-quality-badge">${this.escapeHtml(qualityBadge)}</span>` : ''}
          </div>
        `;
      } else {
        this.dom.skyEpgTrack.innerHTML = programs.map((p, idx) => {
          const isFocused = idx === focusIdx;
          const isNow = nowMs >= p.startMs && nowMs < p.stopMs;
          const totalDur = Math.max(1, p.stopMs - p.startMs);
          const pct = isNow ? Math.min(100, Math.max(0, Math.round(((nowMs - p.startMs) / totalDur) * 100))) : 0;
          const showChevron = isNow || p.startMs < rulerStartMs;
          return `
            <button type="button" class="sky-epg-prog ${isFocused ? 'is-focused' : ''}" data-sky-idx="${idx}" role="option" aria-selected="${isFocused ? 'true' : 'false'}">
              ${showChevron ? '<span class="sky-epg-prog-chevron" aria-hidden="true">‹</span>' : ''}
              <span class="sky-epg-prog-title">${this.escapeHtml(p.title)}</span>
              ${qualityBadge && (isFocused || isNow) ? `<span class="sky-epg-quality-badge">${this.escapeHtml(qualityBadge)}</span>` : ''}
              ${!isFocused ? `<span class="sky-epg-prog-time-inline">${p.formattedStart}</span>` : ''}
              ${isNow ? `<span class="sky-epg-prog-progress"><span class="sky-epg-prog-progress-fill" style="width:${pct}%"></span></span>` : ''}
            </button>
          `;
        }).join('');
        const focusedEl = this.dom.skyEpgTrack.querySelector('.sky-epg-prog.is-focused');
        focusedEl?.scrollIntoView?.({ block: 'nearest', inline: 'start' });
      }
    }

    // Row 3: Footer shortcuts + Focused program synopsis
    if (this.dom.btnSkyJumpNow) {
      this.dom.btnSkyJumpNow.classList.toggle('hidden', programs.length === 0 || curIdx < 0 || focusIdx === curIdx);
    }
    if (focused) {
      const isNow = nowMs >= focused.startMs && nowMs < focused.stopMs;
      const isPast = focused.stopMs <= nowMs;
      const statusPart = isNow
        ? ` • ${Math.max(0, Math.round((focused.stopMs - nowMs) / 60000))} min ${i18n.get('epgTimeRemaining')}`
        : (isPast ? ` • ${i18n.get('epgEnded')}` : '');
      if (this.dom.skyEpgFocusTime) {
        this.dom.skyEpgFocusTime.textContent = `${focused.formattedStart} – ${focused.formattedStop}${statusPart}`;
      }
      if (this.dom.skyEpgFocusBadge) {
        if (focused.category) {
          this.dom.skyEpgFocusBadge.textContent = focused.category;
          this.dom.skyEpgFocusBadge.classList.remove('hidden');
        } else {
          this.dom.skyEpgFocusBadge.classList.add('hidden');
        }
      }
      if (this.dom.skyEpgFocusDesc) {
        this.dom.skyEpgFocusDesc.textContent = focused.desc || '';
      }
    } else {
      if (this.dom.skyEpgFocusTime) this.dom.skyEpgFocusTime.textContent = i18n.get('noEpgAvailable');
      this.dom.skyEpgFocusBadge?.classList.add('hidden');
      if (this.dom.skyEpgFocusDesc) this.dom.skyEpgFocusDesc.textContent = i18n.get('epgNavHint');
    }
  }

  stepSkyEpgProgram(delta) {
    if (!this.isLiveTvPlaybackActive?.() || !this.isPlayerFullscreen?.()) return false;
    this._skyEpgManualHidden = false;
    this.dom.liveSkyEpgOverlay?.classList.remove('hidden');
    if (this._skyEpgPrograms.length === 0) {
      this.syncLiveSkyEpgOverlay({ resetFocus: true, wake: true });
      return false;
    }
    const step = Number(delta) < 0 ? -1 : 1;
    this._skyEpgFocusIdx = Math.max(0, Math.min(this._skyEpgPrograms.length - 1, this._skyEpgFocusIdx + step));
    this._renderSkyEpgOverlayState();
    this.wakePlayerControls(5000);
    return true;
  }

  jumpSkyEpgHours(hoursDelta) {
    if (!this.isLiveTvPlaybackActive?.() || !this.isPlayerFullscreen?.()) return false;
    const programs = this._skyEpgPrograms || [];
    if (programs.length === 0) return false;
    const dir = Number(hoursDelta) < 0 ? -1 : 1;
    const curIdx = Math.max(0, Math.min(programs.length - 1, this._skyEpgFocusIdx));
    const targetMs = programs[curIdx].startMs + Number(hoursDelta) * 3600000;
    let bestIdx = curIdx;
    let bestDiff = Infinity;
    for (let i = 0; i < programs.length; i++) {
      const diff = Math.abs(programs[i].startMs - targetMs);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestIdx = i;
      }
    }
    if (bestIdx === curIdx) {
      bestIdx = Math.max(0, Math.min(programs.length - 1, curIdx + dir));
    }
    this._skyEpgManualHidden = false;
    this._skyEpgFocusIdx = bestIdx;
    this.dom.liveSkyEpgOverlay?.classList.remove('hidden');
    this._renderSkyEpgOverlayState();
    this.wakePlayerControls(5000);
    return true;
  }

  jumpSkyEpgToNow() {
    if (!this.isLiveTvPlaybackActive?.() || !this.isPlayerFullscreen?.()) return false;
    if (this._skyEpgCurrentIndex < 0 || this._skyEpgPrograms.length === 0) return false;
    this._skyEpgManualHidden = false;
    this._skyEpgFocusIdx = this._skyEpgCurrentIndex;
    this.dom.liveSkyEpgOverlay?.classList.remove('hidden');
    this._renderSkyEpgOverlayState();
    this.wakePlayerControls(5000);
    return true;
  }

  toggleLiveSkyEpgOverlay() {
    if (!this.isLiveTvPlaybackActive?.() || !this.isPlayerFullscreen?.()) return false;
    const isIdle = Boolean(this.dom.playerContainer?.classList.contains('is-user-idle'));
    const isHidden = Boolean(this.dom.liveSkyEpgOverlay?.classList.contains('hidden')) || isIdle;
    if (isHidden) {
      this._skyEpgManualHidden = false;
      this.syncLiveSkyEpgOverlay({ resetFocus: false, wake: true });
    } else {
      this._skyEpgManualHidden = true;
      this.dom.liveSkyEpgOverlay?.classList.add('hidden');
    }
    return true;
  }

  updateTrackSelectors({ audioTracks, subtitleTracks, currentAudioTrack, currentSubtitleTrack }) {
    if (this.dom.selectPlayerAudio) {
      const sel = this.dom.selectPlayerAudio;
      sel.innerHTML = `<option value="-1">${this.escapeHtml(i18n.get('playerAudioDefault'))}</option>`;
      (audioTracks || []).forEach(t => {
        const opt = document.createElement('option');
        opt.value = t.id;
        opt.textContent = t.name ? `Áudio: ${t.name}` : `Faixa ${t.id}`;
        if (t.id === currentAudioTrack) opt.selected = true;
        sel.appendChild(opt);
      });
    }
    if (this.dom.selectPlayerSubtitles) {
      const sel = this.dom.selectPlayerSubtitles;
      sel.innerHTML = `<option value="-1">${this.escapeHtml(i18n.get('playerSubtitlesNone'))}</option>`;
      (subtitleTracks || []).forEach(t => {
        const opt = document.createElement('option');
        opt.value = t.id;
        opt.textContent = t.name ? `Legenda: ${t.name}` : `Legenda ${t.id}`;
        if (t.id === currentSubtitleTrack) opt.selected = true;
        sel.appendChild(opt);
      });
    }
  }

  async checkAppUpdates(isManual = false) {
    if (isManual && this.dom.settingsUpdateStatus) {
      this.dom.settingsUpdateStatus.textContent = i18n.get('updateChecking');
    }
    const info = await UpdateChecker.checkForUpdates();
    const hasUpdate = Boolean(info?.available || info?.hasUpdate);
    if (hasUpdate) {
      const notifTitle = i18n.get('updateNotificationTitle');
      const notifBody = i18n.get('updateNotificationBody', { latest: info.latestVersion, current: info.currentVersion });
      this.addUpdateNotification(info, { showToast: true, forceToast: isManual });

      if (window.androidBridge?.notifyUpdateAvailable && info.apkDownloadUrl) {
        try {
          window.androidBridge.notifyUpdateAvailable(
            info.latestVersion, notifTitle, notifBody, info.releaseNotes || '',
            info.apkDownloadUrl, info.apkAssetName || '', info.sha256SumsUrl || '', info.releaseUrl || ''
          );
        } catch {}
      }

      if (isManual && this.dom.settingsUpdateStatus) {
        this.dom.settingsUpdateStatus.innerHTML = `
          <span>${this.escapeHtml(notifBody)}</span>
          <button type="button" class="btn-amber" id="btn-inline-settings-update" style="margin-left:0.5rem; font-size:0.74rem; padding:0.25rem 0.6rem;">${this.escapeHtml(i18n.get('btnUpdateNow'))}</button>
        `;
        document.getElementById('btn-inline-settings-update')?.addEventListener('click', () => {
          this.dismissUpdateToast({ rememberDismissal: true });
          this.triggerAppUpdate(info);
        });
      }
    } else {
      this.pruneObsoleteUpdateNotifications();
      if (isManual && this.dom.settingsUpdateStatus) {
        this.dom.settingsUpdateStatus.textContent = i18n.get('updateUpToDate');
      }
    }
  }

  _syncPlayerEngineSelect(selectEl, savedEngine = 'hls') {
    if (!selectEl) return 'hls';
    const isDesktop = Boolean(window.chrome?.webview);
    const isAndroid = typeof window !== 'undefined' && Boolean(window.androidBridge);
    const hlsOpt = selectEl.querySelector('option[value="hls"]');
    if (hlsOpt) {
      hlsOpt.textContent = i18n.get(isAndroid ? 'playerEngineExo' : 'playerEngineHls');
    }
    const vlcOpt = selectEl.querySelector('option[value="vlc"]');
    if (vlcOpt) {
      vlcOpt.disabled = !isDesktop;
      vlcOpt.textContent = !isDesktop
        ? `Player VLC (${i18n.get('playerEngineWebOnlyHint')})`
        : i18n.get('playerEngineVlc');
    }
    const effectiveEngine = (!isDesktop && savedEngine === 'vlc') ? 'hls' : (savedEngine || 'hls');
    selectEl.value = effectiveEngine;
    return effectiveEngine;
  }

  updatePlayerEngineNotice(engine, targetEl, ensureProxy = true) {
    if (!targetEl) return;
    const isAndroid = typeof window !== 'undefined' && Boolean(window.androidBridge);
    if (isAndroid) {
      targetEl.classList.remove('is-vlc');
      targetEl.innerHTML = `<div>${this.escapeHtml(i18n.get('playerEngineExoNotice'))}</div>`;
      return;
    }
    const isVlc = engine === 'vlc';
    targetEl.classList.toggle('is-vlc', isVlc);
    const mainMsg = i18n.get(isVlc ? 'playerEngineVlcNotice' : 'playerEngineHlsNotice');
    const proxyUrl = (typeof window !== 'undefined' && typeof window.__fluiLocalProxyUrl === 'string') ? window.__fluiLocalProxyUrl : '';
    const subHtml = (!isVlc && proxyUrl)
      ? `<div class="engine-choice-notice-sub">${this.escapeHtml(i18n.get('localProxyAutoActive', { url: proxyUrl }))}</div>`
      : '';
    targetEl.innerHTML = `<div>${this.escapeHtml(mainMsg)}</div>${subHtml}`;
    if (!isVlc && ensureProxy && !proxyUrl) {
      this.ensureLocalProxyStarted();
    }
  }

  handleLocalProxyStatus(status) {
    if (!status?.active || !status?.url) return;
    if (typeof window !== 'undefined') {
      window.__fluiLocalProxyUrl = status.url;
    }
    if (this.dom.localProxyDetectStatus) {
      this.dom.localProxyDetectStatus.innerHTML = `<span style="color: var(--accent-green); font-weight: 600;">${this.escapeHtml(i18n.get('localProxyAutoActive', { url: status.url }))}</span>`;
    }
    if (this.dom.settingsPlayerEngineSelect?.value === 'hls' && this.dom.settingsPlayerEngineNotice) {
      this.updatePlayerEngineNotice('hls', this.dom.settingsPlayerEngineNotice, false);
    }
    if (this.dom.selectEditPlayerEngine?.value === 'hls' && this.dom.editPlayerEngineNotice) {
      this.updatePlayerEngineNotice('hls', this.dom.editPlayerEngineNotice, false);
    }
  }

  async ensureLocalProxyStarted() {
    if (typeof window === 'undefined' || window.androidBridge) return;
    if (window.chrome?.webview) {
      if (window.__fluiLocalProxyUrl) {
        this.handleLocalProxyStatus({ active: true, url: window.__fluiLocalProxyUrl });
        return;
      }
      if (!this._localProxyRequested) {
        this._localProxyRequested = true;
        this.player?.notifyNativeVlc?.('ENSURE_LOCAL_PROXY');
      }
      return;
    }

    if (window.__fluiLocalProxyUrl) {
      this.handleLocalProxyStatus({ active: true, url: window.__fluiLocalProxyUrl });
      return;
    }
    if (this._localProxyProbeInFlight) return;
    this._localProxyProbeInFlight = true;
    try {
      await this.detectLocalProxy();
    } finally {
      this._localProxyProbeInFlight = false;
    }
  }

  async detectLocalProxy() {
    if (typeof window === 'undefined' || window.androidBridge || window.chrome?.webview) return;
    const probeUrls = [];
    const loc = window.location;
    if (loc && (loc.hostname === '127.0.0.1' || loc.hostname === 'localhost')) {
      probeUrls.push(`${loc.origin}/health`);
    }
    if (!probeUrls.includes('http://127.0.0.1:5055/health')) {
      probeUrls.push('http://127.0.0.1:5055/health');
    }
    probeUrls.push('http://127.0.0.1:8787/health');

    for (const healthUrl of probeUrls) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1100);
        const res = await fetch(healthUrl, { signal: controller.signal });
        clearTimeout(timer);
        if (!res.ok) continue;
        const data = await res.json();
        if (data?.status === 'ok') {
          if (data.proxyUrl) {
            this.handleLocalProxyStatus({ active: true, url: data.proxyUrl });
            return;
          }
          if (healthUrl.includes(':8787')) {
            if (this.dom.localProxyDetectStatus) {
              this.dom.localProxyDetectStatus.innerHTML = `<span style="color: var(--accent-green); font-weight: 600;">${this.escapeHtml(i18n.get('localBridgeActive'))}</span>`;
            }
            const cfg = storage.getSettings();
            if (!cfg.corsProxy) {
              cfg.corsProxy = 'http://127.0.0.1:8787/?';
              storage.saveSettings(cfg);
              if (this.dom.corsInput) this.dom.corsInput.value = cfg.corsProxy;
            }
            return;
          }
        }
      } catch {}
    }
  }

  formatDuration(seconds) {
    if (!seconds || isNaN(seconds) || seconds < 0) return '00:00:00';
    const total = Math.floor(seconds);
    return `${String(Math.floor(total / 3600)).padStart(2, '0')}:${String(Math.floor((total % 3600) / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  }

  escapeHtml(str) {
    if (!str || typeof str !== 'string') return '';
    return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
  }
}

function startFluiStream() {
  if (!window.fluiStreamApp) {
    window.fluiStreamApp = new FluiStreamApp();
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startFluiStream);
  } else {
    startFluiStream();
  }
}
