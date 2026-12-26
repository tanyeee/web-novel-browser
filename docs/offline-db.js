'use strict';

/**
 * IndexedDB wrapper for offline novel storage (works & episodes).
 * Exposed as window.OfflineDB.
 */
(function (global) {
  const DB_NAME = 'wnb_offline_v1';
  const DB_VERSION = 1;
  let dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB is not available'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('works')) {
          const works = db.createObjectStore('works', { keyPath: 'workId' });
          works.createIndex('by_workUrl', 'workUrl', { unique: false });
        }
        if (!db.objectStoreNames.contains('episodes')) {
          const eps = db.createObjectStore('episodes', { keyPath: 'episodeUrl' });
          eps.createIndex('by_workId', 'workId', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
    });
    return dbPromise;
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Transaction failed'));
      tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
  }

  function reqPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Request failed'));
    });
  }

  async function saveWork(work) {
    if (!work || !work.workId) return;
    try {
      const db = await openDb();
      const tx = db.transaction('works', 'readwrite');
      tx.objectStore('works').put({ ...work, cachedAt: Date.now() });
      await txDone(tx);
    } catch {
      // Ignore storage errors gracefully
    }
  }

  async function getWork(workId) {
    if (!workId) return null;
    try {
      const db = await openDb();
      const tx = db.transaction('works', 'readonly');
      return (await reqPromise(tx.objectStore('works').get(workId))) || null;
    } catch {
      return null;
    }
  }

  async function getWorkByUrl(workUrl) {
    if (!workUrl) return null;
    const normalized = String(workUrl).trim().replace(/#.*$/, '');
    try {
      const db = await openDb();
      const tx = db.transaction('works', 'readonly');
      const idx = tx.objectStore('works').index('by_workUrl');
      const exact = await reqPromise(idx.get(normalized));
      if (exact) return exact;
      // Fallback: match with or without trailing slash
      const alt = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized + '/';
      return (await reqPromise(idx.get(alt))) || null;
    } catch {
      return null;
    }
  }

  async function saveEpisode(ep) {
    if (!ep || !ep.episodeUrl) return;
    try {
      const db = await openDb();
      const tx = db.transaction('episodes', 'readwrite');
      tx.objectStore('episodes').put({ ...ep, cachedAt: Date.now() });
      await txDone(tx);
    } catch {
      // Ignore storage errors gracefully
    }
  }

  async function getEpisode(episodeUrl) {
    if (!episodeUrl) return null;
    try {
      const db = await openDb();
      const tx = db.transaction('episodes', 'readonly');
      return (await reqPromise(tx.objectStore('episodes').get(episodeUrl))) || null;
    } catch {
      return null;
    }
  }

  async function getCachedEpisodeUrls(workId) {
    const result = new Set();
    if (!workId) return result;
    try {
      const db = await openDb();
      const tx = db.transaction('episodes', 'readonly');
      const idx = tx.objectStore('episodes').index('by_workId');
      const keys = await reqPromise(idx.getAllKeys(workId));
      for (const k of keys) result.add(k);
    } catch {
      // Return empty set on error
    }
    return result;
  }

  async function getCachedCountsByWork() {
    const counts = new Map();
    try {
      const db = await openDb();
      const tx = db.transaction('episodes', 'readonly');
      const idx = tx.objectStore('episodes').index('by_workId');
      await new Promise((resolve, reject) => {
        const cur = idx.openKeyCursor();
        cur.onsuccess = () => {
          const c = cur.result;
          if (!c) {
            resolve();
            return;
          }
          const wid = c.key;
          counts.set(wid, (counts.get(wid) || 0) + 1);
          c.continue();
        };
        cur.onerror = () => reject(cur.error);
      });
    } catch {
      // Return empty map on error
    }
    return counts;
  }

  async function deleteWorkCache(workId) {
    if (!workId) return;
    try {
      const db = await openDb();
      const tx = db.transaction(['works', 'episodes'], 'readwrite');
      tx.objectStore('works').delete(workId);
      const epStore = tx.objectStore('episodes');
      const idx = epStore.index('by_workId');
      const keys = await reqPromise(idx.getAllKeys(workId));
      for (const k of keys) {
        epStore.delete(k);
      }
      await txDone(tx);
    } catch {
      // Ignore errors
    }
  }

  async function requestPersistence() {
    try {
      if (navigator.storage && typeof navigator.storage.persist === 'function') {
        await navigator.storage.persist();
      }
    } catch {
      // Ignore if unsupported
    }
  }

  global.OfflineDB = {
    saveWork,
    getWork,
    getWorkByUrl,
    saveEpisode,
    getEpisode,
    getCachedEpisodeUrls,
    getCachedCountsByWork,
    deleteWorkCache,
    requestPersistence,
  };
})(window);
