'use strict';

const SITE_LABELS = {
  kakuyomu: 'カクヨム',
  syosetu: 'なろう',
  nocturne: 'ノクターン'
};

const STORAGE = {
  proxyUrl: 'wnb:proxyUrl',
  proxyToken: 'wnb:proxyToken',
  bookmarks: 'wnb:bookmarks',
  history: 'wnb:history',
  shioriPrefix: 'wnb:shiori:',
  lastSession: 'wnb:lastSession',
  fontSize: 'ebook:fontSize',
  lineHeight: 'ebook:lineHeight',
  fontFamily: 'ebook:fontFamily',
  bg: 'ebook:bg',
  text: 'ebook:text',
  vertical: 'ebook:vertical'
};

const BATCH_DELAY_MS = 1200;

const state = {
  mode: 'home', // 'home' | 'toc' | 'read'
  proxyUrl: (localStorage.getItem(STORAGE.proxyUrl) || '').replace(/\/+$/, ''),
  proxyToken: localStorage.getItem(STORAGE.proxyToken) || '',
  fontSize: Number(localStorage.getItem(STORAGE.fontSize) || 18),
  lineHeight: Number(localStorage.getItem(STORAGE.lineHeight) || 1.8),
  fontFamily: localStorage.getItem(STORAGE.fontFamily) || "'Hiragino Kaku Gothic ProN','Hiragino Sans',sans-serif",
  bg: localStorage.getItem(STORAGE.bg) || '#fcf8ef',
  text: localStorage.getItem(STORAGE.text) || '#2b2b2b',
  vertical: localStorage.getItem(STORAGE.vertical) === '1',
  verticalPage: 0,
  verticalMaxPage: 0,

  currentWork: null,
  currentEpisode: null,
  currentEpisodeFromCache: false,
  cachedUrls: new Set(),        // Cached episode URLs for currentWork
  cachedCounts: new Map(),      // workId -> cached episode count
  online: navigator.onLine !== false,

  download: {
    active: false,
    cancelled: false,
    workId: '',
    done: 0,
    total: 0,
    currentTitle: '',
    message: ''
  },

  checkingUpdates: false,
  updateSummary: '',
  loading: false,
  error: ''
};

// ---------------------------------------------------------------------------
// Storage Helpers
// ---------------------------------------------------------------------------

function loadJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveJson(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

function getBookmarks() {
  return loadJson(STORAGE.bookmarks, []);
}

function saveBookmarks(list) {
  saveJson(STORAGE.bookmarks, list);
}

function isBookmarked(workId) {
  return getBookmarks().some(b => b.workId === workId);
}

function toggleBookmark(workMeta) {
  if (!workMeta || !workMeta.workId) return;
  const list = getBookmarks();
  const idx = list.findIndex(b => b.workId === workMeta.workId);
  if (idx >= 0) {
    list.splice(idx, 1);
  } else {
    list.unshift({
      workId: workMeta.workId,
      site: workMeta.site,
      workUrl: workMeta.workUrl,
      title: workMeta.title || workMeta.workTitle || workMeta.workId,
      author: workMeta.author || '',
      totalEpisodes: workMeta.totalEpisodes || 0,
      addedAt: Date.now()
    });
  }
  saveBookmarks(list);
}

function updateBookmarkMeta(workMeta) {
  if (!workMeta || !workMeta.workId) return;
  const list = getBookmarks();
  const item = list.find(b => b.workId === workMeta.workId);
  if (!item) return;
  if (workMeta.title) item.title = workMeta.title;
  if (workMeta.author) item.author = workMeta.author;
  if (typeof workMeta.totalEpisodes === 'number' && workMeta.totalEpisodes > 0) {
    item.totalEpisodes = workMeta.totalEpisodes;
  }
  if (workMeta.clearUpdate) {
    item.hasUpdate = false;
    item.newEpisodeCount = 0;
  }
  if (typeof workMeta.hasUpdate === 'boolean') {
    item.hasUpdate = workMeta.hasUpdate;
  }
  if (typeof workMeta.newEpisodeCount === 'number') {
    item.newEpisodeCount = workMeta.newEpisodeCount;
  }
  saveBookmarks(list);
}

function getHistory() {
  return loadJson(STORAGE.history, []);
}

function recordHistory(meta) {
  if (!meta || !meta.workId) return;
  let list = getHistory().filter(item => item.workId !== meta.workId);
  list.unshift({
    workId: meta.workId,
    site: meta.site,
    workUrl: meta.workUrl,
    title: meta.title || meta.workTitle || meta.workId,
    author: meta.author || '',
    totalEpisodes: meta.totalEpisodes || 0,
    updatedAt: Date.now()
  });
  if (list.length > 20) list = list.slice(0, 20);
  saveJson(STORAGE.history, list);
}

function getShiori(workId) {
  if (!workId) return null;
  return loadJson(STORAGE.shioriPrefix + workId, null);
}

function saveShiori(workId, data) {
  if (!workId) return;
  const prev = getShiori(workId) || {};
  saveJson(STORAGE.shioriPrefix + workId, {
    ...prev,
    ...data,
    updatedAt: Date.now()
  });
}

function getLastSession() {
  return loadJson(STORAGE.lastSession, null);
}

function saveLastSession() {
  saveJson(STORAGE.lastSession, {
    mode: state.mode,
    workId: state.currentEpisode?.workId || state.currentWork?.workId || null,
    workUrl: state.currentEpisode?.workUrl || state.currentWork?.workUrl || null,
    episodeUrl: state.currentEpisode?.episodeUrl || null,
    updatedAt: Date.now()
  });
}

function saveCurrentReadingPosition() {
  if (state.mode !== 'read' || !state.currentEpisode) return;
  const workId = state.currentEpisode.workId;
  if (state.vertical) {
    const maxPage = Math.max(0, state.verticalMaxPage || 0);
    const page = Math.max(0, Math.min(maxPage, state.verticalPage || 0));
    saveShiori(workId, {
      episodeUrl: state.currentEpisode.episodeUrl,
      verticalPage: page,
      verticalRatio: maxPage > 0 ? page / maxPage : 0
    });
  } else {
    saveShiori(workId, {
      episodeUrl: state.currentEpisode.episodeUrl,
      scrollY: Math.round(window.scrollY)
    });
  }
  saveLastSession();
}

function savePrefs() {
  localStorage.setItem(STORAGE.fontSize, String(state.fontSize));
  localStorage.setItem(STORAGE.lineHeight, String(state.lineHeight));
  localStorage.setItem(STORAGE.fontFamily, state.fontFamily);
  localStorage.setItem(STORAGE.bg, state.bg);
  localStorage.setItem(STORAGE.text, state.text);
  localStorage.setItem(STORAGE.vertical, state.vertical ? '1' : '0');
}

async function refreshCacheStats() {
  if (!window.OfflineDB) return;
  state.cachedCounts = await window.OfflineDB.getCachedCountsByWork();
  if (state.currentWork) {
    state.cachedUrls = await window.OfflineDB.getCachedEpisodeUrls(state.currentWork.workId);
  }
}

// ---------------------------------------------------------------------------
// Theme & Display Preferences (inherited from reference-ui.html)
// ---------------------------------------------------------------------------

function luminance(hex) {
  const c = hex.replace('#', '');
  const r = parseInt(c.substr(0, 2), 16) / 255;
  const g = parseInt(c.substr(2, 2), 16) / 255;
  const b = parseInt(c.substr(4, 2), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function applyTheme() {
  document.body.style.setProperty('--bg', state.bg);
  document.body.style.setProperty('--text', state.text);
  const lum = luminance(state.bg);
  const isDark = lum < 0.38;
  document.body.classList.toggle('dark', isDark);

  const themeMeta = document.getElementById('themeColorMeta');
  if (themeMeta) themeMeta.setAttribute('content', state.bg);

  if (isDark) {
    document.body.style.setProperty('--panel', '#26262b');
    document.body.style.setProperty('--border', '#3a3a40');
    document.body.style.setProperty('--muted', '#9a9aa0');
    if (['#2b2b2b', '#1a1a1a', '#4f463c'].includes(state.text.toLowerCase())) {
      document.body.style.setProperty('--text', '#f0e8dc');
    }
  } else {
    document.body.style.setProperty('--panel', '#ffffff');
    document.body.style.setProperty('--border', '#e8dcc8');
    document.body.style.setProperty('--muted', '#8a7a68');
  }

  document.body.style.setProperty('--size', state.fontSize + 'px');
  document.body.style.setProperty('--lh', String(state.lineHeight));
  document.body.style.setProperty('--font', state.fontFamily);
  document.body.classList.toggle('vertical', state.vertical && state.mode === 'read');

  document.getElementById('fontSize').value = state.fontSize;
  document.getElementById('fontSizeLabel').textContent = state.fontSize + 'px';
  const lhInput = document.getElementById('lineHeight');
  const lhLabel = document.getElementById('lineHeightLabel');
  if (lhInput) lhInput.value = state.lineHeight;
  if (lhLabel) lhLabel.textContent = state.lineHeight.toFixed(1);
  const fontSelect = document.getElementById('fontFamily');
  if (fontSelect) {
    const matched = Array.from(fontSelect.options).some(o => o.value === state.fontFamily);
    fontSelect.value = matched ? state.fontFamily : fontSelect.options[0].value;
  }
  document.querySelectorAll('[data-bg]').forEach(b => {
    b.classList.toggle('active', b.dataset.bg.toLowerCase() === state.bg.toLowerCase());
  });
  document.querySelectorAll('[data-text]').forEach(b => {
    b.classList.toggle('active', b.dataset.text.toLowerCase() === state.text.toLowerCase());
  });
  document.getElementById('orientationBtn').textContent = state.vertical ? '↔ 横書きにする' : '↕ 縦書きにする';

  document.getElementById('navReadBtn').disabled = !state.currentEpisode;
  document.getElementById('navTocBtn').disabled = !(state.currentWork || state.currentEpisode);
  document.querySelectorAll('#modeNav button[data-mode]').forEach(b => {
    b.classList.toggle('active', b.dataset.mode === state.mode);
  });
  updateVerticalGrid();
}

function updateVerticalGrid({ jumpToEnd = false, targetPage = null } = {}) {
  const linePx = Math.max(18, Math.round(state.fontSize * state.lineHeight));
  const vw = window.innerWidth || document.documentElement.clientWidth || 390;
  const minSideMargin = vw <= 480 ? 12 : 20;
  const linesPerPage = Math.max(4, Math.floor((vw - minSideMargin * 2) / linePx));
  const pageW = linesPerPage * linePx;

  document.body.style.setProperty('--v-line-px', linePx + 'px');
  document.body.style.setProperty('--v-page-w', pageW + 'px');

  if (!(state.vertical && state.mode === 'read')) return;

  const mainEl = document.getElementById('main');
  if (!mainEl) return;

  // Reset before measuring so font/viewport changes can also shrink blocks.
  // Measure siblings together, starting with the innermost blocks.
  const selector = '.ep-status, article :is(.ep-note, .ep-body, hr, h1, h2, h3, h4, h5, h6, blockquote, img, pre, table, figure, figcaption, ul, ol, li, div, p)';
  const levels = [];
  const depths = new Map();
  for (const el of mainEl.querySelectorAll(selector)) {
    if (el.hasAttribute('data-v-snap')) {
      el.removeAttribute('data-v-snap');
      el.style.removeProperty('--v-snap-width');
    }
    let parent = el.parentElement;
    while (parent !== mainEl && !depths.has(parent)) parent = parent.parentElement;
    const depth = (depths.get(parent) ?? -1) + 1;
    depths.set(el, depth);
    (levels[depth] ??= []).push(el);
  }
  for (const elements of levels.reverse()) {
    const widths = elements.map(el => el.getBoundingClientRect().width);
    elements.forEach((el, i) => {
      const width = widths[i];
      if (!width || width % linePx === 0) return;
      el.style.setProperty('--v-snap-width', Math.ceil(width / linePx) * linePx + 'px');
      el.setAttribute('data-v-snap', '');
    });
  }

  const endPad = mainEl.querySelector('.vertical-end-pad');
  if (endPad) endPad.style.width = '0px';

  const contentW = Math.ceil(mainEl.scrollWidth);
  const rem = contentW % pageW;
  const padW = rem === 0 ? 0 : (pageW - rem);
  if (endPad) endPad.style.width = padW + 'px';

  const totalW = Math.ceil(mainEl.scrollWidth);
  const totalPages = Math.max(1, Math.round(totalW / pageW));
  const maxPage = totalPages - 1;
  state.verticalMaxPage = maxPage;

  if (jumpToEnd) {
    state.verticalPage = maxPage;
  } else if (typeof targetPage === 'number' && !Number.isNaN(targetPage)) {
    state.verticalPage = Math.max(0, Math.min(maxPage, Math.round(targetPage)));
  } else {
    state.verticalPage = Math.max(0, Math.min(maxPage, state.verticalPage || 0));
  }
  mainEl.scrollTo({ left: -(state.verticalPage * pageW), behavior: 'auto' });
}

// ---------------------------------------------------------------------------
// Proxy API Client
// ---------------------------------------------------------------------------

function buildHeaders() {
  const headers = { Accept: 'application/json' };
  if (state.proxyToken) {
    headers['X-Proxy-Token'] = state.proxyToken;
  }
  return headers;
}

async function testProxyConnection() {
  if (!state.proxyUrl) {
    return { ok: false, message: 'プロキシ URL を入力してください。' };
  }
  try {
    const res = await fetch(`${state.proxyUrl}/api/health`, {
      method: 'GET',
      headers: buildHeaders()
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.ok) {
      return { ok: false, message: json.error || `HTTP ${res.status} エラー` };
    }
    return {
      ok: true,
      message: `接続OK（v${json.version} / 認証: ${json.authRequired ? 'ON' : 'OFF'}）`
    };
  } catch (err) {
    return {
      ok: false,
      message: `接続できません: ${err.message}（プロキシ URL・HTTPS・トークン・起動状態を確認してください）`
    };
  }
}

async function proxyFetch(targetUrl, { page = null, refresh = false } = {}) {
  if (!state.proxyUrl) {
    throw new Error('プロキシ URL が未設定です。目次の右にある歯車ボタンから設定してください。');
  }
  const params = new URLSearchParams({ url: targetUrl });
  if (page && page > 1) params.set('page', String(page));
  if (refresh) params.set('refresh', '1');

  const res = await fetch(`${state.proxyUrl}/api/fetch?${params.toString()}`, {
    method: 'GET',
    headers: buildHeaders()
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.ok) {
    throw new Error(json.error || `プロキシから HTTP ${res.status} エラーが返りました。`);
  }
  return json.data;
}

// ---------------------------------------------------------------------------
// Offline Prefetch & Batch Download
// ---------------------------------------------------------------------------

async function prefetchNextEpisode(nextUrl) {
  if (!nextUrl || !window.OfflineDB || !navigator.onLine || !state.proxyUrl) return;
  try {
    const existing = await window.OfflineDB.getEpisode(nextUrl);
    if (existing) return;
    const data = await proxyFetch(nextUrl);
    if (data && data.type === 'episode') {
      await window.OfflineDB.saveEpisode(data);
      await refreshCacheStats();
      if (state.mode === 'toc') render();
    }
  } catch {
    // Silent best-effort prefetch
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function startBatchDownload(maxCount = null) {
  const work = state.currentWork;
  if (!work || !window.OfflineDB || state.download.active) return;

  if (!navigator.onLine) {
    state.error = 'オフライン中はダウンロードできません。オンライン環境で実行してください。';
    render();
    return;
  }

  window.OfflineDB.requestPersistence();
  const cachedSet = await window.OfflineDB.getCachedEpisodeUrls(work.workId);
  const shiori = getShiori(work.workId);

  // Start from current shiori position if maxCount is limited (e.g., "next 20 episodes")
  let startIndex = 0;
  if (maxCount && shiori && shiori.episodeUrl) {
    const idx = work.episodes.findIndex(e => e.url === shiori.episodeUrl);
    if (idx >= 0) startIndex = idx;
  }

  const targets = [];
  for (let i = startIndex; i < work.episodes.length; i++) {
    const ep = work.episodes[i];
    if (!cachedSet.has(ep.url)) {
      targets.push(ep);
      if (maxCount && targets.length >= maxCount) break;
    }
  }

  if (targets.length === 0) {
    state.download.message = '対象の話はすでにすべてオフライン保存済みです。';
    render();
    return;
  }

  state.download = {
    active: true,
    cancelled: false,
    workId: work.workId,
    done: 0,
    total: targets.length,
    currentTitle: targets[0].title,
    message: ''
  };
  state.error = '';
  // Make sure latest TOC itself is saved offline too
  await window.OfflineDB.saveWork(work);
  render();

  let savedCount = 0;
  for (let i = 0; i < targets.length; i++) {
    if (state.download.cancelled) break;
    const target = targets[i];
    state.download.currentTitle = target.title;
    render();

    try {
      const data = await proxyFetch(target.url);
      if (data && data.type === 'episode') {
        await window.OfflineDB.saveEpisode(data);
        savedCount++;
      }
    } catch (err) {
      state.download.active = false;
      state.download.message = `${savedCount}話保存後に中断しました: ${err.message}`;
      await refreshCacheStats();
      render();
      return;
    }

    state.download.done = i + 1;
    state.cachedUrls.add(target.url);
    state.cachedCounts.set(work.workId, state.cachedUrls.size);
    render();

    if (i < targets.length - 1 && !state.download.cancelled) {
      await sleep(BATCH_DELAY_MS);
    }
  }

  const wasCancelled = state.download.cancelled;
  state.download.active = false;
  state.download.cancelled = false;
  state.download.message = wasCancelled
    ? `中断しました（今回 ${savedCount}話を保存）。`
    : `完了：${savedCount}話をオフライン保存しました。`;
  await refreshCacheStats();
  render();
}

function cancelBatchDownload() {
  if (state.download.active) {
    state.download.cancelled = true;
    render();
  }
}

async function clearCurrentWorkCache() {
  const work = state.currentWork;
  if (!work || !window.OfflineDB) return;
  if (!window.confirm('この作品のオフライン保存データを削除しますか？')) return;
  await window.OfflineDB.deleteWorkCache(work.workId);
  state.download.message = 'この作品のオフライン保存データを削除しました。';
  await refreshCacheStats();
  render();
}

async function checkAllBookmarksForUpdates() {
  if (state.checkingUpdates) return;
  if (!navigator.onLine) {
    state.error = 'オフライン中は更新確認できません。';
    render();
    return;
  }
  const bookmarks = getBookmarks();
  if (!bookmarks.length) {
    state.updateSummary = 'ブックマークなし';
    render();
    return;
  }

  state.checkingUpdates = true;
  state.error = '';
  state.updateSummary = `更新確認中 0/${bookmarks.length}`;
  const refreshBtn = document.getElementById('refreshHeaderBtn');
  if (refreshBtn) refreshBtn.classList.add('spinning');
  render();

  let updatedWorks = 0;
  let failedWorks = 0;
  for (let i = 0; i < bookmarks.length; i++) {
    const item = bookmarks[i];
    state.updateSummary = `更新確認中 ${i + 1}/${bookmarks.length}`;
    document.getElementById('progressText').textContent = state.updateSummary;
    try {
      const data = await proxyFetch(item.workUrl, { refresh: true });
      if (data && data.type === 'work' && Array.isArray(data.episodes)) {
        if (window.OfflineDB) {
          await window.OfflineDB.saveWork(data);
        }
        const prevTotal = item.totalEpisodes || 0;
        const newTotal = data.episodes.length;
        if (prevTotal > 0 && newTotal > prevTotal) {
          updatedWorks++;
          updateBookmarkMeta({
            workId: item.workId,
            title: data.title,
            author: data.author,
            totalEpisodes: newTotal,
            hasUpdate: true,
            newEpisodeCount: (item.newEpisodeCount || 0) + (newTotal - prevTotal)
          });
        } else {
          updateBookmarkMeta({
            workId: item.workId,
            title: data.title,
            author: data.author,
            totalEpisodes: newTotal
          });
        }
      }
    } catch {
      failedWorks++;
    }
    if (i < bookmarks.length - 1) await sleep(400);
  }

  state.checkingUpdates = false;
  if (refreshBtn) refreshBtn.classList.remove('spinning');
  if (updatedWorks > 0) {
    state.updateSummary = `更新あり ${updatedWorks}件`;
  } else if (failedWorks > 0) {
    state.updateSummary = `確認完了（${failedWorks}件失敗）`;
  } else {
    state.updateSummary = 'すべて最新です';
  }
  await refreshCacheStats();
  render();
}

// ---------------------------------------------------------------------------
// Navigation & Loading Actions
// ---------------------------------------------------------------------------

async function applyWorkData(data) {
  state.currentWork = data;
  state.mode = 'toc';
  recordHistory({
    workId: data.workId,
    site: data.site,
    workUrl: data.workUrl,
    title: data.title,
    author: data.author,
    totalEpisodes: data.episodes.length
  });
  updateBookmarkMeta({
    workId: data.workId,
    title: data.title,
    author: data.author,
    totalEpisodes: data.episodes.length,
    clearUpdate: true
  });
  saveLastSession();
  await refreshCacheStats();
  window.scrollTo(0, 0);
}

let epToastHideTimer = null;
let epToastFadeTimer = null;
function showEpisodeToast(label) {
  const toast = document.getElementById('epToast');
  if (!toast || !label) return;
  clearTimeout(epToastHideTimer);
  clearTimeout(epToastFadeTimer);
  toast.textContent = label;
  toast.hidden = false;
  toast.classList.remove('show');
  void toast.offsetWidth;
  toast.classList.add('show');
  epToastHideTimer = setTimeout(() => {
    toast.classList.remove('show');
    epToastFadeTimer = setTimeout(() => { toast.hidden = true; }, 240);
  }, 1100);
}

function triggerEpisodeTransition(direction) {
  if (!direction) return;
  const article = document.querySelector('#main article');
  if (!article) return;
  const cls = state.vertical
    ? (direction === 'next' ? 'ep-enter-next-v' : 'ep-enter-prev-v')
    : (direction === 'next' ? 'ep-enter-next-h' : 'ep-enter-prev-h');
  article.classList.remove('ep-enter-next-v', 'ep-enter-prev-v', 'ep-enter-next-h', 'ep-enter-prev-h');
  void article.offsetWidth;
  article.classList.add(cls);
  article.addEventListener('animationend', () => article.classList.remove(cls), { once: true });
}

async function applyEpisodeData(data, { restoreScroll = false, fromCache = false, startAtEnd = false, transition = null } = {}) {
  state.currentEpisode = data;
  state.currentEpisodeFromCache = fromCache;
  state.mode = 'read';

  // Ensure currentWork is hydrated from cache if missing (e.g., offline resume)
  if ((!state.currentWork || state.currentWork.workId !== data.workId) && window.OfflineDB) {
    const cachedWork = await window.OfflineDB.getWork(data.workId);
    if (cachedWork) state.currentWork = cachedWork;
  }

  let epIndex = null;
  if (state.currentWork && state.currentWork.workId === data.workId) {
    const idx = state.currentWork.episodes.findIndex(e => e.url === data.episodeUrl);
    if (idx >= 0) epIndex = idx;
  }

  const prevShiori = getShiori(data.workId);
  const sameEpisode = !!(restoreScroll && !startAtEnd && prevShiori && prevShiori.episodeUrl === data.episodeUrl);
  const savedScrollY = sameEpisode ? (prevShiori.scrollY || 0) : 0;
  const savedVerticalPage = (sameEpisode && typeof prevShiori.verticalPage === 'number') ? prevShiori.verticalPage : 0;
  const savedVerticalRatio = (sameEpisode && typeof prevShiori.verticalRatio === 'number') ? prevShiori.verticalRatio : 0;

  saveShiori(data.workId, {
    episodeUrl: data.episodeUrl,
    episodeTitle: data.episodeTitle,
    episodeIndex: epIndex !== null ? epIndex : (data.episodeNumber ? data.episodeNumber - 1 : prevShiori?.episodeIndex ?? null),
    scrollY: savedScrollY,
    verticalPage: savedVerticalPage,
    verticalRatio: savedVerticalRatio
  });
  saveLastSession();

  recordHistory({
    workId: data.workId,
    site: data.site,
    workUrl: data.workUrl,
    title: data.workTitle,
    author: data.author,
    totalEpisodes: state.currentWork?.workId === data.workId ? state.currentWork.episodes.length : 0
  });

  await refreshCacheStats();
  state.loading = false;
  state.verticalPage = startAtEnd ? 0 : savedVerticalPage;
  render();

  if (state.vertical) {
    updateVerticalGrid({
      jumpToEnd: startAtEnd,
      targetPage: startAtEnd ? null : savedVerticalPage
    });
    if (startAtEnd) saveCurrentReadingPosition();
    window.scrollTo(0, 0);
  } else if (startAtEnd) {
    requestAnimationFrame(() => window.scrollTo(0, document.documentElement.scrollHeight));
  } else if (savedScrollY > 0) {
    requestAnimationFrame(() => window.scrollTo(0, savedScrollY));
  } else {
    window.scrollTo(0, 0);
  }

  if (transition) {
    triggerEpisodeTransition(transition);
    const pillText = document.getElementById('progressText')?.textContent || data.episodeTitle;
    showEpisodeToast(pillText);
  }

  // Silently prefetch next episode for smooth reading
  if (data.nextUrl) {
    prefetchNextEpisode(data.nextUrl);
  }
}

async function openUrl(rawUrl, { refresh = false, restoreScroll = false, startAtEnd = false, transition = null, workIdHint = null } = {}) {
  const url = String(rawUrl || '').trim();
  if (!url) return;

  state.error = '';

  // 1) Fast path: if episode is already cached in IndexedDB and not forced refresh, open immediately!
  if (!refresh && window.OfflineDB) {
    const cachedEp = await window.OfflineDB.getEpisode(url);
    if (cachedEp) {
      await applyEpisodeData(cachedEp, { restoreScroll, fromCache: true, startAtEnd, transition });
      return;
    }
    // If offline, try cached work TOC directly
    if (!navigator.onLine) {
      const cachedWork = (workIdHint && await window.OfflineDB.getWork(workIdHint))
        || await window.OfflineDB.getWorkByUrl(url);
      if (cachedWork) {
        await applyWorkData(cachedWork);
        render();
        return;
      }
      state.error = 'オフライン中です。このページはまだオフライン保存されていません。';
      render();
      return;
    }
  }

  state.loading = true;
  render();

  try {
    const data = await proxyFetch(url, { refresh });
    if (data.type === 'work') {
      if (window.OfflineDB) {
        await window.OfflineDB.saveWork(data);
      }
      await applyWorkData(data);
    } else if (data.type === 'episode') {
      if (window.OfflineDB) {
        await window.OfflineDB.saveEpisode(data);
      }
      await applyEpisodeData(data, { restoreScroll, fromCache: false, startAtEnd, transition });
      return;
    }
  } catch (err) {
    // Fallback to cached TOC if network failed
    if (window.OfflineDB) {
      const cachedWork = (workIdHint && await window.OfflineDB.getWork(workIdHint))
        || await window.OfflineDB.getWorkByUrl(url);
      if (cachedWork) {
        state.error = `最新取得に失敗したため、オフライン保存済みの目次を表示しています（${err.message}）。`;
        await applyWorkData(cachedWork);
        state.loading = false;
        render();
        return;
      }
    }
    state.error = err.message || '読み込みに失敗しました。';
  } finally {
    state.loading = false;
    render();
  }
}

async function loadMoreTocPage() {
  const work = state.currentWork;
  if (!work || !work.nextTocPage) return;
  const btn = document.getElementById('loadMoreTocBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '読み込み中…';
  }
  try {
    const nextData = await proxyFetch(work.workUrl, { page: work.nextTocPage });
    if (nextData.type === 'work' && Array.isArray(nextData.episodes)) {
      const existing = new Set(work.episodes.map(e => e.url));
      for (const ep of nextData.episodes) {
        if (!existing.has(ep.url)) {
          work.episodes.push(ep);
          existing.add(ep.url);
        }
      }
      work.tocPage = nextData.tocPage;
      work.tocTotalPages = nextData.tocTotalPages;
      work.nextTocPage = nextData.nextTocPage;
      updateBookmarkMeta({ workId: work.workId, totalEpisodes: work.episodes.length });
      if (window.OfflineDB) {
        await window.OfflineDB.saveWork(work);
      }
    }
  } catch (err) {
    state.error = err.message || '追加目次の読み込みに失敗しました。';
  }
  render();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function esc(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function safeHttpUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.toString();
  } catch {}
  return '#';
}

function renderOfflineBanner() {
  if (state.online) return '';
  return '<div class="offline-banner">✈ <strong>オフラインモード</strong>：保存済みの目次・エピソードはそのまま読めます。</div>';
}

function renderCardList(items, { showRemove = false } = {}) {
  if (!items.length) {
    return '<p class="meta">まだ作品がありません。</p>';
  }
  return `<div class="shelf">${items.map(item => {
    const shiori = getShiori(item.workId);
    const epNum = shiori && typeof shiori.episodeIndex === 'number' ? shiori.episodeIndex + 1 : null;
    const total = item.totalEpisodes || 0;
    const cachedCount = state.cachedCounts.get(item.workId) || 0;
    const epSummary = total ? (epNum ? `${epNum}/${total}話` : `全${total}話`) : '';
    const siteLabel = SITE_LABELS[item.site] || item.site || '';
    const metaParts = [siteLabel, epSummary].filter(Boolean).join(' · ');

    return `<div class="book-card" data-work-id="${esc(item.workId)}">
      <div class="book-card-body" data-open-url="${esc(shiori?.episodeUrl || item.workUrl)}" data-work-id-hint="${esc(item.workId)}" data-restore="1">
        <h3>${esc(item.title)}</h3>
        <div class="book-author">${item.author ? esc(item.author) : '&nbsp;'}</div>
        <div class="book-meta-row">
          ${item.hasUpdate ? `<span class="update-tag">更新${item.newEpisodeCount > 0 ? '+' + item.newEpisodeCount : ''}</span>` : ''}
          ${metaParts ? `<span class="book-meta-text">${esc(metaParts)}</span>` : ''}
          ${cachedCount > 0 ? `<span class="cached-tag">📥${cachedCount}</span>` : ''}
        </div>
      </div>
      <div class="book-card-side">
        ${shiori?.episodeUrl
          ? `<button class="btn primary tiny" type="button" data-open-url="${esc(shiori.episodeUrl)}" data-work-id-hint="${esc(item.workId)}" data-restore="1">読む</button>`
          : `<button class="btn tiny" type="button" data-open-url="${esc(item.workUrl)}" data-work-id-hint="${esc(item.workId)}">読む</button>`}
        <div class="book-card-sub-actions">
          ${shiori?.episodeUrl ? `<button class="btn tiny" type="button" data-open-url="${esc(item.workUrl)}" data-work-id-hint="${esc(item.workId)}">目次</button>` : ''}
          ${showRemove ? `<button class="btn danger tiny" type="button" data-remove-bm="${esc(item.workId)}" data-remove-title="${esc(item.title)}">削除</button>` : ''}
        </div>
      </div>
    </div>`;
  }).join('')}</div>`;
}

function renderHome(main) {
  document.title = '小説リーダー — ホーム';
  const bookmarks = getBookmarks();
  const history = getHistory().filter(h => !bookmarks.some(b => b.workId === h.workId));
  document.getElementById('progressText').textContent = state.online
    ? (state.updateSummary || (bookmarks.length ? `${bookmarks.length}件` : ''))
    : 'オフライン';

  const setupBanner = !state.proxyUrl
    ? `<div class="banner">
        <span><strong>初回設定：</strong>プロキシ URL を設定すると、カクヨム・なろう・ノクターンを直接読めます。</span>
        <button class="btn primary small" type="button" id="openSettingsFromBanner">接続設定を開く</button>
      </div>`
    : '';

  main.innerHTML = `
    ${renderOfflineBanner()}
    ${setupBanner}
    <section class="url-panel">
      <form class="url-form" id="urlForm">
        <input type="url" id="urlInput" placeholder="作品トップまたはエピソードの URL を貼り付け" required>
        <button class="btn primary" type="submit">開く</button>
      </form>
    </section>
    ${state.error ? `<div class="error-box">${esc(state.error)}</div>` : ''}
    ${state.loading ? '<p class="loading">プロキシ経由で読み込み中…</p>' : ''}
    <h3 class="section-title">ブックマーク</h3>
    ${renderCardList(bookmarks, { showRemove: true })}
    ${history.length ? `<h3 class="section-title">最近開いた作品</h3>${renderCardList(history)}` : ''}
  `;

  const openBtn = document.getElementById('openSettingsFromBanner');
  if (openBtn) {
    openBtn.onclick = ev => {
      ev.stopPropagation();
      document.getElementById('controls').hidden = false;
      const proxyDetails = document.getElementById('proxyDetails');
      if (proxyDetails) proxyDetails.open = true;
      document.getElementById('proxyUrlInput').focus();
    };
  }

  document.getElementById('urlForm').onsubmit = ev => {
    ev.preventDefault();
    const val = document.getElementById('urlInput').value.trim();
    if (val) openUrl(val);
  };

  bindCardEvents(main);
}

function bindCardEvents(container) {
  container.querySelectorAll('[data-open-url]').forEach(el => {
    el.onclick = () => openUrl(el.dataset.openUrl, {
      restoreScroll: el.dataset.restore === '1',
      workIdHint: el.dataset.workIdHint || null
    });
  });
  container.querySelectorAll('[data-remove-bm]').forEach(el => {
    el.onclick = () => {
      const title = el.dataset.removeTitle || 'この作品';
      if (!window.confirm(`「${title}」をブックマークから削除しますか？`)) return;
      const list = getBookmarks().filter(b => b.workId !== el.dataset.removeBm);
      saveBookmarks(list);
      render();
    };
  });
}

function renderToc(main) {
  const work = state.currentWork;
  if (!work) {
    if (state.currentEpisode) {
      openUrl(state.currentEpisode.workUrl, { workIdHint: state.currentEpisode.workId });
      return;
    }
    state.mode = 'home';
    render();
    return;
  }

  document.title = `${work.title} — 目次`;
  const shiori = getShiori(work.workId);
  const bookmarked = isBookmarked(work.workId);
  const cachedCount = state.cachedUrls.size;
  const totalCount = work.episodes.length;
  const uncachedCount = Math.max(0, totalCount - cachedCount);
  const isDownloadingThis = state.download.active && state.download.workId === work.workId;

  document.getElementById('progressText').textContent = `全${totalCount}話`;

  let dlPanelHtml = '';
  if (isDownloadingThis) {
    const pct = state.download.total ? Math.round(state.download.done / state.download.total * 100) : 0;
    dlPanelHtml = `<div class="dl-panel">
      <div class="dl-panel-head">
        <span>📥 オフライン保存中：${state.download.done} / ${state.download.total}話（${esc(state.download.currentTitle)}）</span>
        <button class="btn danger small" type="button" id="cancelDlBtn">${state.download.cancelled ? '中断中…' : '⏹ 中断'}</button>
      </div>
      <div class="mini-bar"><i style="width:${pct}%"></i></div>
    </div>`;
  } else {
    dlPanelHtml = `<div class="dl-panel">
      <div class="dl-panel-head">
        <span>✈ <strong>オフライン保存</strong>：${cachedCount} / ${totalCount}話 保存済み</span>
        <div class="controls-row">
          ${uncachedCount > 0 ? `<button class="btn primary small" type="button" id="dlNext20Btn" ${!state.online ? 'disabled' : ''}>📥 次の20話を保存</button>` : ''}
          ${uncachedCount > 0 ? `<button class="btn small" type="button" id="dlAllBtn" ${!state.online ? 'disabled' : ''}>📥 未保存を全話(${uncachedCount})</button>` : '<span class="cached-tag">全話保存済み</span>'}
          ${cachedCount > 0 ? `<button class="btn danger small" type="button" id="clearCacheBtn">🗑 保存データ削除</button>` : ''}
        </div>
      </div>
      ${state.download.message ? `<div class="meta" style="margin:4px 0 0">${esc(state.download.message)}</div>` : ''}
    </div>`;
  }

  let lastChapter = '';
  const tocItemsHtml = work.episodes.map((ep, i) => {
    const chapHtml = (ep.chapter && ep.chapter !== lastChapter)
      ? `<div class="toc-chapter">${esc(ep.chapter)}</div>`
      : '';
    if (ep.chapter) lastChapter = ep.chapter;
    const isCurrent = shiori && shiori.episodeUrl === ep.url;
    const isCached = state.cachedUrls.has(ep.url);
    return `${chapHtml}<a href="#" data-ep-url="${esc(ep.url)}" class="${isCurrent ? 'current' : ''}">
      <span>${isCurrent ? '🔖 ' : ''}${esc(ep.title)}</span>
      <span class="toc-ep-num">${isCached ? '📥 ' : ''}${i + 1}話 →</span>
    </a>`;
  }).join('');

  main.innerHTML = `
    ${renderOfflineBanner()}
    ${state.error ? `<div class="error-box">${esc(state.error)}</div>` : ''}
    ${state.loading ? '<p class="loading">読み込み中…</p>' : ''}
    <p class="meta">
      <span class="site-badge">${esc(SITE_LABELS[work.site] || work.site)}</span>
      ${work.author ? `<br>著：${esc(work.author)}` : ''}
      <br><a href="${esc(safeHttpUrl(work.workUrl))}" target="_blank" rel="noopener noreferrer">元サイトで開く ↗</a>
    </p>
    <h2>${esc(work.title)}</h2>
    <div class="work-actions">
      ${shiori?.episodeUrl ? `<button class="btn primary" type="button" id="resumeBtn">🔖 続きから読む</button>` : ''}
      ${work.episodes.length ? `<button class="btn" type="button" id="latestEpBtn">最新話を読む</button>` : ''}
      <button class="btn" type="button" id="bookmarkBtn">${bookmarked ? '★ ブックマーク済み' : '☆ ブックマーク'}</button>
      <button class="btn" type="button" id="refreshTocBtn" ${!state.online ? 'disabled' : ''}>↻ 目次を更新</button>
    </div>
    ${dlPanelHtml}
    ${work.synopsis ? `<details class="synopsis"><summary>あらすじを見る</summary><p>${esc(work.synopsis)}</p></details>` : ''}
    <div class="toc">${tocItemsHtml || '<p class="meta">エピソードが見つかりませんでした。</p>'}</div>
    ${work.nextTocPage ? `<button class="btn primary" type="button" id="loadMoreTocBtn" ${!state.online ? 'disabled' : ''}>次の目次ページを読み込む（${work.tocPage} / ${work.tocTotalPages}ページ）</button>` : ''}
  `;

  const resumeBtn = document.getElementById('resumeBtn');
  if (resumeBtn) resumeBtn.onclick = () => openUrl(shiori.episodeUrl, { restoreScroll: true });
  const latestEpBtn = document.getElementById('latestEpBtn');
  if (latestEpBtn && work.episodes.length) {
    latestEpBtn.onclick = () => openUrl(work.episodes[work.episodes.length - 1].url);
  }

  document.getElementById('bookmarkBtn').onclick = () => {
    toggleBookmark({
      workId: work.workId,
      site: work.site,
      workUrl: work.workUrl,
      title: work.title,
      author: work.author,
      totalEpisodes: work.episodes.length
    });
    render();
  };

  document.getElementById('refreshTocBtn').onclick = () => openUrl(work.workUrl, { refresh: true, workIdHint: work.workId });

  const dlNext20 = document.getElementById('dlNext20Btn');
  if (dlNext20) dlNext20.onclick = () => startBatchDownload(20);
  const dlAll = document.getElementById('dlAllBtn');
  if (dlAll) dlAll.onclick = () => startBatchDownload(null);
  const cancelBtn = document.getElementById('cancelDlBtn');
  if (cancelBtn) cancelBtn.onclick = cancelBatchDownload;
  const clearBtn = document.getElementById('clearCacheBtn');
  if (clearBtn) clearBtn.onclick = clearCurrentWorkCache;

  const moreBtn = document.getElementById('loadMoreTocBtn');
  if (moreBtn) moreBtn.onclick = loadMoreTocPage;

  main.querySelectorAll('[data-ep-url]').forEach(a => {
    a.onclick = ev => {
      ev.preventDefault();
      openUrl(a.dataset.epUrl);
    };
  });
}

const BLANK_LINE_RE = /^(?:<br\s*\/?>|\s|&nbsp;|&#160;|&#xa0;|\u3000)*$/i;

function renderParagraphs(htmlList, plainList) {
  const list = (Array.isArray(htmlList) && htmlList.length) ? htmlList : (plainList || []).map(esc);
  return list.map(line => {
    const trimmed = String(line || '').trim();
    if (!trimmed || BLANK_LINE_RE.test(trimmed)) {
      return '<p class="spacer" aria-hidden="true"></p>';
    }
    return `<p class="indent">${trimmed}</p>`;
  }).join('');
}

function getAdjacentEpisodeUrl(ep, direction) {
  if (!ep) return null;
  const direct = direction === 'prev' ? ep.prevUrl : ep.nextUrl;
  if (direct) return direct;

  if (state.currentWork && state.currentWork.workId === ep.workId && Array.isArray(state.currentWork.episodes)) {
    const idx = state.currentWork.episodes.findIndex(e => e.url === ep.episodeUrl);
    if (idx >= 0) {
      const target = direction === 'prev'
        ? state.currentWork.episodes[idx - 1]
        : state.currentWork.episodes[idx + 1];
      if (target && target.url) return target.url;
    }
  }

  if (direction === 'prev' && ep.episodeNumber && ep.episodeNumber > 1 && ep.workUrl) {
    const base = ep.workUrl.replace(/\/+$/, '');
    if (ep.site === 'syosetu' || ep.site === 'nocturne') {
      return `${base}/${ep.episodeNumber - 1}/`;
    }
  }
  return null;
}

function renderRead(main) {
  const ep = state.currentEpisode;
  if (!ep) {
    state.mode = 'home';
    render();
    return;
  }

  document.title = `${ep.episodeTitle} — ${ep.workTitle}`;

  let progressLabel = SITE_LABELS[ep.site] || ep.site;
  if (state.currentWork && state.currentWork.workId === ep.workId && state.currentWork.episodes.length) {
    const idx = state.currentWork.episodes.findIndex(e => e.url === ep.episodeUrl);
    if (idx >= 0) {
      progressLabel = `${idx + 1}/${state.currentWork.episodes.length}話`;
    }
  } else if (ep.episodeNumber) {
    progressLabel = `第${ep.episodeNumber}話`;
  }
  document.getElementById('progressText').textContent = progressLabel;

  const prefaceHtml = (ep.prefaceHtml?.length || ep.preface?.length)
    ? `<aside class="ep-note">${renderParagraphs(ep.prefaceHtml, ep.preface)}</aside>`
    : '';
  const afterwordHtml = (ep.afterwordHtml?.length || ep.afterword?.length)
    ? `<aside class="ep-note">${renderParagraphs(ep.afterwordHtml, ep.afterword)}</aside>`
    : '';
  const statusHtml = [renderOfflineBanner(), state.error ? `<div class="error-box">${esc(state.error)}</div>` : '', state.loading ? '<p class="loading">読み込み中…</p>' : ''].filter(Boolean).join('');
  const prevUrl = getAdjacentEpisodeUrl(ep, 'prev');
  const nextUrl = getAdjacentEpisodeUrl(ep, 'next');

  main.innerHTML = `
    ${statusHtml ? `<div class="ep-status">${statusHtml}</div>` : ''}
    <article>
      <h2>${esc(ep.episodeTitle)}</h2>
      ${prefaceHtml}
      ${renderParagraphs(ep.bodyHtml, ep.body)}
      ${afterwordHtml}
    </article>
    <div class="vertical-end-pad" aria-hidden="true"></div>
    <nav class="pager" aria-label="前後話ナビゲーション">
      ${prevUrl ? `<a href="#" id="prevEpBtn">← 前の話</a>` : '<span>← 最初の話</span>'}
      <a href="#" id="pagerTocBtn">📚 目次</a>
      ${nextUrl ? `<a href="#" id="nextEpBtn">次の話 →</a>` : '<span>最新話です</span>'}
    </nav>
  `;

  document.getElementById('pagerTocBtn').onclick = ev => {
    ev.preventDefault();
    saveCurrentReadingPosition();
    if (state.currentWork && state.currentWork.workId === ep.workId) {
      state.mode = 'toc';
      saveLastSession();
      render();
      window.scrollTo(0, 0);
    } else {
      openUrl(ep.workUrl, { workIdHint: ep.workId });
    }
  };

  const prevBtn = document.getElementById('prevEpBtn');
  if (prevBtn) prevBtn.onclick = ev => { ev.preventDefault(); openUrl(prevUrl, { transition: 'prev' }); };
  const nextBtn = document.getElementById('nextEpBtn');
  if (nextBtn) nextBtn.onclick = ev => { ev.preventDefault(); openUrl(nextUrl, { transition: 'next' }); };

  // Intrinsic image dimensions may arrive after the first layout.
  for (const img of main.querySelectorAll('article img')) {
    if (!img.complete) img.addEventListener('load', () => {
      if (img.isConnected && state.vertical) updateVerticalGrid();
    }, { once: true });
  }
  updateVerticalGrid();
}

function render() {
  applyTheme();
  const main = document.getElementById('main');
  if (state.mode === 'toc') {
    renderToc(main);
  } else if (state.mode === 'read') {
    renderRead(main);
  } else {
    renderHome(main);
  }
}

// ---------------------------------------------------------------------------
// Event Wiring
// ---------------------------------------------------------------------------

document.querySelectorAll('#modeNav button[data-mode]').forEach(btn => {
  btn.onclick = async () => {
    const mode = btn.dataset.mode;
    if (state.mode === 'read') saveCurrentReadingPosition();
    if (mode === 'toc' && !state.currentWork && state.currentEpisode) {
      openUrl(state.currentEpisode.workUrl, { workIdHint: state.currentEpisode.workId });
      return;
    }
    state.mode = mode;
    state.error = '';
    saveLastSession();
    await refreshCacheStats();
    render();
    window.scrollTo(0, 0);
  };
});

document.getElementById('fontSize').oninput = e => {
  state.fontSize = Number(e.target.value);
  savePrefs();
  applyTheme();
};
document.getElementById('lineHeight').oninput = e => {
  state.lineHeight = Number(e.target.value);
  savePrefs();
  applyTheme();
};
document.getElementById('fontFamily').onchange = e => {
  state.fontFamily = e.target.value;
  savePrefs();
  applyTheme();
};
document.querySelectorAll('[data-text]').forEach(b => {
  b.onclick = () => { state.text = b.dataset.text; savePrefs(); applyTheme(); };
});
document.querySelectorAll('[data-bg]').forEach(b => {
  b.onclick = () => { state.bg = b.dataset.bg; savePrefs(); applyTheme(); };
});
document.getElementById('orientationBtn').onclick = () => {
  state.vertical = !state.vertical;
  savePrefs();
  applyTheme();
};
document.getElementById('resetBtn').onclick = () => {
  if (!window.confirm('表示設定を初期状態に戻しますか？')) return;
  [STORAGE.fontSize, STORAGE.lineHeight, STORAGE.fontFamily, STORAGE.bg, STORAGE.text, STORAGE.vertical].forEach(k => localStorage.removeItem(k));
  state.fontSize = 18;
  state.lineHeight = 1.8;
  state.fontFamily = "'Hiragino Kaku Gothic ProN','Hiragino Sans',sans-serif";
  state.bg = '#fcf8ef';
  state.text = '#2b2b2b';
  state.vertical = false;
  applyTheme();
};

const settingsToggle = document.getElementById('settingsToggle');
const controlsPanel = document.getElementById('controls');
const closeControlsBtn = document.getElementById('closeControlsBtn');
const refreshHeaderBtn = document.getElementById('refreshHeaderBtn');
settingsToggle.addEventListener('click', e => {
  e.stopPropagation();
  controlsPanel.hidden = !controlsPanel.hidden;
});
if (refreshHeaderBtn) {
  refreshHeaderBtn.addEventListener('click', async e => {
    e.stopPropagation();
    if (state.mode === 'toc' && state.currentWork) {
      await openUrl(state.currentWork.workUrl, { refresh: true, workIdHint: state.currentWork.workId });
    } else if (state.mode === 'read' && state.currentEpisode) {
      await openUrl(state.currentEpisode.episodeUrl, { refresh: true });
    } else {
      await checkAllBookmarksForUpdates();
    }
  });
}
if (closeControlsBtn) {
  closeControlsBtn.addEventListener('click', () => {
    controlsPanel.hidden = true;
  });
}
document.addEventListener('click', e => {
  if (controlsPanel.hidden) return;
  if (controlsPanel.contains(e.target) || settingsToggle.contains(e.target)) return;
  controlsPanel.hidden = true;
});

const proxyUrlInput = document.getElementById('proxyUrlInput');
const proxyTokenInput = document.getElementById('proxyTokenInput');
const proxyStatus = document.getElementById('proxyStatus');
proxyUrlInput.value = state.proxyUrl;
proxyTokenInput.value = state.proxyToken;

document.getElementById('saveProxyBtn').onclick = async () => {
  state.proxyUrl = proxyUrlInput.value.trim().replace(/\/+$/, '');
  state.proxyToken = proxyTokenInput.value.trim();
  localStorage.setItem(STORAGE.proxyUrl, state.proxyUrl);
  localStorage.setItem(STORAGE.proxyToken, state.proxyToken);

  proxyStatus.className = 'proxy-status';
  proxyStatus.textContent = '接続テスト中…';
  const result = await testProxyConnection();
  proxyStatus.className = 'proxy-status ' + (result.ok ? 'ok' : 'err');
  proxyStatus.textContent = result.message;
  if (result.ok) {
    state.error = '';
    render();
  }
};

window.addEventListener('online', () => {
  state.online = true;
  render();
});
window.addEventListener('offline', () => {
  state.online = false;
  render();
});

let lastY = 0;
let scrollSaveTimer = null;
window.addEventListener('scroll', () => {
  const y = window.scrollY;
  const h = document.getElementById('appHeader');
  if (y > lastY && y > 80) {
    h.classList.add('hidden');
  } else if (y < lastY || y < 10) {
    h.classList.remove('hidden');
  }
  lastY = y;

  if (state.mode === 'read' && state.currentEpisode && !state.vertical) {
    clearTimeout(scrollSaveTimer);
    scrollSaveTimer = setTimeout(() => {
      saveCurrentReadingPosition();
    }, 500);
  }
}, { passive: true });

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    saveCurrentReadingPosition();
    saveLastSession();
  }
});
window.addEventListener('pagehide', () => {
  saveCurrentReadingPosition();
  saveLastSession();
});

function turnVerticalPage(direction) {
  if (state.loading) return;
  const mainEl = document.getElementById('main');
  if (!mainEl) return;
  const pageW = mainEl.clientWidth;
  if (!pageW) return;
  const maxPage = Math.max(0, state.verticalMaxPage || 0);
  const curPage = Math.max(0, Math.min(maxPage, state.verticalPage || 0));

  if (direction === 'next' && curPage >= maxPage) {
    const nextUrl = getAdjacentEpisodeUrl(state.currentEpisode, 'next');
    if (nextUrl) {
      openUrl(nextUrl, { transition: 'next' });
    }
    return;
  }
  if (direction === 'prev' && curPage <= 0) {
    const prevUrl = getAdjacentEpisodeUrl(state.currentEpisode, 'prev');
    if (prevUrl) {
      openUrl(prevUrl, { startAtEnd: true, transition: 'prev' });
    }
    return;
  }

  const nextPage = direction === 'next' ? curPage + 1 : curPage - 1;
  state.verticalPage = nextPage;
  saveCurrentReadingPosition();
  mainEl.scrollTo({
    left: -(nextPage * pageW),
    behavior: 'smooth'
  });
}

let horizSwipe = null;
window.addEventListener('touchstart', e => {
  if (state.vertical || state.mode !== 'read' || state.loading || !controlsPanel.hidden) {
    horizSwipe = null;
    return;
  }
  if (e.touches.length !== 1) {
    horizSwipe = null;
    return;
  }
  const t = e.touches[0];
  const scrollY = window.scrollY;
  const maxScrollY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  horizSwipe = {
    x: t.clientX,
    y: t.clientY,
    time: Date.now(),
    atTop: scrollY <= 2,
    atBottom: scrollY >= maxScrollY - 4
  };
}, { passive: true });

window.addEventListener('touchcancel', () => {
  horizSwipe = null;
});

window.addEventListener('touchend', e => {
  if (!horizSwipe || state.vertical || state.mode !== 'read' || state.loading || !controlsPanel.hidden) {
    horizSwipe = null;
    return;
  }
  const t = e.changedTouches && e.changedTouches[0];
  const start = horizSwipe;
  horizSwipe = null;
  if (!t) return;

  const dx = t.clientX - start.x;
  const dy = t.clientY - start.y;
  const dt = Date.now() - start.time;
  if (dt > 900 || Math.abs(dy) < 70 || Math.abs(dy) <= Math.abs(dx) * 1.5) return;

  if (start.atBottom && dy < 0) {
    const nextUrl = getAdjacentEpisodeUrl(state.currentEpisode, 'next');
    if (nextUrl) openUrl(nextUrl, { transition: 'next' });
  } else if (start.atTop && dy > 0) {
    const prevUrl = getAdjacentEpisodeUrl(state.currentEpisode, 'prev');
    if (prevUrl) openUrl(prevUrl, { startAtEnd: true, transition: 'prev' });
  }
}, { passive: true });

window.addEventListener('resize', () => {
  if (state.vertical && state.mode === 'read') {
    updateVerticalGrid();
  }
});

let tapStart = null;
const mainContainer = document.getElementById('main');
mainContainer.addEventListener('touchmove', e => {
  if (state.vertical && state.mode === 'read' && controlsPanel.hidden) {
    e.preventDefault();
  }
}, { passive: false });

mainContainer.addEventListener('pointerdown', e => {
  if (!state.vertical || state.mode !== 'read') return;
  if (!controlsPanel.hidden) return;
  if (e.button && e.button !== 0) return;
  if (e.target.closest('a, button, input, select, textarea, label, summary, details, .controls, header')) return;
  tapStart = { x: e.clientX, y: e.clientY, time: Date.now() };
}, { passive: true });

mainContainer.addEventListener('pointercancel', () => {
  tapStart = null;
});

mainContainer.addEventListener('pointerup', e => {
  if (!tapStart || !state.vertical || state.mode !== 'read') {
    tapStart = null;
    return;
  }
  const dx = e.clientX - tapStart.x;
  const dy = e.clientY - tapStart.y;
  const dt = Date.now() - tapStart.time;
  tapStart = null;

  if (!controlsPanel.hidden) return;
  if (e.target.closest('a, button, input, select, textarea, label, summary, details, .controls, header')) return;

  const headerEl = document.getElementById('appHeader');
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);

  // Deliberate horizontal swipe -> page turn (Kindle right-bound feel: left-to-right = next, right-to-left = prev)
  if (absX >= 48 && absX > absY * 1.4 && dt <= 800) {
    turnVerticalPage(dx > 0 ? 'next' : 'prev');
    if (headerEl) headerEl.classList.add('hidden');
    return;
  }

  // Tap -> left 35% next, right 35% prev, center 30% toggle header
  if (Math.hypot(dx, dy) <= 12 && dt <= 450) {
    const ratio = e.clientX / window.innerWidth;
    if (ratio < 0.35) {
      turnVerticalPage('next');
      if (headerEl) headerEl.classList.add('hidden');
    } else if (ratio > 0.65) {
      turnVerticalPage('prev');
      if (headerEl) headerEl.classList.add('hidden');
    } else if (headerEl) {
      headerEl.classList.toggle('hidden');
    }
  }
});

window.addEventListener('keydown', e => {
  if (state.mode !== 'read' || !state.currentEpisode) return;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
  if (state.vertical) {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      turnVerticalPage('next');
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      turnVerticalPage('prev');
    }
    return;
  }
  const prevUrl = getAdjacentEpisodeUrl(state.currentEpisode, 'prev');
  const nextUrl = getAdjacentEpisodeUrl(state.currentEpisode, 'next');
  if (e.key === 'ArrowLeft' && prevUrl) {
    openUrl(prevUrl, { transition: 'prev' });
  } else if (e.key === 'ArrowRight' && nextUrl) {
    openUrl(nextUrl, { transition: 'next' });
  }
});

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' }).then(reg => {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') reg.update().catch(() => {});
      });
    }).catch(() => {});
  });
}

(async function init() {
  if (window.OfflineDB) {
    window.OfflineDB.requestPersistence();
    await refreshCacheStats();
  }
  const session = getLastSession();
  if (session && session.mode === 'read' && session.episodeUrl) {
    await openUrl(session.episodeUrl, {
      restoreScroll: true,
      workIdHint: session.workId || null
    });
    if (state.mode === 'read') return;
  } else if (session && session.mode === 'toc' && session.workUrl) {
    await openUrl(session.workUrl, {
      workIdHint: session.workId || null
    });
    if (state.mode === 'toc') return;
  }
  render();
})();
