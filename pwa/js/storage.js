import { MAX_APP_COMPLETED_REPAIRED, MAX_GEO_CACHE_ENTRIES } from './constants.js';

const LS_KEYS = {
  REMEMBERED_CREDS: 'intra_pwa_remembered_creds',
  SESSION: 'intra_pwa_session',
  AUTH_HINT_PREFIX: 'intra_pwa_auth_hint_',
  LAST_GEO: 'intra_pwa_last_good_geo',
  GEO_CACHE: 'intra_pwa_geo_address_cache',
  TICKET_CACHE_PREFIX: 'intra_pwa_tickets_user_',
  BUCKET_CACHE_PREFIX: 'intra_pwa_buckets_user_',
  COMPLETED_REPAIRED_PREFIX: 'intra_pwa_completed_repaired_user_',
  REPAIRED_HISTORY_PREFIX: 'intra_pwa_repaired_history_user_',
  AVR_CROP_ROI_TEMPLATE: 'intra_pwa_avr_crop_roi_template',
  STATUS_CATALOG: 'intra_pwa_status_catalog',
  REPAIRED_STATUS_HINT: 'intra_pwa_repaired_status_hint',
  NOTIF_SEEN_PREFIX: 'intra_pwa_notif_seen_user_',
  NOTIF_DEADLINE_PREFIX: 'intra_pwa_notif_deadline_user_'
};

const DB_NAME = 'intra_pwa_db';
const DB_VERSION = 1;
const STORE_OUTBOX = 'pending_outbox';

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJson(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {
    // Ignore quota errors
  }
}

export const StorageService = {
  loadRememberedCredentials() {
    return readJson(LS_KEYS.REMEMBERED_CREDS, { login: '', password: '', rememberMe: true });
  },

  saveRememberedCredentials(login, password, rememberMe) {
    if (rememberMe) {
      writeJson(LS_KEYS.REMEMBERED_CREDS, { login, password, rememberMe: true });
    } else {
      writeJson(LS_KEYS.REMEMBERED_CREDS, { login: '', password: '', rememberMe: false });
    }
  },

  loadSession() {
    return readJson(LS_KEYS.SESSION, null);
  },

  saveSession(session) {
    writeJson(LS_KEYS.SESSION, session);
  },

  loadAuthHint(rawLogin) {
    const clean = String(rawLogin || '').trim().toLowerCase();
    if (!clean) return null;
    return readJson(`${LS_KEYS.AUTH_HINT_PREFIX}${clean}`, null);
  },

  saveAuthHint(rawLogin, effectiveLogin) {
    const clean = String(rawLogin || '').trim().toLowerCase();
    const eff = String(effectiveLogin || '').trim();
    if (!clean || !eff || clean === eff.toLowerCase()) return;
    writeJson(`${LS_KEYS.AUTH_HINT_PREFIX}${clean}`, eff);
  },

  clearSession() {
    try {
      localStorage.removeItem(LS_KEYS.SESSION);
    } catch {
      // Ignore
    }
  },

  loadTicketCache(userId) {
    if (!userId) return [];
    return readJson(`${LS_KEYS.TICKET_CACHE_PREFIX}${userId}`, []);
  },

  saveTicketCache(userId, tickets) {
    if (!userId) return;
    writeJson(`${LS_KEYS.TICKET_CACHE_PREFIX}${userId}`, Array.isArray(tickets) ? tickets : []);
  },

  loadBucketCache(userId) {
    if (!userId) return null;
    const raw = readJson(`${LS_KEYS.BUCKET_CACHE_PREFIX}${userId}`, null);
    if (!raw || typeof raw !== 'object') return null;
    return {
      IN_WORK: Array.isArray(raw.IN_WORK) ? raw.IN_WORK : [],
      COMPLETED: Array.isArray(raw.COMPLETED) ? raw.COMPLETED : [],
      REQUIRES_DOCUMENT: Array.isArray(raw.REQUIRES_DOCUMENT) ? raw.REQUIRES_DOCUMENT : [],
      OBSERVER: Array.isArray(raw.OBSERVER) ? raw.OBSERVER : [],
      CLOSED: Array.isArray(raw.CLOSED) ? raw.CLOSED : [],
      REJECTED: Array.isArray(raw.REJECTED) ? raw.REJECTED : []
    };
  },

  saveBucketCache(userId, buckets) {
    if (!userId || !buckets || typeof buckets !== 'object') return;
    writeJson(`${LS_KEYS.BUCKET_CACHE_PREFIX}${userId}`, {
      IN_WORK: Array.isArray(buckets.IN_WORK) ? buckets.IN_WORK : [],
      COMPLETED: Array.isArray(buckets.COMPLETED) ? buckets.COMPLETED : [],
      REQUIRES_DOCUMENT: Array.isArray(buckets.REQUIRES_DOCUMENT) ? buckets.REQUIRES_DOCUMENT : [],
      OBSERVER: Array.isArray(buckets.OBSERVER) ? buckets.OBSERVER : [],
      CLOSED: Array.isArray(buckets.CLOSED) ? buckets.CLOSED : [],
      REJECTED: Array.isArray(buckets.REJECTED) ? buckets.REJECTED : []
    });
  },

  loadAppCompletedRepaired(userId) {
    if (!userId) return [];
    return readJson(`${LS_KEYS.COMPLETED_REPAIRED_PREFIX}${userId}`, []);
  },

  saveAppCompletedRepaired(userId, list) {
    if (!userId) return;
    const trimmed = (Array.isArray(list) ? list : []).slice(0, MAX_APP_COMPLETED_REPAIRED);
    writeJson(`${LS_KEYS.COMPLETED_REPAIRED_PREFIX}${userId}`, trimmed);
  },

  recordAppCompletedRepaired(userId, ticketItem) {
    if (!userId || !ticketItem) return [];
    const cur = this.loadAppCompletedRepaired(userId).filter((t) => t.id !== ticketItem.id);
    const updated = [{ ...ticketItem, hasHadRepairedStatus: true, isLifetimeChecked: true }, ...cur]
      .slice(0, MAX_APP_COMPLETED_REPAIRED);
    this.saveAppCompletedRepaired(userId, updated);
    return updated;
  },

  loadRepairedHistoryMap(userId) {
    if (!userId) return {};
    return readJson(`${LS_KEYS.REPAIRED_HISTORY_PREFIX}${userId}`, {});
  },

  saveRepairedHistoryMap(userId, mapObj) {
    if (!userId || !mapObj) return;
    const entries = Object.entries(mapObj).slice(-600);
    writeJson(`${LS_KEYS.REPAIRED_HISTORY_PREFIX}${userId}`, Object.fromEntries(entries));
  },

  loadAvrCropRoiTemplate() {
    return readJson(LS_KEYS.AVR_CROP_ROI_TEMPLATE, null);
  },

  saveAvrCropRoiTemplate(rect) {
    if (!rect) return;
    writeJson(LS_KEYS.AVR_CROP_ROI_TEMPLATE, rect);
  },

  loadStatusCatalog() {
    const list = readJson(LS_KEYS.STATUS_CATALOG, []);
    return Array.isArray(list) ? list : [];
  },

  saveStatusCatalog(list) {
    if (!Array.isArray(list)) return;
    writeJson(LS_KEYS.STATUS_CATALOG, list);
  },

  loadRepairedStatusHint() {
    const hint = readJson(LS_KEYS.REPAIRED_STATUS_HINT, null);
    return hint && hint.Id != null ? hint : null;
  },

  saveRepairedStatusHint(statusObj) {
    if (!statusObj || statusObj.Id == null) return;
    writeJson(LS_KEYS.REPAIRED_STATUS_HINT, {
      Id: Number(statusObj.Id),
      Name: String(statusObj.Name || 'Починил').trim() || 'Починил',
      IsCommentRequired: Boolean(statusObj.IsCommentRequired)
    });
  },

  loadLastGoodGeo() {
    return readJson(LS_KEYS.LAST_GEO, null);
  },

  saveLastGoodGeo(snapshot) {
    if (snapshot) writeJson(LS_KEYS.LAST_GEO, snapshot);
  },

  loadNotifSeenIds(userId) {
    if (!userId) return { seeded: false, ids: [] };
    const data = readJson(`${LS_KEYS.NOTIF_SEEN_PREFIX}${userId}`, null);
    if (!data || typeof data !== 'object') return { seeded: false, ids: [] };
    return {
      seeded: Boolean(data.seeded),
      ids: Array.isArray(data.ids) ? data.ids.map(Number).filter(Number.isFinite) : []
    };
  },

  saveNotifSeenIds(userId, ids, seeded = true) {
    if (!userId) return;
    writeJson(`${LS_KEYS.NOTIF_SEEN_PREFIX}${userId}`, {
      seeded: Boolean(seeded),
      ids: Array.from(new Set((ids || []).map(Number).filter(Number.isFinite))).slice(-500)
    });
  },

  loadAlertedDeadlines(userId) {
    if (!userId) return [];
    const arr = readJson(`${LS_KEYS.NOTIF_DEADLINE_PREFIX}${userId}`, []);
    return Array.isArray(arr) ? arr.map(String) : [];
  },

  saveAlertedDeadlines(userId, keys) {
    if (!userId) return;
    writeJson(
      `${LS_KEYS.NOTIF_DEADLINE_PREFIX}${userId}`,
      Array.from(new Set((keys || []).map(String))).slice(-300)
    );
  },

  loadGeoCache() {
    return readJson(LS_KEYS.GEO_CACHE, {});
  },

  putGeoCache(coordKey, addressData) {
    const map = this.loadGeoCache();
    map[coordKey] = { ...addressData, cachedAt: Date.now() };
    const entries = Object.entries(map).sort((a, b) => (b[1].cachedAt || 0) - (a[1].cachedAt || 0));
    const pruned = Object.fromEntries(entries.slice(0, MAX_GEO_CACHE_ENTRIES));
    writeJson(LS_KEYS.GEO_CACHE, pruned);
  },

  // ---------- IndexedDB Outbox ----------
  _openDb() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (ev) => {
        const db = ev.target.result;
        if (!db.objectStoreNames.contains(STORE_OUTBOX)) {
          db.createObjectStore(STORE_OUTBOX, { keyPath: 'storageKey' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB open error'));
    });
  },

  async listOutbox(userId = null) {
    try {
      const db = await this._openDb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_OUTBOX, 'readonly');
        const store = tx.objectStore(STORE_OUTBOX);
        const req = store.getAll();
        req.onsuccess = () => {
          const all = (req.result || []).sort((a, b) => (a.recordedAtEpochMs || 0) - (b.recordedAtEpochMs || 0));
          resolve(userId ? all.filter((e) => e.userId === userId) : all);
        };
        req.onerror = () => reject(req.error);
      });
    } catch {
      return [];
    }
  },

  async saveOutboxEntry(entry) {
    const db = await this._openDb();
    const key = `${entry.userId}:${entry.taskId}`;
    const record = { ...entry, storageKey: key };
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_OUTBOX, 'readwrite');
      const store = tx.objectStore(STORE_OUTBOX);
      const req = store.put(record);
      req.onsuccess = () => resolve(record);
      req.onerror = () => reject(req.error);
    });
  },

  async removeOutboxEntry(userId, taskId) {
    try {
      const db = await this._openDb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_OUTBOX, 'readwrite');
        const store = tx.objectStore(STORE_OUTBOX);
        const req = store.delete(`${userId}:${taskId}`);
        req.onsuccess = () => resolve(true);
        req.onerror = () => reject(req.error);
      });
    } catch {
      return false;
    }
  }
};
