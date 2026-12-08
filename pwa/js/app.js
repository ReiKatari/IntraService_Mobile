import {
  APP_VERSION,
  AUTO_REFRESH_INTERVAL_MS,
  PHOTO_DOC_TYPES,
  REPAIRED_STATUS_NAME,
  SERVER_HOST_DISPLAY
} from './constants.js';
import {
  DeadlineUrgencyDetector,
  PhotoDocumentTypeLock,
  TICKET_TABS,
  TaskSaveValidator,
  WarehouseSelectorLogic,
  buildCustomFieldsUpdatePayload,
  compareSerialWithTicket,
  computeUnifiedTicketBucketsAndSearch,
  extractExpectedSerialFromTicket,
  formatLocalDateTime,
  groupThousands,
  hasIncompletePartRows,
  isDirectRepairedEligibleStatus,
  isPartRowComplete,
  isPartRowIncomplete,
  isPartRowQuantityPositive,
  parsePartRowsFromFields,
  priorityDotClass,
  statusPillVariant
} from './formatters.js';
import { extractSerialFromLines, normalizePrinterSerial } from './ocrParsers.js';
import { StorageService } from './storage.js';
import { TelemetryClient } from './telemetry.js';
import {
  accuracyQualityLabel,
  captureFreshGeoSnapshot,
  checkLocationPermissionState
} from './geo.js';
import { IntraRepository } from './api.js';
import {
  getZxingBrowser,
  processCapturedDocument,
  recognizeCounterInCropRect,
  runAvrOcrAnalysis
} from './cameraAndScan.js';
import {
  headerWaveRibbonSvg,
  loginWaveRibbonSvg,
  shieldBadgeSvg,
  svgIcon
} from './icons.js';

function esc(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isStandaloneMode() {
  return window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

function isIosDevice() {
  return /iphone|ipad|ipod/i.test(navigator.userAgent);
}

function formatKb(bytes) {
  return `${Math.max(1, Math.round((bytes || 0) / 1024))} КБ`;
}

function initialsOf(name) {
  const parts = String(name || 'И').trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return (parts[0]?.[0] || 'И').toUpperCase();
}

function getNotifPermState() {
  if (typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission || 'default';
}

function emptyBucketsFromCache() {
  return repo.getCachedBuckets();
}

const repo = new IntraRepository();

const state = {
  screen: repo.session ? 'LIST' : 'LOGIN',
  locationStatus: 'PROMPT',
  forcedLogoutMessage: null,
  notificationPermission: getNotifPermState(),
  inAppAlertsEnabled: localStorage.getItem('intra_pwa_inapp_alerts') === '1',

  // Login
  loginInput: StorageService.loadRememberedCredentials().login || '',
  passwordInput: StorageService.loadRememberedCredentials().password || '',
  rememberMe: StorageService.loadRememberedCredentials().rememberMe !== false,
  showPassword: false,
  loginLoading: false,
  loginError: null,
  loginVpnHint: false,
  loginDiagnostic: null,

  // List
  buckets: emptyBucketsFromCache(),
  tickets: repo.getCachedTickets(),
  listLoading: false,
  listRefreshing: false,
  selectedTab: 'IN_WORK',
  searchQuery: '',
  searchScopedToTab: false,
  lastUpdatedTime: '',
  listError: null,
  listVpnHint: false,
  listDiagnostic: null,
  outboxCount: 0,
  outboxByTaskId: new Map(),
  isSyncingOutbox: false,

  // Detail
  currentTaskId: null,
  detailLoading: false,
  detailError: null,
  detail: null,
  markAsRepaired: false,
  isTransitioningStatus: false,
  commentText: '',
  pendingPhotos: [],
  counterValue: '',
  counterSourceLabel: '',
  colorCounterValue: '',
  showColorCounter: false,
  serialNumber: '',
  serialSourceLabel: '',
  serialMatchesTicket: null,
  serialMatchNote: '',
  noAccess: false,
  geoSnapshot: StorageService.loadLastGoodGeo(),
  geoLoading: false,
  geoError: null,
  isInfoExpanded: true,
  isStatusExpanded: true,
  isDocsExpanded: true,
  isHistoryExpanded: false,
  historyShowAll: false,
  isGeoExpanded: false,
  partItems: [{ partNumber: '', ut: '', quantity: '' }],
  isPartsExpanded: false,
  partsEdited: false,
  isWarehouseExpanded: true,
  otherWarehouse: false,
  selectedWarehouseOption: null,
  warehouseSelectionState: null,
  warehouseAutoSelected: false,
  warehouseManualOverride: false,
  isSaving: false,
  savingStage: '',
  saveActionMessage: null,

  modal: null
};

const appRoot = document.getElementById('app');
const modalRoot = document.getElementById('modal-root');
const toastRoot = document.getElementById('toast-root');

let autoRefreshTimer = null;
let countdownTimer = null;
let deadlineWatchTimer = null;

function playAlertTone() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.24);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.25);
  } catch {}
}

async function deliverBrowserNotification(title, body, tag, taskId) {
  showToast(`${title}: ${body}`, 'info');
  if (state.inAppAlertsEnabled) {
    playAlertTone();
  }
  if (getNotifPermState() !== 'granted') return state.inAppAlertsEnabled;
  try {
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg && typeof reg.showNotification === 'function') {
        await reg.showNotification(title, {
          body,
          tag,
          icon: './icons/icon-192.png',
          badge: './icons/logo-mark.png',
          data: { taskId }
        });
        return true;
      }
    }
    const n = new Notification(title, {
      body,
      tag,
      icon: './icons/icon-192.png'
    });
    n.onclick = () => {
      try { window.focus(); } catch {}
      if (taskId > 0 && repo.session) openTicketDetail(taskId);
    };
    return true;
  } catch {
    return false;
  }
}

async function processWebNotificationsForTickets(userId, activeTickets) {
  if (!userId || !Array.isArray(activeTickets)) return;
  if (getNotifPermState() !== 'granted' && !state.inAppAlertsEnabled) return;

  const cleanActive = activeTickets.filter((t) => t && !t.isClosed && !t.isRejected && !t.isObserverTicket);
  const currentIds = cleanActive.map((t) => Number(t.id)).filter(Number.isFinite);
  const { seeded, ids: prevSeenArr } = StorageService.loadNotifSeenIds(userId);
  const prevSeenSet = new Set(prevSeenArr);
  const alertedArr = StorageService.loadAlertedDeadlines(userId);
  const alertedSet = new Set(alertedArr);
  const nowMs = Date.now();

  if (!seeded) {
    StorageService.saveNotifSeenIds(userId, currentIds, true);
    const urgentInit = DeadlineUrgencyDetector.findUrgentDeadlines(cleanActive, nowMs, alertedSet, 60);
    for (const { ticket, minutesLeft, alertKey } of urgentInit) {
      const minsText = minutesLeft <= 0 ? 'менее минуты' : `${minutesLeft} мин`;
      await deliverBrowserNotification(
        `Истекает срок по заявке #${ticket.id}`,
        `До просрочки осталось ${minsText} (срок ${ticket.deadlineText}): ${ticket.name}`,
        `intra_dl_${ticket.id}`,
        ticket.id
      );
      alertedSet.add(alertKey);
    }
    StorageService.saveAlertedDeadlines(userId, Array.from(alertedSet));
    return;
  }

  const newTickets = DeadlineUrgencyDetector.findNewTickets(prevSeenSet, cleanActive);
  for (const t of newTickets) {
    const body = t.deadlineText && t.deadlineText !== 'Без срока' ? `${t.name} - Срок: ${t.deadlineText}` : t.name;
    await deliverBrowserNotification(`Новая заявка #${t.id}`, body, `intra_new_${t.id}`, t.id);
  }

  const urgentDeadlines = DeadlineUrgencyDetector.findUrgentDeadlines(cleanActive, nowMs, alertedSet, 60);
  for (const { ticket, minutesLeft, alertKey } of urgentDeadlines) {
    const minsText = minutesLeft <= 0 ? 'менее минуты' : `${minutesLeft} мин`;
    await deliverBrowserNotification(
      `Истекает срок по заявке #${ticket.id}`,
      `До просрочки осталось ${minsText} (срок ${ticket.deadlineText}): ${ticket.name}`,
      `intra_dl_${ticket.id}`,
      ticket.id
    );
    alertedSet.add(alertKey);
  }

  const mergedSeen = Array.from(new Set([...prevSeenArr, ...currentIds]));
  StorageService.saveNotifSeenIds(userId, mergedSeen, true);
  StorageService.saveAlertedDeadlines(userId, Array.from(alertedSet));
}

function handleNotifPermResult(result, interactive) {
  state.notificationPermission = result || getNotifPermState();
  try {
    localStorage.setItem('intra_pwa_notif_prompt_seen', '1');
  } catch {}
  if (state.notificationPermission === 'granted') {
    if (state.modal?.kind === 'NOTIF_FIRST_PROMPT' || state.modal?.kind === 'NOTIF_RESET_HELP') {
      state.modal = null;
      renderModal();
    }
    if (interactive) showToast('Уведомления о заявках и сроках включены', 'success');
    if (repo.session) {
      const baseline = state.buckets.IN_WORK?.length ? state.buckets.IN_WORK : repo.getCachedTickets();
      processWebNotificationsForTickets(repo.session.userId, baseline).catch(() => {});
    }
  } else if (interactive && state.notificationPermission === 'denied') {
    state.modal = { kind: 'NOTIF_RESET_HELP' };
    renderModal();
  }
  render();
}

function requestNotificationPermissionSync(interactive = true) {
  if (typeof Notification === 'undefined') {
    state.notificationPermission = 'unsupported';
    if (interactive) {
      state.modal = { kind: 'NOTIF_RESET_HELP' };
      renderModal();
    }
    render();
    return;
  }
  const current = getNotifPermState();
  if (current === 'denied') {
    state.notificationPermission = 'denied';
    if (interactive) {
      state.modal = { kind: 'NOTIF_RESET_HELP' };
      renderModal();
    }
    render();
    return;
  }
  try {
    const maybePromise = Notification.requestPermission((legacyRes) => {
      handleNotifPermResult(legacyRes, interactive);
    });
    if (maybePromise && typeof maybePromise.then === 'function') {
      maybePromise
        .then((res) => handleNotifPermResult(res, interactive))
        .catch(() => handleNotifPermResult(getNotifPermState(), interactive));
    }
  } catch {
    handleNotifPermResult(getNotifPermState(), interactive);
  }
}

function showToast(text, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = text;
  toastRoot.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3400);
}

const serverImageThumbCache = new Map();

function updateSerialWithTicketCheck(rawSerial, sourceLabel = '') {
  const clean = normalizePrinterSerial(rawSerial || '');
  state.serialNumber = clean;
  if (!clean) {
    state.serialSourceLabel = '';
    state.serialMatchesTicket = null;
    state.serialMatchNote = '';
    return;
  }
  if (sourceLabel) state.serialSourceLabel = sourceLabel;
  const cmp = compareSerialWithTicket(clean, state.detail?.name || '', state.detail?.description || '');
  state.serialMatchesTicket = cmp.matchesTicket;
  state.serialMatchNote = cmp.matchNote || '';
}

function hydrateServerImageThumbs(attachments) {
  if (!Array.isArray(attachments)) return;
  for (const att of attachments) {
    if (!att.isImage || serverImageThumbCache.has(att.id)) continue;
    serverImageThumbCache.set(att.id, 'LOADING');
    repo.fetchAttachmentBlobUrl(att.id)
      .then((blobUrl) => {
        serverImageThumbCache.set(att.id, blobUrl);
        if (state.screen === 'DETAIL') render();
      })
      .catch(() => {
        serverImageThumbCache.set(att.id, 'ERR');
      });
  }
}

async function copyTextToClipboard(text, okMsg = 'Скопировано') {
  try {
    await navigator.clipboard.writeText(text);
    showToast(okMsg, 'success');
  } catch {
    showToast(text, 'info');
  }
}

async function copyDomainToClipboard() {
  await copyTextToClipboard(SERVER_HOST_DISPLAY, `Скопировано: ${SERVER_HOST_DISPLAY} (для исключений VPN)`);
}

async function copyDiagnosticToClipboard(diagText) {
  if (!diagText) return;
  await copyTextToClipboard(diagText, 'Код диагностики скопирован');
}

async function refreshOutboxState() {
  if (!repo.session) {
    state.outboxCount = 0;
    state.outboxByTaskId = new Map();
    return;
  }
  const list = await StorageService.listOutbox(repo.session.userId);
  state.outboxCount = list.length;
  state.outboxByTaskId = new Map(list.map((e) => [e.taskId, e]));
}

async function verifyLocationGate() {
  const perm = await checkLocationPermissionState();
  if (perm === 'granted') {
    state.locationStatus = 'READY';
  } else if (perm === 'denied') {
    state.locationStatus = 'DENIED';
    if (repo.session) {
      repo.logoutImmediate();
      state.screen = 'LOGIN';
      state.forcedLogoutMessage = 'Доступ к геолокации отключён. Вход заблокирован до включения геолокации.';
    }
  } else if (perm === 'unsupported') {
    state.locationStatus = 'UNSUPPORTED';
  } else {
    state.locationStatus = 'PROMPT';
  }
}

async function requestGeoOnLogin() {
  try {
    state.geoSnapshot = await captureFreshGeoSnapshot();
    state.locationStatus = 'READY';
    state.loginError = null;
    state.loginDiagnostic = null;
    TelemetryClient.logEvent({
      eventType: 'GEO_CAPTURED',
      login: state.loginInput || repo.session?.login || '',
      fio: repo.session?.displayName || '',
      message: state.geoSnapshot?.addressText || 'Геолокация получена',
      details: {
        lat: state.geoSnapshot?.latitude,
        lon: state.geoSnapshot?.longitude,
        accuracyMeters: state.geoSnapshot?.accuracyMeters
      }
    });
    if (state.loginInput || repo.session?.login) {
      TelemetryClient.recordGeo({
        login: repo.session?.login || state.loginInput,
        fio: repo.session?.displayName || '',
        lat: state.geoSnapshot?.latitude,
        lon: state.geoSnapshot?.longitude,
        accuracy: state.geoSnapshot?.accuracyMeters,
        address: state.geoSnapshot?.addressText,
        eventType: 'LOGIN_GEO'
      });
    }
  } catch (err) {
    state.locationStatus = 'DENIED';
    state.loginError = err.message;
    state.loginDiagnostic = null;
    TelemetryClient.logEvent({
      eventType: 'GEO_DENIED',
      level: 'warn',
      login: state.loginInput || '',
      message: err?.message || 'Геолокация отклонена'
    });
  }
  render();
}

async function handleLoginSubmit(ev) {
  ev?.preventDefault();
  if (state.loginLoading) return;
  if (state.locationStatus !== 'READY') {
    await requestGeoOnLogin();
    if (state.locationStatus !== 'READY') return;
  }
  state.loginLoading = true;
  state.loginError = null;
  state.loginVpnHint = false;
  state.loginDiagnostic = null;
  state.forcedLogoutMessage = null;
  render();
  try {
    const session = await repo.login(state.loginInput, state.passwordInput, state.rememberMe);
    state.screen = 'LIST';
    state.loginLoading = false;
    state.buckets = emptyBucketsFromCache();
    state.tickets = state.buckets[state.selectedTab] || [];
    TelemetryClient.logEvent({
      eventType: 'LOGIN_SUCCESS',
      login: session.login,
      fio: session.displayName,
      message: 'Успешная авторизация'
    });
    if (state.geoSnapshot?.latitude != null && state.geoSnapshot?.longitude != null) {
      TelemetryClient.recordGeo({
        login: session.login,
        fio: session.displayName,
        lat: state.geoSnapshot.latitude,
        lon: state.geoSnapshot.longitude,
        accuracy: state.geoSnapshot.accuracyMeters,
        address: state.geoSnapshot.addressText,
        eventType: 'LOGIN'
      });
    }
    await refreshOutboxState();
    maybeOfferFirstNotifPrompt();
    render();
    loadTickets(false);
  } catch (err) {
    state.loginLoading = false;
    state.loginError = err.message || 'Не удалось выполнить вход';
    state.loginVpnHint = Boolean(err.isVpnSuspected);
    state.loginDiagnostic = err.diagnostic || null;
    TelemetryClient.logEvent({
      eventType: 'LOGIN_ERROR',
      level: 'error',
      login: state.loginInput,
      message: state.loginError,
      details: { diagnostic: state.loginDiagnostic, status: err.status || 0 }
    });
    render();
  }
}

function maybeOfferFirstNotifPrompt() {
  if (getNotifPermState() === 'default' && !localStorage.getItem('intra_pwa_notif_prompt_seen') && !state.modal) {
    state.modal = { kind: 'NOTIF_FIRST_PROMPT' };
    renderModal();
  }
}

async function loadTickets(isRefresh = false) {
  if (!repo.session) return;
  const activeTab = state.selectedTab || 'IN_WORK';
  const currentList = state.buckets[activeTab] || [];
  if (isRefresh) {
    state.listRefreshing = true;
  } else if (currentList.length === 0) {
    state.listLoading = true;
  } else {
    state.listRefreshing = true;
  }
  state.listError = null;
  state.listVpnHint = false;
  state.listDiagnostic = null;
  if (!patchListUiInPlace()) render();

  if (state.outboxCount > 0 && navigator.onLine !== false) {
    syncOutboxWithUi();
  }

  try {
    let notifDoneForWave = false;
    const buckets = await repo.loadAllTicketBuckets({
      onProgress: (partialBuckets, { isPartial } = {}) => {
        if (!repo.session) return;
        state.buckets = partialBuckets;
        state.tickets = partialBuckets[state.selectedTab] || [];
        state.listLoading = false;
        state.listRefreshing = Boolean(isPartial);
        state.lastUpdatedTime = formatLocalDateTime();
        state.listError = null;
        state.listVpnHint = false;
        state.listDiagnostic = null;
        if (!notifDoneForWave) {
          notifDoneForWave = true;
          processWebNotificationsForTickets(repo.session.userId, partialBuckets.IN_WORK).catch(() => {});
        }
        if (state.screen === 'LIST') {
          if (!patchListUiInPlace()) render();
        }
      }
    });
    state.buckets = buckets;
    state.tickets = buckets[state.selectedTab] || [];
    state.lastUpdatedTime = formatLocalDateTime();
    state.listError = null;
    state.listVpnHint = false;
    state.listDiagnostic = null;
    TelemetryClient.syncTicketsSnapshot({
      login: repo.session.login,
      fio: repo.session.displayName,
      buckets
    });
  } catch (err) {
    state.listError = err.message || 'Не удалось загрузить заявки';
    state.listVpnHint = Boolean(err.isVpnSuspected);
    state.listDiagnostic = err.diagnostic || null;
    TelemetryClient.logEvent({
      eventType: 'LIST_LOAD_ERROR',
      level: 'error',
      login: repo.session?.login || '',
      fio: repo.session?.displayName || '',
      message: state.listError,
      details: { diagnostic: state.listDiagnostic, status: err.status || 0 }
    });
  } finally {
    state.listLoading = false;
    state.listRefreshing = false;
    await refreshOutboxState();
    if (state.screen === 'LIST') {
      if (!patchListUiInPlace()) render();
    } else {
      render();
    }
  }
}

async function syncOutboxWithUi() {
  if (state.isSyncingOutbox) return;
  state.isSyncingOutbox = true;
  render();
  const count = await repo.syncPendingOutboxNow();
  state.isSyncingOutbox = false;
  await refreshOutboxState();
  if (count > 0) {
    showToast(`Отправлено из очереди: ${count}`, 'success');
    await loadTickets(true);
  } else {
    render();
  }
}

async function openTicketDetail(taskId) {
  revokePendingUrls();
  TelemetryClient.logEvent({
    eventType: 'TICKET_OPEN',
    login: repo.session?.login || '',
    fio: repo.session?.displayName || '',
    message: `Открытие заявки #${taskId}`,
    details: { taskId }
  });
  const cachedPreview = repo.getCachedDetailPreview(taskId);
  state.screen = 'DETAIL';
  state.currentTaskId = taskId;
  state.detailLoading = cachedPreview == null;
  state.detailError = null;
  state.detail = cachedPreview;
  state.markAsRepaired = false;
  state.isTransitioningStatus = false;
  state.commentText = '';
  state.pendingPhotos = [];
  state.counterValue = '';
  state.counterSourceLabel = '';
  state.colorCounterValue = '';
  state.showColorCounter = false;
  state.serialNumber = '';
  state.serialSourceLabel = '';
  state.serialMatchesTicket = null;
  state.serialMatchNote = '';
  state.noAccess = false;
  state.isInfoExpanded = true;
  state.isStatusExpanded = true;
  state.isDocsExpanded = true;
  state.isHistoryExpanded = false;
  state.historyShowAll = false;
  state.isGeoExpanded = false;
  state.partItems = [{ partNumber: '', ut: '', quantity: '' }];
  state.isPartsExpanded = false;
  state.partsEdited = false;
  state.isWarehouseExpanded = true;
  state.otherWarehouse = false;
  state.selectedWarehouseOption = null;
  state.warehouseSelectionState = null;
  state.warehouseAutoSelected = false;
  state.warehouseManualOverride = false;
  state.savingStage = '';
  state.saveActionMessage = null;

  const queued = state.outboxByTaskId.get(taskId);
  if (queued) {
    state.commentText = queued.userComment || '';
    state.counterValue = queued.counterValue || '';
    state.counterSourceLabel = queued.counterValue ? 'MANUAL' : '';
    state.colorCounterValue = queued.colorCounterValue || '';
    state.showColorCounter = Boolean(queued.colorCounterValue);
    updateSerialWithTicketCheck(queued.serialNumber || '', queued.serialNumber ? 'MANUAL' : '');
    state.markAsRepaired = Boolean(queued.newStatusId);
    state.noAccess = Boolean(queued.noAccess);
    state.pendingPhotos = (queued.photos || []).map((p) => {
      const blob = p.blob instanceof Blob ? p.blob : new Blob([p.blob], { type: 'image/jpeg' });
      return {
        id: p.id || String(Math.random()),
        blob,
        url: URL.createObjectURL(blob),
        nameWithoutExt: p.nameWithoutExt,
        sizeBytes: blob.size,
        documentType: p.documentType || 'AVR',
        createdAtEpochMs: queued.recordedAtEpochMs || Date.now()
      };
    });
  }
  render();

  refreshDetailGeo();
  await reloadDetailPreservingEdits();
}

async function reloadDetailPreservingEdits() {
  const taskId = state.currentTaskId;
  if (!taskId) return;
  state.detailLoading = state.detail == null;
  render();

  const historyPromise = repo.loadTicketHistory(taskId).catch(() => null);
  try {
    const detail = await repo.loadTicketDetailFast(taskId);
    if (state.currentTaskId !== taskId) return;
    const prevHist = state.detail?.history || [];
    state.detail = {
      ...detail,
      history: detail.history?.length ? detail.history : prevHist,
      hasHadRepairedStatus: Boolean(detail.hasHadRepairedStatus || state.detail?.hasHadRepairedStatus)
    };
    if (!state.detail.canSetRepaired) state.markAsRepaired = false;
    hydrateServerImageThumbs(state.detail.attachments);
    syncCustomFieldsStateFromDetail(state.detail);
    if (state.serialNumber) {
      updateSerialWithTicketCheck(state.serialNumber, state.serialSourceLabel);
    }
    const queued = state.outboxByTaskId.get(taskId);
    if (queued && state.pendingPhotos.length === 0) {
      state.commentText = queued.userComment || '';
      state.counterValue = queued.counterValue || '';
      state.counterSourceLabel = queued.counterValue ? 'MANUAL' : '';
      state.colorCounterValue = queued.colorCounterValue || '';
      state.showColorCounter = Boolean(queued.colorCounterValue);
      updateSerialWithTicketCheck(queued.serialNumber || '', queued.serialNumber ? 'MANUAL' : '');
      state.markAsRepaired = Boolean(queued.newStatusId);
      state.pendingPhotos = (queued.photos || []).map((p) => {
        const blob = p.blob instanceof Blob ? p.blob : new Blob([p.blob], { type: 'image/jpeg' });
        return {
          id: p.id || String(Math.random()),
          blob,
          url: URL.createObjectURL(blob),
          nameWithoutExt: p.nameWithoutExt,
          sizeBytes: blob.size,
          documentType: p.documentType || 'AVR',
          createdAtEpochMs: queued.recordedAtEpochMs || Date.now()
        };
      });
    }
  } catch (err) {
    if (state.currentTaskId === taskId) {
      state.detailError = err.message || 'Ошибка загрузки заявки';
    }
  } finally {
    if (state.currentTaskId === taskId) {
      state.detailLoading = false;
      render();
    }
  }

  const history = await historyPromise;
  if (history && state.currentTaskId === taskId && state.detail) {
    state.detail = repo.mergeHistoryIntoDetail(state.detail, history);
    render();
  }
}

async function performIntermediateTransition(statusId, statusName) {
  if (state.isTransitioningStatus || state.isSaving || !state.detail) return;
  state.isTransitioningStatus = true;
  state.saveActionMessage = null;
  render();
  try {
    await repo.transitionTicketStatus(state.detail.id, statusId);
    showToast(`Статус обновлён: ${statusName}`, 'success');
    await reloadDetailPreservingEdits();
  } catch (err) {
    showToast(err.message || `Не удалось перевести в «${statusName}»`, 'error');
  } finally {
    state.isTransitioningStatus = false;
    render();
  }
}

async function refreshDetailGeo() {
  state.geoLoading = true;
  state.geoError = null;
  render();
  try {
    state.geoSnapshot = await captureFreshGeoSnapshot();
    state.locationStatus = 'READY';
  } catch (err) {
    state.geoError = err.message || 'Не удалось определить геолокацию';
  } finally {
    state.geoLoading = false;
    render();
  }
}

function revokePendingUrls() {
  for (const p of state.pendingPhotos) {
    if (p.url) URL.revokeObjectURL(p.url);
  }
}

function triggerPhotoInput({ preferCamera = true, preselectedType = null }) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  if (preferCamera) {
    input.capture = 'environment';
  } else {
    input.multiple = true;
  }
  input.onchange = async () => {
    const files = Array.from(input.files || []).slice(0, 5);
    if (files.length === 0) return;

    if (files.length > 1 && preselectedType) {
      showToast(`Обработка фото (${files.length})...`, 'info');
      const meta = PHOTO_DOC_TYPES[preselectedType];
      let firstAvrId = null;
      for (const file of files) {
        try {
          const processed = await processCapturedDocument(file);
          const blob = processed.variants.SCAN_BW;
          const photoId = `ph_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
          state.pendingPhotos.push({
            id: photoId,
            blob,
            url: URL.createObjectURL(blob),
            nameWithoutExt: `${meta.filePrefix}_task${state.currentTaskId}_${Date.now()}`,
            sizeBytes: blob.size,
            documentType: preselectedType,
            createdAtEpochMs: Date.now(),
            ocrRunning: preselectedType === 'AVR'
          });
          if (preselectedType === 'AVR' && !firstAvrId) firstAvrId = photoId;
        } catch {
          // Skip broken image
        }
      }
      render();
      if (firstAvrId) runOcrForAvrPhoto(firstAvrId);
      return;
    }

    const file = files[0];
    showToast('Обработка скана...', 'info');
    try {
      const processed = await processCapturedDocument(file);
      const variants = processed.variants;
      const previewUrls = {
        SCAN_BW: URL.createObjectURL(variants.SCAN_BW),
        COLOR: URL.createObjectURL(variants.COLOR),
        ORIGINAL: URL.createObjectURL(variants.ORIGINAL)
      };
      state.modal = {
        kind: 'PHOTO_REVIEW',
        variants,
        previewUrls,
        selectedVariant: 'SCAN_BW',
        selectedDocType: preselectedType,
        remainingFiles: files.slice(1)
      };
      renderModal();
    } catch {
      showToast('Не удалось обработать изображение', 'error');
    }
  };
  input.click();
}

function openDocTypeBeforeCaptureModal({ preferCamera = true }) {
  state.modal = {
    kind: 'CHOOSE_DOC_BEFORE_CAPTURE',
    preferCamera
  };
  renderModal();
}

async function confirmPhotoReviewModal() {
  const m = state.modal;
  if (!m || m.kind !== 'PHOTO_REVIEW') return;
  const docType = m.selectedDocType;
  if (!docType) {
    showToast('Выберите тип документа', 'error');
    return;
  }
  const blob = m.variants[m.selectedVariant] || m.variants.SCAN_BW;
  const remaining = Array.isArray(m.remainingFiles) ? m.remainingFiles : [];
  Object.values(m.previewUrls).forEach((u) => URL.revokeObjectURL(u));
  state.modal = null;
  renderModal();

  const meta = PHOTO_DOC_TYPES[docType];
  const photoId = `ph_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const entry = {
    id: photoId,
    blob,
    url: URL.createObjectURL(blob),
    nameWithoutExt: `${meta.filePrefix}_task${state.currentTaskId}_${Date.now()}`,
    sizeBytes: blob.size,
    documentType: docType,
    createdAtEpochMs: Date.now(),
    ocrRunning: docType === 'AVR'
  };
  state.pendingPhotos.push(entry);
  render();

  if (remaining.length > 0) {
    for (const extraFile of remaining) {
      try {
        const processed = await processCapturedDocument(extraFile);
        const extraBlob = processed.variants[m.selectedVariant] || processed.variants.SCAN_BW;
        state.pendingPhotos.push({
          id: `ph_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          blob: extraBlob,
          url: URL.createObjectURL(extraBlob),
          nameWithoutExt: `${meta.filePrefix}_task${state.currentTaskId}_${Date.now()}`,
          sizeBytes: extraBlob.size,
          documentType: docType,
          createdAtEpochMs: Date.now(),
          ocrRunning: false
        });
      } catch {
        // Ignore single file error
      }
    }
    render();
  }

  if (docType === 'AVR') {
    runOcrForAvrPhoto(photoId);
  }
}

async function runOcrForAvrPhoto(photoId) {
  const photo = state.pendingPhotos.find((p) => p.id === photoId);
  if (!photo) return;
  showToast('Распознавание счётчика и S/N...', 'info');
  const res = await runAvrOcrAnalysis(photo.blob);
  const target = state.pendingPhotos.find((p) => p.id === photoId);
  if (target) target.ocrRunning = false;

  if (res.counter?.value && !state.counterValue) {
    state.counterValue = TaskSaveValidator.normalizeCounterDigits(res.counter.value);
    state.counterSourceLabel = 'AUTO';
    showToast(`Распознан счётчик: ${groupThousands(state.counterValue)}`, 'success');
  }
  if (res.serial?.serialNumber && !state.serialNumber) {
    updateSerialWithTicketCheck(res.serial.serialNumber, 'AUTO_AVR');
    showToast(`Распознан S/N: ${state.serialNumber}`, 'success');
  }
  render();

  if (!state.counterValue && !isSkipTestAndCounter()) {
    if (!res.offline) {
      openManualCounterModal('Автоматически не найден счётчик. Введите вручную или выделите область.');
    } else {
      openManualCounterModal('Офлайн-режим: введите счётчик копий вручную.');
    }
  }
}

function openManualCounterModal(hint = '', isColor = false) {
  state.modal = {
    kind: 'COUNTER_MANUAL',
    isColor: Boolean(isColor),
    value: isColor ? (state.colorCounterValue || '') : (state.counterValue || ''),
    hint
  };
  renderModal();
}

function openCropCounterModal() {
  const avrPhoto = state.pendingPhotos.find((p) => p.documentType === 'AVR');
  if (!avrPhoto) {
    showToast('Сначала приложите фото АВР', 'error');
    return;
  }
  const savedTpl = StorageService.loadAvrCropRoiTemplate();
  state.modal = {
    kind: 'COUNTER_CROP',
    photoUrl: avrPhoto.url,
    photoBlob: avrPhoto.blob,
    rect: savedTpl || { x: 0.48, y: 0.25, w: 0.44, h: 0.18 },
    rememberTemplate: true,
    recognizing: false
  };
  renderModal();
}

function openManualSerialModal() {
  state.modal = {
    kind: 'SERIAL_MANUAL',
    value: state.serialNumber || ''
  };
  renderModal();
}

async function openSerialCameraScanner() {
  state.modal = {
    kind: 'SERIAL_SCANNER',
    statusText: 'Наведите камеру на штрихкод или серийный номер (S/N)...',
    foundSerial: '',
    stream: null,
    ocrBusy: false
  };
  renderModal();

  if (!navigator.mediaDevices?.getUserMedia) {
    if (state.modal?.kind === 'SERIAL_SCANNER') {
      state.modal.statusText = 'Живая камера недоступна - введите S/N вручную';
      renderModal();
    }
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment', width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    });
    if (!state.modal || state.modal.kind !== 'SERIAL_SCANNER') {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    state.modal.stream = stream;
    const videoEl = document.getElementById('serial-scan-video');
    if (videoEl) {
      videoEl.srcObject = stream;
      await videoEl.play().catch(() => {});
    }

    const zxing = await getZxingBrowser();
    if (zxing && zxing.BrowserMultiFormatReader && videoEl) {
      const reader = new zxing.BrowserMultiFormatReader();
      state.modal.zxingControls = reader.decodeFromVideoElement(videoEl, (res) => {
        if (res && state.modal?.kind === 'SERIAL_SCANNER') {
          const text = String(res.getText() || '').trim();
          const parsed = extractSerialFromLines([], [text]);
          if (parsed?.serialNumber) {
            state.modal.foundSerial = parsed.serialNumber;
            state.modal.statusText = `Найден штрихкод: ${parsed.serialNumber}`;
            renderModal();
          }
        }
      });
    }
  } catch {
    if (state.modal?.kind === 'SERIAL_SCANNER') {
      state.modal.statusText = 'Нет доступа к камере. Введите S/N вручную.';
      renderModal();
    }
  }
}

function stopSerialScannerModal() {
  if (state.modal?.kind === 'SERIAL_SCANNER') {
    try { state.modal.zxingControls?.stop?.(); } catch {}
    state.modal.stream?.getTracks?.().forEach((t) => t.stop());
  }
  state.modal = null;
  renderModal();
}

async function captureFrameAndOcrSerial() {
  const m = state.modal;
  if (!m || m.kind !== 'SERIAL_SCANNER' || m.ocrBusy) return;
  const videoEl = document.getElementById('serial-scan-video');
  if (!videoEl || videoEl.videoWidth === 0) return;

  m.ocrBusy = true;
  m.statusText = 'Распознавание серийного номера...';
  renderModal();

  const c = document.createElement('canvas');
  c.width = videoEl.videoWidth;
  c.height = videoEl.videoHeight;
  c.getContext('2d').drawImage(videoEl, 0, 0);
  const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.9));
  const res = await runAvrOcrAnalysis(blob);
  m.ocrBusy = false;
  if (res.serial?.serialNumber) {
    m.foundSerial = res.serial.serialNumber;
    m.statusText = `Считан S/N: ${m.foundSerial}`;
  } else {
    m.statusText = 'S/N не распознан - приблизьте камеру или введите вручную';
  }
  renderModal();
}

async function openAttachmentPreview(att) {
  if (!att.isImage) {
    showToast(`Скачивание файла ${att.name}...`, 'info');
  }
  try {
    const blobUrl = await repo.fetchAttachmentBlobUrl(att.id);
    if (att.isImage) {
      state.modal = { kind: 'IMAGE_PREVIEW', title: att.name, url: blobUrl, ownedUrl: true };
      renderModal();
    } else {
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = att.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
    }
  } catch (err) {
    showToast(err.message || 'Не удалось открыть файл', 'error');
  }
}

function syncCustomFieldsStateFromDetail(detail) {
  const meta = detail?.customFieldsMeta;
  if (!meta) return;
  if (!state.partsEdited) {
    const parsed = parsePartRowsFromFields(meta);
    state.partItems = parsed;
    if (parsed.some((r) => r.partNumber || r.ut || r.quantity || isPartRowIncomplete(r))) {
      state.isPartsExpanded = true;
    }
  }
  const wField = meta.warehouseField;
  const rawSaved = wField ? (meta.initialFieldValues?.[wField.id] || '') : '';
  const wState = WarehouseSelectorLogic.resolveSelection({
    warehouseField: wField,
    currentRawValue: rawSaved,
    engineerDisplayName: repo.session?.displayName || '',
    otherWarehouse: state.otherWarehouse,
    previousSelection: state.selectedWarehouseOption,
    manualOverride: state.warehouseManualOverride
  });
  state.otherWarehouse = state.otherWarehouse || wState.shouldEnableOtherWarehouse;
  state.warehouseSelectionState = wState;
  state.selectedWarehouseOption = wState.selectedOption;
  state.warehouseAutoSelected = wState.autoSelected;
}

function isSkipTestAndCounter() {
  return Boolean(state.noAccess);
}

async function handleSaveTicket() {
  if (state.isSaving || !state.detail) return;
  const detail = state.detail;

  const readiness = TaskSaveValidator.evaluate({
    pendingPhotos: state.pendingPhotos,
    existingAttachments: detail.attachments,
    counterValue: state.counterValue,
    hasChanges: computeHasChanges(),
    skipTestListAndCounter: isSkipTestAndCounter(),
    requireRepaired: !Boolean(detail.isCurrentlyRepaired),
    isRepairedSelected: Boolean(state.markAsRepaired || detail.isCurrentlyRepaired),
    hasIncompletePartRows: hasIncompletePartRows(state.partItems)
  });

  if (!readiness.isReadyToSave) {
    const missing = readiness.missingItems();
    showToast(missing.length ? `Необходимо: ${missing.join(', ')}` : 'Нет изменений для сохранения', 'error');
    return;
  }

  if (state.markAsRepaired && detail.isCommentRequiredForRepaired && !state.commentText.trim()) {
    showToast(`Для статуса «${detail.repairedStatusName}» обязателен комментарий`, 'error');
    return;
  }

  state.isSaving = true;
  state.savingStage = 'Отправка в IntraService...';
  state.saveActionMessage = null;
  render();

  try {
    let newStatusId = state.markAsRepaired ? detail.repairedStatusId : null;
    if (state.markAsRepaired && newStatusId == null) {
      newStatusId = await repo.resolveRepairedStatusIdForSave(detail.id);
    }
    if (state.markAsRepaired && newStatusId == null) {
      throw new Error('В системе не найден статус «Починил»');
    }
    const cfPayload = buildCustomFieldsUpdatePayload({
      meta: detail.customFieldsMeta,
      partRows: state.partItems,
      warehouseOption: state.selectedWarehouseOption,
      includeWarehouse: Boolean(state.selectedWarehouseOption),
      counterValue: state.counterValue,
      colorCounterValue: state.colorCounterValue
    });
    const combinedUserComment = [
      state.commentText.trim(),
      ...cfPayload.fallbackCommentLines
    ].filter(Boolean).join('\n\n');

    const result = await repo.saveTicketChanges({
      detail,
      newStatusId,
      userComment: combinedUserComment,
      counterValue: state.counterValue,
      colorCounterValue: state.colorCounterValue,
      serialNumber: state.serialNumber,
      serialMatchNote: state.serialMatchNote,
      pendingPhotos: state.pendingPhotos,
      geoSnapshot: state.geoSnapshot,
      noAccess: state.noAccess,
      customFields: cfPayload.fieldValues,
      customFieldFallbackNames: cfPayload.comboNameFallbacks,
      numericCustomFieldKeys: cfPayload.numericFieldKeys,
      extraCustomFieldsCommentLines: cfPayload.humanFallbackLines
    });

    await refreshOutboxState();
    TelemetryClient.logEvent({
      eventType: result.deferred ? 'TICKET_DEFERRED' : 'TICKET_SAVE',
      login: repo.session?.login || '',
      fio: repo.session?.displayName || '',
      message: result.deferred ? `Сохранено в офлайн-очередь #${detail.id}` : `Сохранена заявка #${detail.id}`,
      details: { taskId: detail.id, newStatusId }
    });
    if (state.geoSnapshot?.latitude != null && state.geoSnapshot?.longitude != null) {
      TelemetryClient.recordGeo({
        login: repo.session?.login || '',
        fio: repo.session?.displayName || '',
        lat: state.geoSnapshot.latitude,
        lon: state.geoSnapshot.longitude,
        accuracy: state.geoSnapshot.accuracyMeters,
        address: state.geoSnapshot.addressText,
        eventType: 'TICKET_SAVE',
        ticketId: detail.id
      });
    }
    if (result.deferred) {
      showToast('Нет сети: отчёт сохранён в офлайн-очередь', 'info');
    } else {
      showToast('Изменения сохранены в IntraService', 'success');
    }

    revokePendingUrls();
    state.screen = 'LIST';
    if (result.movedToRepairedTab) {
      state.selectedTab = 'COMPLETED';
    }
    state.isSaving = false;
    state.savingStage = '';
    render();
    loadTickets(false);
  } catch (err) {
    state.isSaving = false;
    state.savingStage = '';
    state.saveActionMessage = err.message || 'Ошибка сохранения';
    TelemetryClient.logEvent({
      eventType: 'TICKET_SAVE_ERROR',
      level: 'error',
      login: repo.session?.login || '',
      fio: repo.session?.displayName || '',
      message: state.saveActionMessage,
      details: { taskId: detail.id, diagnostic: err.diagnostic || '' }
    });
    render();
    showToast(state.saveActionMessage, 'error');
  }
}

function computeHasChanges() {
  const hasPartRows = state.partItems.some(
    (r) => String(r?.partNumber || '').trim() || String(r?.ut || '').trim() || String(r?.quantity || '').trim()
  );
  return Boolean(
    state.pendingPhotos.length > 0 ||
    state.commentText.trim() ||
    state.markAsRepaired ||
    TaskSaveValidator.isValidCounter(state.counterValue) ||
    TaskSaveValidator.isValidCounter(state.colorCounterValue) ||
    state.serialNumber.trim() ||
    state.noAccess ||
    state.partsEdited ||
    hasPartRows ||
    state.warehouseManualOverride ||
    state.selectedWarehouseOption != null
  );
}

function updateSaveBtnReadiness() {
  const saveBtn = document.getElementById('save-ticket-btn');
  if (!saveBtn || !state.detail) return;
  const readiness = TaskSaveValidator.evaluate({
    pendingPhotos: state.pendingPhotos,
    existingAttachments: state.detail.attachments,
    counterValue: state.counterValue,
    hasChanges: computeHasChanges(),
    skipTestListAndCounter: isSkipTestAndCounter(),
    requireRepaired: !Boolean(state.detail.isCurrentlyRepaired),
    isRepairedSelected: Boolean(state.markAsRepaired || state.detail.isCurrentlyRepaired),
    hasIncompletePartRows: hasIncompletePartRows(state.partItems)
  });
  saveBtn.disabled = !readiness.isReadyToSave || state.isSaving;
  const partsPill = document.getElementById('parts-readiness-pill');
  if (partsPill) {
    partsPill.style.display = readiness.hasIncompletePartRows ? 'inline-flex' : 'none';
  }
}

// ---------- Renderers ----------

function renderLogin() {
  const showInstallHint = !isStandaloneMode() && isIosDevice();
  const geoBlocked = state.locationStatus !== 'READY';
  const bannerTitle = state.locationStatus === 'DENIED'
    ? 'Геолокация в браузере запрещена'
    : 'Требуется доступ к геолокации';
  const bannerBtn = state.locationStatus === 'DENIED' ? 'Разрешить геолокацию' : 'Включить геолокацию';

  return `
    <div class="wave-bg">
      ${loginWaveRibbonSvg()}
      <div class="login-wrap">
        <div class="login-hero">
          <img src="./icons/logo-mark.png" alt="IntraService Mobile" class="login-hero-logo">
          <h1 class="login-hero-title">IntraService Mobile</h1>
          <span class="pill-frosted">Мобильное рабочее место инженера</span>
        </div>

        <form class="login-card" id="login-form">
          <div class="card-header-row">
            <img src="./icons/logo-mark.png" alt="" style="width:28px;height:28px;border-radius:7px;">
            <div class="card-title" style="font-size:20px;font-weight:700;">Авторизация</div>
          </div>

          <div class="m3-field">
            <label class="m3-label" for="login-input">Логин или E-mail</label>
            <div class="m3-input-row">
              <span class="m3-ico">${svgIcon('person', 19)}</span>
              <input id="login-input" type="text" autocomplete="username" autocapitalize="none"
                value="${esc(state.loginInput)}">
            </div>
          </div>

          <div class="m3-field" style="margin-bottom:10px;">
            <label class="m3-label" for="password-input">Пароль</label>
            <div class="m3-input-row">
              <span class="m3-ico">${svgIcon('lock', 19)}</span>
              <input id="password-input" type="${state.showPassword ? 'text' : 'password'}" autocomplete="current-password"
                value="${esc(state.passwordInput)}">
              <button type="button" id="toggle-pw-btn" style="color:var(--text-secondary);padding:6px;" title="Показать пароль">
                ${svgIcon(state.showPassword ? 'eyeOff' : 'eye', 19)}
              </button>
            </div>
          </div>

          <div class="toggle-row">
            <span style="font-size:14px;color:var(--text-secondary);">Запомнить меня</span>
            <label class="switch">
              <input type="checkbox" id="remember-me-chk" ${state.rememberMe ? 'checked' : ''}>
              <span class="slider"></span>
            </label>
          </div>

          ${state.forcedLogoutMessage ? `
            <div class="banner banner-error" style="margin-bottom:10px;">
              <div style="display:flex;align-items:flex-start;gap:8px;">
                <span style="color:var(--red);margin-top:1px;">${svgIcon('errorOutline', 18)}</span>
                <span style="font-weight:600;">${esc(state.forcedLogoutMessage)}</span>
              </div>
            </div>
          ` : ''}

          ${geoBlocked ? `
            <div class="banner banner-warn" style="margin-bottom:10px;">
              <div style="display:flex;align-items:center;gap:8px;color:var(--text-primary);">
                <span style="color:var(--amber);">${svgIcon('locationOff', 18)}</span>
                <strong>${esc(bannerTitle)}</strong>
              </div>
              <span style="color:var(--text-secondary);">Авторизация заблокирована до подтверждения геолокации. Предоставьте доступ к местоположению, чтобы войти в приложение.</span>
              <button type="button" class="btn btn-outline-amber btn-sm btn-full" id="grant-geo-btn">
                ${svgIcon('myLocation', 16)} ${esc(bannerBtn)}
              </button>
            </div>
          ` : ''}

          ${state.loginError ? `
            <div class="banner banner-error" style="margin-bottom:10px;">
              <div style="display:flex;align-items:flex-start;gap:8px;">
                <span style="color:var(--red);margin-top:1px;">${svgIcon('errorOutline', 18)}</span>
                <span style="font-weight:500;">${esc(state.loginError)}</span>
              </div>
              ${state.loginDiagnostic ? `
                <div style="font-family:monospace;font-size:11px;opacity:0.85;word-break:break-all;background:rgba(15,23,42,0.05);padding:6px 8px;border-radius:6px;">
                  ${esc(state.loginDiagnostic)}
                </div>
              ` : ''}
              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                ${state.loginVpnHint ? `
                  <button type="button" class="btn btn-outline-red btn-sm btn-full" id="copy-vpn-host-login">
                    ${svgIcon('copy', 15)} Скопировать ${esc(SERVER_HOST_DISPLAY)} для VPN
                  </button>
                ` : ''}
                ${state.loginDiagnostic ? `
                  <button type="button" class="btn btn-outline-red btn-sm btn-full" id="copy-diag-login">
                    ${svgIcon('copy', 15)} Скопировать диагностику
                  </button>
                ` : ''}
              </div>
            </div>
          ` : ''}

          <button type="submit" class="btn btn-primary btn-lg btn-full" id="login-submit-btn"
            ${(geoBlocked || state.loginLoading) ? 'disabled' : ''}>
            ${state.loginLoading ? `${svgIcon('refresh', 18, 'spin-ico')} Подключение...` : 'Войти'}
          </button>
        </form>

        ${showInstallHint ? `
          <div class="install-ios-banner">
            <strong>Установка на iPhone как приложение:</strong><br>
            Нажмите в Safari кнопку <strong>«Поделиться»</strong> -> <strong>«На экран "Домой"»</strong>. Будет работать как нативное приложение без слётов каждые 7 дней.
          </div>
        ` : ''}

        <div class="footer-pills">
          <span class="pill-frosted">${svgIcon('https', 14)} ${esc(SERVER_HOST_DISPLAY)}</span>
          <span class="pill-frosted">Версия ${esc(APP_VERSION)}</span>
        </div>
      </div>
    </div>
  `;
}

function getFilteredTickets() {
  return computeUnifiedTicketBucketsAndSearch({
    buckets: state.buckets,
    selectedTab: state.selectedTab,
    searchQuery: state.searchQuery,
    searchScopedToTab: state.searchScopedToTab
  });
}

function renderSearchScopeHtml(activeTabMeta, selectedTabMatchCount, totalSearchMatches) {
  if (!state.searchQuery.trim()) return '';
  return `
    <div class="search-scope-bar">
      <span>${state.searchScopedToTab
        ? `Раздел «${esc(activeTabMeta.label)}»: найдено ${selectedTabMatchCount}`
        : `Поиск по всем разделам: найдено ${totalSearchMatches}`}</span>
      ${state.searchScopedToTab && totalSearchMatches > selectedTabMatchCount ? `
        <button type="button" class="search-scope-btn" id="search-show-all-btn">Показать все (${totalSearchMatches})</button>
      ` : ''}
    </div>
  `;
}

function renderListCardsHtml(visible) {
  if (state.listLoading && visible.length === 0) {
    return Array.from({ length: 5 }, () => `
      <div class="shimmer-card">
        <div style="display:flex;justify-content:space-between;">
          <div class="shimmer-line" style="width:28%;"></div>
          <div class="shimmer-line" style="width:26%;"></div>
        </div>
        <div class="shimmer-line" style="width:82%;height:18px;"></div>
        <div class="shimmer-line" style="width:60%;"></div>
      </div>
    `).join('');
  }
  if (visible.length === 0) {
    return `
      <div class="card" style="text-align:center;padding:34px 20px;display:flex;flex-direction:column;align-items:center;gap:10px;">
        <div style="width:58px;height:58px;border-radius:50%;background:var(--sky-tint);color:var(--brand-primary);display:flex;align-items:center;justify-content:center;">
          ${svgIcon('taskAlt', 30)}
        </div>
        <div style="font-size:17px;font-weight:700;color:var(--text-primary);">Заявок не найдено</div>
        <div style="font-size:13px;color:var(--text-secondary);">В выбранной вкладке нет активных заявок</div>
        <button type="button" class="btn btn-primary btn-sm" id="empty-refresh-btn">${svgIcon('refresh', 16)} Обновить</button>
      </div>
    `;
  }
  return visible.map((t) => {
    const queued = state.outboxByTaskId.get(t.id);
    const isCurRepaired = String(t.statusName || '').toLowerCase().includes('починил');
    const pillVar = statusPillVariant(t.statusName, t.isOverdue && !isCurRepaired);
    return `
      <button type="button" class="ticket-card ${t.isOverdue ? 'overdue' : ''}" data-task-id="${t.id}">
        <div class="ticket-top-row">
          <div class="ticket-id-group">
            <span class="ticket-id">#${t.id}</span>
            ${t.priorityName ? `
              <span style="display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--text-secondary);font-weight:600;">
                <span class="priority-dot ${priorityDotClass(t.priorityName)}"></span>
                ${esc(t.priorityName)}
              </span>
            ` : ''}
          </div>
          <span class="pill pill-${pillVar}">${esc(t.statusName)}</span>
        </div>

        <div class="ticket-title">${esc(t.name)}</div>
        ${t.descriptionPreview ? `<div class="ticket-desc">${esc(t.descriptionPreview)}</div>` : ''}

        <div class="ticket-meta-row">
          <div>
            ${t.serviceName ? `<div style="color:var(--brand-steel);font-weight:600;">${esc(t.serviceName)}</div>` : ''}
            ${t.creatorName ? `<div style="color:var(--text-tertiary);">Заявитель: ${esc(t.creatorName)}</div>` : ''}
          </div>
          <div class="badges-row">
            ${t.attachmentCount > 0 ? `<span class="pill pill-neutral" style="border-radius:8px;padding:3px 7px;">${svgIcon('paperclip', 13)} ${t.attachmentCount}</span>` : ''}
            ${queued ? `<span class="pill pill-amber" style="border-radius:8px;padding:3px 7px;">${svgIcon('cloudUpload', 13)} В очереди: ${esc(queued.recordedAtText)}</span>` : ''}
            ${t.hasHadRepairedStatus && !isCurRepaired ? `<span class="pill pill-emerald" style="border-radius:8px;padding:3px 7px;">${svgIcon('checkCircle', 13)} ${REPAIRED_STATUS_NAME}</span>` : ''}
          </div>
        </div>

        <div class="ticket-meta-row" style="border-top:1px solid var(--subtle-border);padding-top:6px;">
          <span style="display:inline-flex;align-items:center;gap:4px;color:${t.isOverdue ? 'var(--red)' : 'var(--text-tertiary)'};font-weight:${t.isOverdue ? '700' : '500'};">
            ${svgIcon('schedule', 13)}
            ${t.deadlineText ? (t.isOverdue ? `Просрочено (${esc(t.deadlineText)})` : `Срок: ${esc(t.deadlineText)}`) : 'Без срока'}
          </span>
          <span style="color:var(--text-tertiary);">${esc(t.changedText)}</span>
        </div>
      </button>
    `;
  }).join('');
}

function renderListBannersHtml() {
  return `
    ${state.notificationPermission !== 'granted' && state.notificationPermission !== 'unsupported' && !state.inAppAlertsEnabled ? `
      <div class="notif-perm-bar">
        <span style="display:inline-flex;align-items:center;gap:7px;">
          <span style="color:var(--amber);display:inline-flex;">${svgIcon('notificationsOff', 18)}</span>
          <span>${state.notificationPermission === 'denied' ? 'Уведомления заблокированы в браузере' : 'Уведомления о заявках и сроках отключены'}</span>
        </span>
        <button type="button" class="notif-perm-btn" id="enable-notif-btn">Включить</button>
      </div>
    ` : ''}
    ${state.outboxCount > 0 ? `
      <div class="banner banner-warn">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <span style="display:inline-flex;align-items:center;gap:7px;">
            <span style="color:var(--amber);">${svgIcon('cloudUpload', 18)}</span>
            <strong>Ожидают отправки в Интру: ${state.outboxCount}</strong>
          </span>
          <button type="button" class="btn btn-sm" style="color:var(--amber);font-weight:700;padding:4px 8px;" id="sync-outbox-btn" ${state.isSyncingOutbox ? 'disabled' : ''}>
            ${state.isSyncingOutbox ? 'Отправка...' : 'Отправить'}
          </button>
        </div>
      </div>
    ` : ''}
    ${state.listError ? `
      <div class="banner banner-error">
        <div style="display:flex;align-items:flex-start;gap:8px;">
          <span>${svgIcon('errorOutline', 18)}</span>
          <span>${esc(state.listError)}</span>
        </div>
        ${state.listDiagnostic ? `
          <div style="font-family:monospace;font-size:11px;opacity:0.85;word-break:break-all;background:rgba(15,23,42,0.05);padding:6px 8px;border-radius:6px;">
            ${esc(state.listDiagnostic)}
          </div>
        ` : ''}
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn btn-soft-danger btn-sm" id="retry-list-btn">Повторить</button>
          ${state.listVpnHint ? `
            <button type="button" class="btn btn-outline btn-sm" id="copy-vpn-host-list">
              ${svgIcon('copy', 15)} Скопировать ${esc(SERVER_HOST_DISPLAY)}
            </button>
          ` : ''}
          ${state.listDiagnostic ? `
            <button type="button" class="btn btn-outline btn-sm" id="copy-diag-list">
              ${svgIcon('copy', 15)} Скопировать диагностику
            </button>
          ` : ''}
        </div>
      </div>
    ` : ''}
  `;
}

function bindListDynamicActions() {
  document.getElementById('search-show-all-btn')?.addEventListener('click', () => {
    state.searchScopedToTab = false;
    if (!patchListUiInPlace()) render();
  });
  document.getElementById('enable-notif-btn')?.addEventListener('click', () => {
    requestNotificationPermissionSync(true);
  });
  document.getElementById('empty-refresh-btn')?.addEventListener('click', () => loadTickets(true));
  document.getElementById('retry-list-btn')?.addEventListener('click', () => loadTickets(true));
  document.getElementById('copy-vpn-host-list')?.addEventListener('click', copyDomainToClipboard);
  document.getElementById('copy-diag-list')?.addEventListener('click', () => copyDiagnosticToClipboard(state.listDiagnostic));
  document.getElementById('sync-outbox-btn')?.addEventListener('click', syncOutboxWithUi);
  document.querySelectorAll('#list-cards-slot [data-task-id]').forEach((card) => {
    card.addEventListener('click', () => {
      openTicketDetail(Number(card.dataset.taskId));
    });
  });
}

function patchListUiInPlace() {
  if (state.screen !== 'LIST') return false;
  const cardsSlot = document.getElementById('list-cards-slot');
  if (!cardsSlot) return false;
  const { tabCounts, totalSearchMatches, selectedTabMatchCount, visibleTickets: visible } = getFilteredTickets();
  const activeBusy = state.listLoading || state.listRefreshing || state.isSyncingOutbox;
  const activeTabMeta = TICKET_TABS.find((t) => t.key === state.selectedTab) || TICKET_TABS[0];

  document.querySelectorAll('[data-tab]').forEach((btn) => {
    const tKey = btn.dataset.tab;
    const tMeta = TICKET_TABS.find((t) => t.key === tKey);
    const active = state.selectedTab === tKey;
    btn.className = `tab-btn ${active && tMeta ? `active-${tMeta.tone}` : ''}`;
    const cntEl = btn.querySelector('[data-tab-count]');
    if (cntEl) cntEl.textContent = String(tabCounts[tKey] ?? 0);
  });

  const clearSlot = document.getElementById('clear-search-slot');
  if (clearSlot) {
    const hasQ = Boolean(state.searchQuery);
    const hasBtn = Boolean(clearSlot.querySelector('#clear-search-btn'));
    if (hasQ && !hasBtn) {
      clearSlot.innerHTML = `<button type="button" id="clear-search-btn" style="color:var(--text-secondary);padding:4px;" title="Очистить">${svgIcon('close', 16)}</button>`;
      document.getElementById('clear-search-btn')?.addEventListener('click', () => {
        state.searchQuery = '';
        state.searchScopedToTab = false;
        const inp = document.getElementById('search-input');
        if (inp) inp.value = '';
        if (!patchListUiInPlace()) render();
        inp?.focus();
      });
    } else if (!hasQ && hasBtn) {
      clearSlot.innerHTML = '';
    }
  }

  const scopeSlot = document.getElementById('search-scope-slot');
  if (scopeSlot) {
    scopeSlot.innerHTML = renderSearchScopeHtml(activeTabMeta, selectedTabMatchCount, totalSearchMatches);
  }

  const refreshMetaEl = document.getElementById('refresh-meta-status');
  if (refreshMetaEl) {
    refreshMetaEl.textContent = state.listRefreshing ? 'Синхронизация...' : (state.lastUpdatedTime ? `Обновлено: ${state.lastUpdatedTime}` : 'Загрузка...');
  }

  const progressSlot = document.getElementById('list-progress-slot');
  if (progressSlot) {
    progressSlot.innerHTML = activeBusy ? '<div class="progress-line"><div class="progress-line-bar"></div></div>' : '';
  }

  const bannersSlot = document.getElementById('list-banners-slot');
  if (bannersSlot) {
    bannersSlot.innerHTML = renderListBannersHtml();
  }

  cardsSlot.innerHTML = renderListCardsHtml(visible);
  bindListDynamicActions();
  return true;
}

function renderList() {
  const user = repo.session;
  const { tabCounts, totalSearchMatches, selectedTabMatchCount, visibleTickets: visible } = getFilteredTickets();
  const activeBusy = state.listLoading || state.listRefreshing || state.isSyncingOutbox;
  const activeTabMeta = TICKET_TABS.find((t) => t.key === state.selectedTab) || TICKET_TABS[0];

  return `
    <header class="intra-header">
      ${headerWaveRibbonSvg()}
      <div class="header-row">
        <div class="header-left">
          <div class="avatar-circle">
            ${esc(initialsOf(user.displayName))}
            <span class="avatar-dot"></span>
          </div>
          <div class="header-title-wrap">
            <div class="header-title">${esc(user.displayName)}</div>
            <div class="header-subtitle">${esc(user.position || user.login)}</div>
            <div>
              <span class="gps-header-pill ${state.locationStatus === 'READY' ? '' : 'warn'}">
                ${svgIcon('location', 11)} GPS
              </span>
            </div>
          </div>
        </div>
        <div class="header-actions">
          <button type="button" class="icon-btn-header" id="list-refresh-btn" title="Обновить">
            ${svgIcon('refresh', 20)}
          </button>
          <button type="button" class="icon-btn-header" id="logout-btn" title="Выйти">
            ${svgIcon('logout', 20)}
          </button>
        </div>
      </div>
    </header>

    <section class="controls-panel">
      <div class="controls-inner">
        <div class="input-box">
          <span class="input-ico">${svgIcon('search', 18)}</span>
          <input id="search-input" type="text" placeholder="Поиск по всем разделам..." value="${esc(state.searchQuery)}">
          <span id="clear-search-slot">${state.searchQuery ? `
            <button type="button" id="clear-search-btn" style="color:var(--text-secondary);padding:4px;" title="Очистить">
              ${svgIcon('close', 16)}
            </button>
          ` : ''}</span>
        </div>

        <div class="tabs-grid-6" role="tablist" aria-label="Разделы заявок">
          ${TICKET_TABS.map((t) => {
            const active = state.selectedTab === t.key;
            const activeCls = active ? `active-${t.tone}` : '';
            const countVal = tabCounts[t.key] ?? 0;
            return `
              <button type="button" class="tab-btn ${activeCls}" data-tab="${t.key}">
                <span class="tab-btn-label">${esc(t.label)}</span>
                <span class="tab-count" data-tab-count="${t.key}">${countVal}</span>
              </button>
            `;
          }).join('')}
        </div>

        <div id="search-scope-slot">${renderSearchScopeHtml(activeTabMeta, selectedTabMatchCount, totalSearchMatches)}</div>

        <div class="refresh-meta">
          <span style="display:inline-flex;align-items:center;"><span class="live-dot"></span>Автообновление: 1 мин</span>
          <span id="refresh-meta-status">${state.listRefreshing ? 'Синхронизация...' : (state.lastUpdatedTime ? `Обновлено: ${esc(state.lastUpdatedTime)}` : 'Загрузка...')}</span>
        </div>
      </div>
    </section>

    <div id="list-progress-slot">${activeBusy ? '<div class="progress-line"><div class="progress-line-bar"></div></div>' : ''}</div>

    <main class="page-list">
      <div id="list-banners-slot" style="display:flex;flex-direction:column;gap:10px;">${renderListBannersHtml()}</div>
      <div id="list-cards-slot" style="display:flex;flex-direction:column;gap:10px;">${renderListCardsHtml(visible)}</div>
    </main>
  `;
}

function renderPhotoCategoryBlock(docKey, d) {
  const meta = PHOTO_DOC_TYPES[docKey];
  const isReqEffective = docKey === 'TEST_LIST' && isSkipTestAndCounter() ? false : meta.isRequired;
  const pendingOfType = state.pendingPhotos.filter((p) => p.documentType === docKey);
  const serverOfType = d.attachments.filter((a) => PhotoDocumentTypeLock.detectTypeFromFileName(a.name) === docKey);
  const hasAny = pendingOfType.length > 0 || serverOfType.length > 0;
  const boxClass = hasAny ? 'has-files' : (isReqEffective ? 'missing-required' : '');
  const captureBtnClass = docKey === 'TEST_LIST' ? 'btn-emerald' : 'btn-primary';

  let extrasHtml = '';
  if (docKey === 'AVR') {
    const hasCounter = TaskSaveValidator.isValidCounter(state.counterValue);
    const hasSerial = Boolean(state.serialNumber.trim());
    const serialMismatch = hasSerial && state.serialMatchesTicket === false;
    const serialBannerClass = serialMismatch ? 'error' : (hasSerial ? 'ok' : 'warn');
    const expectedSn = extractExpectedSerialFromTicket(d.name, d.description);
    const serialSub = hasSerial
      ? (state.serialMatchesTicket === true
        ? 'Совпадает с заявкой'
        : serialMismatch
          ? (state.serialMatchNote || 'Не совпадает с заявкой')
          : state.serialSourceLabel === 'MANUAL'
            ? 'Указано инженером вручную'
            : state.serialSourceLabel === 'AUTO_AVR'
              ? 'Автоматически распознан на фото документа'
              : 'Считан с шильдика / штрихкода')
      : (expectedSn ? `В заявке указан S/N: ${expectedSn}` : 'Определится после фото АВР или нажмите для ввода');

    const hasColorCounter = TaskSaveValidator.isValidCounter(state.colorCounterValue);
    extrasHtml = `
      <div class="avr-metric-banner ${hasCounter ? 'ok' : 'warn'}" id="avr-counter-banner" role="button" tabindex="0">
        <div class="avr-metric-top">
          <div>
            <span class="avr-metric-label">${state.showColorCounter ? 'Чёрно-белый счётчик' : 'Счётчик копий'}</span>
            <div class="avr-metric-value">${hasCounter ? esc(groupThousands(state.counterValue)) : 'Не указан'}</div>
            <div class="avr-metric-sub">
              ${hasCounter
                ? (state.counterSourceLabel === 'AUTO' ? 'Автоматически распознан на фото АВР' : 'Указано инженером вручную')
                : 'Определится после фото АВР или нажмите для ввода'}
            </div>
          </div>
          <div class="avr-metric-actions">
            <button type="button" class="avr-metric-pill-btn" id="avr-counter-edit-btn" style="color:${hasCounter ? 'var(--emerald-deep)' : 'var(--amber)'};">
              ${svgIcon('edit', 14)} ${hasCounter ? 'Изменить' : 'Ввести'}
            </button>
            ${pendingOfType.length > 0 ? `<button type="button" class="avr-metric-pill-btn region" id="avr-crop-btn">${svgIcon('crop', 14)} Область</button>` : ''}
          </div>
        </div>
      </div>

      ${state.showColorCounter ? `
        <div class="avr-metric-banner ${hasColorCounter ? 'ok' : ''}" id="avr-color-counter-banner" role="button" tabindex="0"
          style="${hasColorCounter ? '' : 'border-color:rgba(30,126,200,0.35);'}">
          <div class="avr-metric-top">
            <div>
              <span class="avr-metric-label" style="${hasColorCounter ? '' : 'color:var(--brand-primary);'}">Цветной счётчик</span>
              <div class="avr-metric-value" style="${hasColorCounter ? '' : 'color:var(--brand-primary);font-size:17px;'}">${hasColorCounter ? esc(groupThousands(state.colorCounterValue)) : 'Не указан'}</div>
              <div class="avr-metric-sub">
                ${hasColorCounter ? 'Для цветного аппарата' : 'Нажмите для ввода цветного счётчика'}
              </div>
            </div>
            <div class="avr-metric-actions">
              <button type="button" class="avr-metric-pill-btn" id="avr-color-edit-btn" style="color:${hasColorCounter ? 'var(--emerald-deep)' : 'var(--brand-primary)'};">
                ${svgIcon('edit', 14)} ${hasColorCounter ? 'Изменить' : 'Ввести'}
              </button>
              <button type="button" class="avr-metric-pill-btn" id="avr-color-remove-btn" style="background:var(--red-tint);color:var(--red);">
                ${svgIcon('close', 14)} Убрать
              </button>
            </div>
          </div>
        </div>
      ` : `
        <button type="button" class="btn btn-outline btn-sm btn-full" id="add-color-counter-btn" style="border-radius:12px;">
          + Добавить цветной счётчик
        </button>
      `}

      <div class="avr-metric-banner ${serialBannerClass}" id="avr-serial-banner" role="button" tabindex="0">
        <div class="avr-metric-top">
          <div>
            <span class="avr-metric-label">Серийный номер (S/N)</span>
            <div class="avr-metric-value">${hasSerial ? esc(state.serialNumber) : 'Не указан'}</div>
            <div class="avr-metric-sub">${esc(serialSub)}</div>
          </div>
          <div class="avr-metric-actions">
            <button type="button" class="avr-metric-pill-btn" id="serial-edit-btn"
              style="color:${serialMismatch ? 'var(--red)' : (hasSerial ? 'var(--emerald-deep)' : 'var(--amber)')};">
              ${svgIcon('edit', 14)} ${hasSerial ? 'Изменить' : 'Ввести'}
            </button>
            <button type="button" class="avr-metric-pill-btn region" id="serial-scan-btn">${svgIcon('qrScanner', 14)} Сканер</button>
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div class="doc-category-box ${boxClass}">
      <div class="doc-cat-header">
        <div>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <strong style="font-size:15px;">${esc(meta.shortTitle)}</strong>
            ${hasAny
              ? `<span class="pill pill-emerald" style="border-radius:8px;padding:2px 8px;font-size:11px;">Приложено: ${pendingOfType.length + serverOfType.length}</span>`
              : (isReqEffective
                ? '<span class="pill pill-amber" style="border-radius:8px;padding:2px 8px;font-size:11px;">Обязательно</span>'
                : '<span class="pill pill-neutral" style="border-radius:8px;padding:2px 8px;font-size:11px;">Необязательно</span>')}
          </div>
          <div style="font-size:12px;color:var(--text-secondary);margin-top:2px;">${esc(meta.fullTitle)}</div>
        </div>
        ${d.canAttachFiles ? `
          <button type="button" class="btn ${captureBtnClass} btn-sm" data-capture-type="${docKey}">
            ${svgIcon('camera', 16)} ${esc(meta.captureButtonLabel)}
          </button>
        ` : ''}
      </div>

      ${pendingOfType.length > 0 ? `
        <div class="photo-thumbs-row">
          ${pendingOfType.map((p) => {
            const canChange = PhotoDocumentTypeLock.canChangeType(p.createdAtEpochMs);
            return `
              <div class="photo-thumb-card">
                <div class="photo-thumb-wrap" data-preview-pending="${p.id}">
                  <img src="${esc(p.url)}" alt="${esc(p.nameWithoutExt)}">
                  <span class="thumb-size-badge">${svgIcon('autoFix', 11)} ${formatKb(p.sizeBytes)}</span>
                  <button type="button" class="thumb-del-btn" data-remove-pending="${p.id}" title="Удалить">${svgIcon('close', 13)}</button>
                </div>
                ${canChange
                  ? `<button type="button" class="btn btn-soft btn-sm" style="font-size:11px;min-height:28px;padding:3px 6px;border-radius:9px;" data-cycle-type="${p.id}">
                       ${svgIcon('swapHoriz', 12)} <span>Сменить (${PhotoDocumentTypeLock.formatRemainingMmSs(p.createdAtEpochMs)})</span>
                     </button>`
                  : `<span class="pill pill-neutral" style="justify-content:center;font-size:11px;border-radius:9px;">${svgIcon('lock', 11)} Зафиксировано</span>`}
              </div>
            `;
          }).join('')}
        </div>
      ` : (serverOfType.length === 0 ? `
        <div style="font-size:12px;color:var(--text-tertiary);">
          ${isReqEffective
            ? 'Пока нет фото. Необходимо приложить для сохранения заявки.'
            : 'Пока нет фото (прикладывается при необходимости).'}
        </div>
      ` : '')}

      ${serverOfType.length > 0 ? `
        <div class="server-atts-row">
          ${serverOfType.map((a) => {
            const thumb = serverImageThumbCache.get(a.id);
            const hasUrl = thumb && thumb !== 'LOADING' && thumb !== 'ERR';
            return `
              <button type="button" class="server-att-card" data-open-att="${esc(a.id)}">
                <div class="server-att-thumb">
                  ${hasUrl
                    ? `<img src="${esc(thumb)}" alt="${esc(a.name)}" style="width:100%;height:100%;object-fit:cover;">`
                    : svgIcon(a.isImage ? 'gallery' : 'description', 22)}
                </div>
                <span class="server-att-name">${esc(a.name)}</span>
              </button>
            `;
          }).join('')}
        </div>
      ` : ''}

      ${extrasHtml}
    </div>
  `;
}

function renderDetail() {
  const d = state.detail;
  const queued = state.outboxByTaskId.get(state.currentTaskId);

  return `
    <header class="intra-header">
      ${headerWaveRibbonSvg()}
      <div class="header-row">
        <div class="header-left">
          <button type="button" class="icon-btn-plain" id="detail-back-btn" title="Назад">
            ${svgIcon('arrowBack', 22)}
          </button>
          <div class="header-title-wrap">
            <div class="header-title">Заявка #${esc(state.currentTaskId)}</div>
            <div class="header-subtitle">${esc(d?.statusName || 'Загрузка...')}</div>
          </div>
        </div>
        <div class="header-actions">
          <button type="button" class="icon-btn-plain" id="detail-refresh-btn" title="Обновить">
            ${svgIcon('refresh', 22)}
          </button>
        </div>
      </div>
    </header>

    ${state.detailLoading ? `
      <div class="detail-scroll"><div class="card" style="text-align:center;padding:28px;">Загрузка данных заявки...</div></div>
    ` : state.detailError ? `
      <div class="detail-scroll">
        <div class="banner banner-error">
          <div>${esc(state.detailError)}</div>
          <div><button type="button" class="btn btn-soft-danger btn-sm" id="detail-retry-btn">Повторить</button></div>
        </div>
      </div>
    ` : renderDetailBody(d, queued)}
  `;
}

function renderDetailBody(d, queued) {
  const skipTestAndCounter = Boolean(state.noAccess);
  const readiness = TaskSaveValidator.evaluate({
    pendingPhotos: state.pendingPhotos,
    existingAttachments: d.attachments,
    counterValue: state.counterValue,
    hasChanges: computeHasChanges(),
    skipTestListAndCounter: skipTestAndCounter,
    requireRepaired: !Boolean(d.isCurrentlyRepaired),
    isRepairedSelected: Boolean(state.markAsRepaired || d.isCurrentlyRepaired),
    hasIncompletePartRows: hasIncompletePartRows(state.partItems)
  });
  const otherAtts = d.attachments.filter((a) => !PhotoDocumentTypeLock.detectTypeFromFileName(a.name));
  const geo = state.geoSnapshot;
  const detailPillVar = statusPillVariant(d.statusName, d.isOverdue && !d.isCurrentlyRepaired);
  const shownHistory = state.historyShowAll ? d.history : d.history.slice(0, 25);

  return `
    <main class="detail-scroll">
      ${queued ? `
        <div class="banner banner-warn">
          <strong>В очереди отложенной отправки (${esc(queued.recordedAtText)})</strong>
          <span>Попыток: ${queued.attemptCount || 1}. ${esc(queued.lastError || '')}</span>
          <div style="display:flex;gap:8px;">
            <button type="button" class="btn btn-amber btn-sm" id="detail-sync-now-btn">Отправить сейчас</button>
            <button type="button" class="btn btn-outline-neutral btn-sm" id="detail-cancel-outbox-btn">Отменить</button>
          </div>
        </div>
      ` : ''}

      <!-- 1. TicketInfoCard (collapsible, expanded by default) -->
      <section class="card ${d.isOverdue ? 'card-overdue' : ''}">
        <button type="button" class="collapse-header" id="toggle-info-btn">
          <span class="card-title-row">
            <span class="section-ico">${svgIcon('info', 20)}</span>
            <span class="card-title">${state.isInfoExpanded ? 'Информация о заявке' : esc(d.name)}</span>
          </span>
          <span class="collapse-chevron">${svgIcon(state.isInfoExpanded ? 'chevronUp' : 'chevronDown', 22)}</span>
        </button>

        ${state.isInfoExpanded ? `
          <div class="card-collapse-body">
            <div class="badges-row" style="justify-content:space-between;">
              <span class="pill pill-${detailPillVar}">${esc(d.statusName)}</span>
              ${d.priorityName ? `<span style="font-size:12px;font-weight:600;color:var(--text-secondary);">${esc(d.priorityName)}</span>` : ''}
            </div>
            <div style="font-size:18px;font-weight:700;color:var(--text-primary);">${esc(d.name)}</div>
            <div style="font-size:14px;color:var(--text-secondary);white-space:pre-line;">${esc(d.description || 'Описание не указано')}</div>

            <div class="kv-table">
              <div class="kv-row"><span class="kv-key">Сервис</span><span class="kv-val">${esc(d.serviceName || 'Не указан')}</span></div>
              ${d.categories ? `<div class="kv-row"><span class="kv-key">Категория</span><span class="kv-val">${esc(d.categories)}</span></div>` : ''}
              <div class="kv-row"><span class="kv-key">Заявитель</span><span class="kv-val">${esc(d.creatorName)}</span></div>
              ${d.addressText ? `
                <div class="kv-row">
                  <span class="kv-key">Адрес</span>
                  <div style="flex:1;display:flex;flex-direction:column;gap:6px;">
                    <span style="font-weight:600;">${esc(d.addressText)}</span>
                    <div>
                      <a class="btn btn-outline btn-sm" style="text-decoration:none;min-height:32px;padding:4px 10px;font-size:12px;"
                        href="https://maps.google.com/?q=${encodeURIComponent(d.addressText)}" target="_blank" rel="noopener">
                        ${svgIcon('map', 14)} На карте
                      </a>
                    </div>
                  </div>
                </div>
              ` : ''}
              ${d.creatorPhone ? `
                <div class="kv-row">
                  <span class="kv-key">Телефон</span>
                  <span class="kv-val">
                    <a href="tel:${esc(d.creatorPhone)}" style="color:var(--brand-primary);font-weight:600;text-decoration:none;display:inline-flex;align-items:center;gap:5px;">
                      ${svgIcon('phone', 15)} ${esc(d.creatorPhone)}
                    </a>
                  </span>
                </div>
              ` : ''}
              ${d.createdText ? `<div class="kv-row"><span class="kv-key">Создана</span><span class="kv-val">${esc(d.createdText)}</span></div>` : ''}
              ${d.changedText ? `<div class="kv-row"><span class="kv-key">Изменена</span><span class="kv-val">${esc(d.changedText)}</span></div>` : ''}
              ${d.deadlineText ? `<div class="kv-row"><span class="kv-key">Срок</span><span class="kv-val" style="color:${d.isOverdue ? 'var(--red)' : 'inherit'};font-weight:${d.isOverdue ? '700' : '500'};">${esc(d.deadlineText)}</span></div>` : ''}
              ${d.executors ? `<div class="kv-row"><span class="kv-key">Исполнители</span><span class="kv-val">${esc(d.executors)}</span></div>` : ''}
            </div>
          </div>
        ` : ''}
      </section>

      <!-- 2. QuickRepairedStatusCard (collapsible, expanded by default) -->
      <section class="card">
        <button type="button" class="collapse-header" id="toggle-status-btn">
          <span class="card-title-row">
            <span class="section-ico">${svgIcon('build', 20)}</span>
            <span class="card-title">Выполнение и статус</span>
          </span>
          <span class="collapse-chevron">${svgIcon(state.isStatusExpanded ? 'chevronUp' : 'chevronDown', 22)}</span>
        </button>

        ${state.isStatusExpanded ? `
          <div class="card-collapse-body">
            ${d.isCurrentlyRepaired ? `
              <div class="banner banner-emerald" style="flex-direction:row;align-items:center;">
                ${svgIcon('checkCircle', 20)}
                <strong>Статус «${esc(d.statusName || d.repairedStatusName)}» уже установлен</strong>
              </div>
            ` : d.canSetRepaired ? `
              <button type="button" id="toggle-repaired-btn" class="repaired-toggle-card ${state.markAsRepaired ? 'checked' : 'unchecked'}">
                <div>
                  <div style="font-weight:700;font-size:15px;">
                    ${state.markAsRepaired ? `Выбран статус: ${esc(d.repairedStatusName)}` : `Поставить статус «${esc(d.repairedStatusName)}»`}
                  </div>
                  <div style="font-size:12px;opacity:0.88;margin-top:2px;">
                    ${state.markAsRepaired ? 'После сохранения заявка перейдёт на вкладку «Выполнено»' : 'Нажмите, чтобы отметить работу выполненной'}
                  </div>
                </div>
                ${state.markAsRepaired ? svgIcon('checkCircle', 26) : ''}
              </button>
            ` : d.repairedUnavailableReason ? `
              <div class="banner banner-warn">
                <strong style="color:var(--amber);">${esc(d.repairedUnavailableReason)}</strong>
                ${d.availableTransitions?.length > 0 ? `
                  <span style="color:var(--text-secondary);">Переведите заявку в «В работе» или «Направлен СИ», чтобы открыть статус «Починил»:</span>
                  <div class="badges-row">
                    ${d.availableTransitions.map((st) => {
                      const isPref = isDirectRepairedEligibleStatus(st.Name);
                      return `
                        <button type="button" class="btn btn-sm ${isPref ? 'btn-soft' : 'btn-outline'}"
                          style="border:1px solid var(--brand-primary);font-weight:${isPref ? '700' : '600'};"
                          data-transition-id="${st.Id}" data-transition-name="${esc(st.Name)}" ${state.isTransitioningStatus ? 'disabled' : ''}>
                          ${state.isTransitioningStatus ? 'Перевод...' : `Перевести в «${esc(st.Name)}»`}
                        </button>
                      `;
                    }).join('')}
                  </div>
                ` : ''}
              </div>
            ` : ''}

            ${d.canComment ? `
              <div class="m3-field" style="margin-top:4px;margin-bottom:0;">
                <label class="m3-label" for="comment-textarea">
                  ${state.markAsRepaired && d.isCommentRequiredForRepaired ? 'Комментарий (обязательно)' : 'Комментарий к заявке (необязательно)'}
                </label>
                <div class="m3-textarea-wrap">
                  <textarea id="comment-textarea">${esc(state.commentText)}</textarea>
                </div>
              </div>
            ` : ''}
          </div>
        ` : ''}
      </section>

      <!-- 2b. Warehouse & Parts Custom Fields -->
      ${d.customFieldsMeta?.warehouseField ? (() => {
        const wField = d.customFieldsMeta.warehouseField;
        const wState = state.warehouseSelectionState || WarehouseSelectorLogic.resolveSelection({
          warehouseField: wField,
          currentRawValue: d.customFieldsMeta.initialFieldValues?.[wField.id] || '',
          engineerDisplayName: repo.session?.displayName || '',
          otherWarehouse: state.otherWarehouse,
          previousSelection: state.selectedWarehouseOption,
          manualOverride: state.warehouseManualOverride
        });
        const sel = state.selectedWarehouseOption;
        const hint = state.otherWarehouse
          ? `Показаны все склады в Интре (${wState.visibleOptions.length})`
          : (state.warehouseAutoSelected
            ? 'Подобран автоматически для инженера'
            : (wState.usingGeneralFallback
              ? `Общие склады без привязки к ФИО (${wState.visibleOptions.length})`
              : `Доступно складов: ${wState.visibleOptions.length}`));
        return `
          <section class="card">
            <button type="button" class="collapse-header" id="toggle-warehouse-btn">
              <span class="card-title-row">
                <span class="section-ico">${svgIcon('swapHoriz', 20)}</span>
                <span class="card-title">Склад (${esc(wField.name || 'Инженер ОТС')})</span>
              </span>
              <span style="display:inline-flex;align-items:center;gap:6px;">
                <span class="pill ${sel ? 'pill-emerald' : 'pill-neutral'}" style="border-radius:8px;padding:2px 8px;font-size:11px;">
                  ${sel ? (state.warehouseAutoSelected ? 'Авто' : 'Выбран') : 'Не выбран'}
                </span>
                <span class="collapse-chevron">${svgIcon(state.isWarehouseExpanded ? 'chevronUp' : 'chevronDown', 22)}</span>
              </span>
            </button>
            ${state.isWarehouseExpanded ? `
              <div class="card-collapse-body">
                <button type="button" class="warehouse-trigger ${sel ? 'selected' : ''}" id="open-warehouse-picker-btn" ${state.isSaving ? 'disabled' : ''}>
                  <div style="flex:1;min-width:0;text-align:left;">
                    <div class="warehouse-trigger-title ${sel ? 'has-val' : ''}">${esc(sel ? sel.name : 'Выберите склад из списка...')}</div>
                    <div class="warehouse-trigger-sub">${esc(hint)}</div>
                  </div>
                  <span style="color:var(--text-secondary);">${svgIcon('chevronDown', 20)}</span>
                </button>
                <label class="no-access-row ${state.otherWarehouse ? 'checked' : ''}" for="other-warehouse-checkbox">
                  <input type="checkbox" id="other-warehouse-checkbox" ${state.otherWarehouse ? 'checked' : ''} ${state.isSaving ? 'disabled' : ''}>
                  <div style="flex:1;min-width:0;">
                    <div style="font-size:13.5px;font-weight:700;color:var(--text-primary);">Другой склад</div>
                    <div style="font-size:11.5px;color:var(--text-secondary);">Разблокировать выбор из всех складов IntraService</div>
                  </div>
                </label>
              </div>
            ` : ''}
          </section>
        `;
      })() : ''}

      <section class="card">
        ${(() => {
          const filledRows = state.partItems.filter((r) => r.partNumber?.trim() || r.ut?.trim() || r.quantity?.trim()).length;
          return `
            <button type="button" class="collapse-header" id="toggle-parts-btn">
              <span class="card-title-row">
                <span class="section-ico">${svgIcon('description', 20)}</span>
                <span class="card-title">Товары заявки</span>
              </span>
              <span style="display:inline-flex;align-items:center;gap:6px;">
                <span class="pill ${filledRows > 0 ? 'pill-emerald' : 'pill-neutral'}" style="border-radius:8px;padding:2px 8px;font-size:11px;">
                  ${filledRows > 0 ? `Строк: ${filledRows}` : 'Добавить'}
                </span>
                <span class="collapse-chevron">${svgIcon(state.isPartsExpanded ? 'chevronUp' : 'chevronDown', 22)}</span>
              </span>
            </button>
            ${state.isPartsExpanded ? `
              <div class="card-collapse-body">
                ${state.partItems.map((row, idx) => {
                  const rowIncomp = isPartRowIncomplete(row);
                  const partErr = rowIncomp && !String(row?.partNumber || '').trim();
                  const utErr = rowIncomp && !String(row?.ut || '').trim();
                  const qtyErr = rowIncomp && !isPartRowQuantityPositive(row);
                  return `
                  <div class="parts-row-card ${rowIncomp ? 'error' : ''}" data-part-idx="${idx}">
                    <div class="parts-row-head">
                      <span style="${rowIncomp ? 'color:var(--red);' : ''}">Позиция ${idx + 1}</span>
                      <button type="button" class="parts-del-btn" data-remove-part="${idx}" ${state.isSaving ? 'disabled' : ''}>Удалить</button>
                    </div>
                    <input type="text" class="parts-input ${partErr ? 'error' : ''}" data-part-field="partNumber" data-part-idx="${idx}"
                      placeholder="Парт-номер (артикул)" value="${esc(row.partNumber || '')}" ${state.isSaving ? 'disabled' : ''}>
                    <div class="parts-row-grid">
                      <input type="text" class="parts-input ${utErr ? 'error' : ''}" data-part-field="ut" data-part-idx="${idx}"
                        placeholder="УТ" value="${esc(row.ut || '')}" ${state.isSaving ? 'disabled' : ''}>
                      <input type="text" inputmode="numeric" class="parts-input ${qtyErr ? 'error' : ''}" data-part-field="quantity" data-part-idx="${idx}"
                        placeholder="Количество" value="${esc(row.quantity || '')}" ${state.isSaving ? 'disabled' : ''}>
                    </div>
                    <div class="parts-row-error" style="display:${rowIncomp ? 'block' : 'none'};">Заполните все 3 поля: Парт-номер (артикул), УТ и Количество (&gt; 0)</div>
                  </div>
                `;
                }).join('')}
                <button type="button" class="btn btn-outline btn-full btn-sm" id="add-part-row-btn" ${state.isSaving ? 'disabled' : ''}>
                  + Добавить строку
                </button>
              </div>
            ` : ''}
          `;
        })()}
      </section>

      <!-- 3. AttachmentsCard (collapsible, expanded by default) -->
      <section class="card">
        <button type="button" class="collapse-header" id="toggle-docs-btn">
          <span class="card-title-row">
            <span class="section-ico">${svgIcon('attachFile', 20)}</span>
            <span class="card-title">Документы и фотоотчёт</span>
          </span>
          <span style="display:inline-flex;align-items:center;gap:6px;">
            <span style="font-size:12px;color:var(--text-tertiary);font-weight:600;">${state.pendingPhotos.length + d.attachments.length}</span>
            <span class="collapse-chevron">${svgIcon(state.isDocsExpanded ? 'chevronUp' : 'chevronDown', 22)}</span>
          </span>
        </button>

        ${state.isDocsExpanded ? `
          <div class="card-collapse-body">
            <label class="no-access-row ${state.noAccess ? 'checked' : ''}" for="no-access-checkbox">
              <input type="checkbox" id="no-access-checkbox" ${state.noAccess ? 'checked' : ''} ${state.isSaving ? 'disabled' : ''}>
              <div style="flex:1;min-width:0;">
                <div style="font-size:13.5px;font-weight:700;color:var(--text-primary);">Нет доступа</div>
                <div style="font-size:11.5px;color:var(--text-secondary);">Тест-лист и счётчик не обязательны (остаётся только АВР)</div>
              </div>
            </label>

            ${d.canAttachFiles ? `
              <div class="doc-buttons-grid">
                <button type="button" class="btn btn-primary" id="take-photo-btn">${svgIcon('camera', 18)} Сделать фото</button>
                <button type="button" class="btn btn-outline" id="pick-gallery-btn">${svgIcon('gallery', 18)} Галерея</button>
              </div>
            ` : ''}

            ${renderPhotoCategoryBlock('AVR', d)}
            ${renderPhotoCategoryBlock('TEST_LIST', d)}
            ${renderPhotoCategoryBlock('CONFIG_LIST', d)}

            ${otherAtts.length > 0 ? `
              <div>
                <div style="font-size:13px;font-weight:700;margin-bottom:6px;">Прочие вложения в заявке (${otherAtts.length})</div>
                <div class="server-atts-row">
                  ${otherAtts.map((a) => {
                    const thumb = serverImageThumbCache.get(a.id);
                    const hasUrl = thumb && thumb !== 'LOADING' && thumb !== 'ERR';
                    return `
                      <button type="button" class="server-att-card" data-open-att="${esc(a.id)}">
                        <div class="server-att-thumb">
                          ${hasUrl ? `<img src="${esc(thumb)}" alt="${esc(a.name)}" style="width:100%;height:100%;object-fit:cover;">` : svgIcon(a.isImage ? 'gallery' : 'description', 22)}
                        </div>
                        <span class="server-att-name">${esc(a.name)}</span>
                      </button>
                    `;
                  }).join('')}
                </div>
              </div>
            ` : ''}
          </div>
        ` : ''}
      </section>

      <!-- 4. HistoryCard (collapsed by default) -->
      ${d.history.length > 0 ? `
        <section class="card">
          <button type="button" class="collapse-header" id="toggle-history-btn">
            <span class="card-title-row">
              <span class="section-ico">${svgIcon('history', 20)}</span>
              <span class="card-title">История (${d.history.length})</span>
            </span>
            <span class="collapse-chevron">${svgIcon(state.isHistoryExpanded ? 'chevronUp' : 'chevronDown', 22)}</span>
          </button>
          ${state.isHistoryExpanded ? `
            <div class="card-collapse-body">
              ${shownHistory.map((h) => `
                <div class="history-item">
                  <div style="display:flex;justify-content:space-between;gap:8px;font-size:12px;">
                    <strong style="color:var(--text-primary);">${esc(h.editorName)}</strong>
                    <span style="color:var(--text-tertiary);">${esc(h.dateText)}</span>
                  </div>
                  ${h.statusName ? `<div style="font-size:12px;color:var(--brand-primary);font-weight:600;">Статус: ${esc(h.statusName)}</div>` : ''}
                  ${h.comment ? `<div style="white-space:pre-line;color:var(--text-secondary);">${esc(h.comment)}</div>` : ''}
                  ${h.addedFiles.length ? `<div style="font-size:12px;color:var(--emerald-deep);">+ ${esc(h.addedFiles.join(', '))}</div>` : ''}
                  ${h.removedFiles?.length ? `<div style="font-size:12px;color:var(--red);">- ${esc(h.removedFiles.join(', '))}</div>` : ''}
                  ${h.changes?.length ? `<div style="font-size:12px;color:var(--text-tertiary);">${esc(h.changes.join(' | '))}</div>` : ''}
                </div>
              `).join('')}
              ${d.history.length > 25 && !state.historyShowAll ? `
                <button type="button" class="btn btn-soft btn-sm btn-full" id="show-all-history-btn">
                  Показать все (${d.history.length})
                </button>
              ` : ''}
            </div>
          ` : ''}
        </section>
      ` : ''}

      <!-- 5. GeolocationCard (collapsed by default) -->
      <section class="card">
        <div class="collapse-header">
          <button type="button" id="toggle-geo-btn" style="flex:1;display:flex;align-items:center;justify-content:space-between;text-align:left;gap:8px;min-width:0;">
            <span class="card-title-row">
              <span class="section-ico" style="color:${geo?.jammerSuspected ? 'var(--amber)' : 'var(--brand-primary)'};">${svgIcon('location', 20)}</span>
              <span class="card-title">Геолокация на объекте</span>
            </span>
            <span style="display:inline-flex;align-items:center;gap:6px;">
              ${state.geoLoading
                ? `<span class="pill pill-sky" style="font-size:11px;padding:2px 8px;">Поиск...</span>`
                : geo
                  ? `<span class="pill pill-emerald" style="font-size:11px;padding:2px 8px;">Определено</span>`
                  : `<span class="pill pill-neutral" style="font-size:11px;padding:2px 8px;">Не определено</span>`}
              <span class="collapse-chevron">${svgIcon(state.isGeoExpanded ? 'chevronUp' : 'chevronDown', 22)}</span>
            </span>
          </button>
          <button type="button" class="btn btn-soft btn-sm" style="min-height:34px;padding:4px 8px;" id="refresh-geo-btn" title="Обновить геолокацию">
            ${svgIcon('refresh', 17, state.geoLoading ? 'spin-ico' : '')}
          </button>
        </div>

        ${state.isGeoExpanded ? `
          <div class="card-collapse-body">
            ${state.geoError ? `<div class="banner banner-error">${esc(state.geoError)}</div>` : ''}
            ${geo?.warningNote ? `<div class="banner banner-warn">${esc(geo.warningNote)}</div>` : ''}
            ${geo ? `
              <div class="banner banner-sky">
                <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
                  <div>
                    <strong>${esc(geo.placeName || 'Адрес объекта')}</strong>
                    <div style="margin-top:2px;">${esc(geo.fullAddress || 'Адрес не определён (координаты сохранены)')}</div>
                  </div>
                  ${geo.fullAddress ? `
                    <button type="button" class="btn btn-outline btn-sm" style="min-height:30px;padding:3px 9px;font-size:11px;" id="copy-geo-addr-btn">
                      ${svgIcon('copy', 13)} Копировать
                    </button>
                  ` : ''}
                </div>
              </div>
              <div class="geo-tiles">
                <div class="geo-tile">
                  <div class="geo-tile-k">Высота / дом</div>
                  <div class="geo-tile-v">${esc([geo.houseNumber, geo.entrance ? `подъезд ${geo.entrance}` : ''].filter(Boolean).join(', ') || 'Уточняется')}</div>
                </div>
                <div class="geo-tile">
                  <div class="geo-tile-k">Точность</div>
                  <div class="geo-tile-v">±${Math.round(geo.accuracyMeters || 0)} м - ${esc(accuracyQualityLabel(geo.accuracyMeters))}</div>
                </div>
                <div class="geo-tile full">
                  <div class="geo-tile-k">Источник и время</div>
                  <div class="geo-tile-v">${esc(geo.sourceLabel)}${geo.geocoderProvider ? ` (${esc(geo.geocoderProvider)})` : ''} - ${esc(geo.capturedAtText)}</div>
                </div>
              </div>
            ` : '<div style="font-size:13px;color:var(--text-secondary);">Геолокация ещё не получена</div>'}
          </div>
        ` : ''}
      </section>
    </main>

    <!-- Centered Bottom Sticky Readiness & Save Bar -->
    <div class="sticky-save-bar">
      <div class="sticky-save-inner">
        ${state.saveActionMessage ? `<div style="font-size:12px;color:var(--red);font-weight:600;text-align:left;background:var(--red-tint);border-radius:10px;padding:8px 10px;white-space:pre-wrap;word-break:break-word;max-height:140px;overflow-y:auto;line-height:1.35;">${esc(state.saveActionMessage)}</div>` : ''}
        ${!state.isSaving ? `
          <div class="readiness-row">
            ${readiness.requireRepaired ? `<span class="req-pill ${readiness.isRepairedSelected ? 'ok' : 'miss'}">${svgIcon(readiness.isRepairedSelected ? 'checkCircle' : 'warning', 14)} Починил</span>` : ''}
            <span class="req-pill ${readiness.hasAvr ? 'ok' : 'miss'}">${svgIcon(readiness.hasAvr ? 'checkCircle' : 'warning', 14)} АВР</span>
            ${!readiness.skipTestListAndCounter ? `
              <span class="req-pill ${readiness.hasTestList ? 'ok' : 'miss'}">${svgIcon(readiness.hasTestList ? 'checkCircle' : 'warning', 14)} Тест-лист</span>
              <span class="req-pill ${readiness.hasValidCounter ? 'ok' : 'miss'}">
                ${svgIcon(readiness.hasValidCounter ? 'checkCircle' : 'warning', 14)} ${readiness.hasValidCounter ? (TaskSaveValidator.isValidCounter(state.colorCounterValue) ? `Счётчик: ${esc(groupThousands(state.counterValue))} / ${esc(groupThousands(state.colorCounterValue))}` : `Счётчик: ${esc(groupThousands(state.counterValue))}`) : 'Счётчик'}
              </span>
            ` : ''}
            <span class="req-pill miss" id="parts-readiness-pill" style="display:${readiness.hasIncompletePartRows ? 'inline-flex' : 'none'};">${svgIcon('warning', 14)} Товары</span>
          </div>
        ` : ''}
        <button type="button" id="save-ticket-btn" class="btn btn-lg btn-full ${state.markAsRepaired ? 'btn-emerald' : 'btn-primary'}"
          ${(!readiness.isReadyToSave || state.isSaving) ? 'disabled' : ''}>
          ${state.isSaving
            ? `${svgIcon('refresh', 18, 'spin-ico')} ${esc(state.savingStage || 'Сохранение...')}`
            : `${svgIcon('save', 18)} ${queued ? 'Обновить очередь' : 'Сохранить'}`}
        </button>
      </div>
    </div>
  `;
}

function renderModal() {
  const m = state.modal;
  if (!m) {
    modalRoot.innerHTML = '';
    return;
  }

  if (m.kind === 'LOGOUT_CONFIRM') {
    modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-sheet">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong style="font-size:17px;">Выйти из аккаунта?</strong>
            <button type="button" id="close-logout-modal" style="padding:4px;">${svgIcon('close', 20)}</button>
          </div>
          <div style="font-size:14px;color:var(--text-secondary);">Текущая сессия будет завершена.</div>
          <div style="display:flex;gap:8px;justify-content:flex-end;">
            <button type="button" class="btn btn-outline-neutral" id="cancel-logout-btn">Отмена</button>
            <button type="button" class="btn btn-amber" id="confirm-logout-btn">Выйти</button>
          </div>
        </div>
      </div>
    `;
    modalRoot.querySelector('#close-logout-modal').onclick =
      modalRoot.querySelector('#cancel-logout-btn').onclick = () => { state.modal = null; renderModal(); };
    modalRoot.querySelector('#confirm-logout-btn').onclick = () => {
      state.modal = null;
      renderModal();
      repo.logoutImmediate();
      state.screen = 'LOGIN';
      render();
    };
    return;
  }

  if (m.kind === 'TRANSITION_CONFIRM') {
    modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-sheet">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong style="font-size:17px;">Сменить этап заявки?</strong>
            <button type="button" id="close-tr-modal" style="padding:4px;">${svgIcon('close', 20)}</button>
          </div>
          <div style="font-size:14px;color:var(--text-secondary);">
            Перевести заявку в статус <strong>«${esc(m.statusName)}»</strong>, чтобы затем открыть статус «Починил»?
          </div>
          <div style="display:flex;gap:8px;justify-content:flex-end;">
            <button type="button" class="btn btn-outline-neutral" id="cancel-tr-btn">Отмена</button>
            <button type="button" class="btn btn-primary" id="confirm-tr-btn">Перевести</button>
          </div>
        </div>
      </div>
    `;
    modalRoot.querySelector('#close-tr-modal').onclick =
      modalRoot.querySelector('#cancel-tr-btn').onclick = () => { state.modal = null; renderModal(); };
    modalRoot.querySelector('#confirm-tr-btn').onclick = () => {
      const { statusId, statusName } = m;
      state.modal = null;
      renderModal();
      performIntermediateTransition(statusId, statusName);
    };
    return;
  }

  if (m.kind === 'CHOOSE_DOC_BEFORE_CAPTURE') {
    modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-sheet">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong style="font-size:17px;">Тип документа</strong>
            <button type="button" id="close-choose-doc-modal">${svgIcon('close', 20)}</button>
          </div>
          <div style="font-size:13px;color:var(--text-secondary);">Выберите категорию перед съёмкой или выбором фото:</div>
          <div style="display:flex;flex-direction:column;gap:8px;">
            ${Object.values(PHOTO_DOC_TYPES).map((meta) => `
              <button type="button" class="btn btn-outline-neutral" style="justify-content:space-between;" data-pick-doc-before="${meta.key}">
                <span><strong>${esc(meta.shortTitle)}</strong> - ${esc(meta.fullTitle)}</span>
                ${meta.isRequired ? '<span class="pill pill-amber">Обяз.</span>' : ''}
              </button>
            `).join('')}
          </div>
        </div>
      </div>
    `;
    modalRoot.querySelector('#close-choose-doc-modal').onclick = () => { state.modal = null; renderModal(); };
    modalRoot.querySelectorAll('[data-pick-doc-before]').forEach((b) => {
      b.onclick = () => {
        const docKey = b.dataset.pickDocBefore;
        const preferCamera = m.preferCamera;
        state.modal = null;
        renderModal();
        triggerPhotoInput({ preferCamera, preselectedType: docKey });
      };
    });
    return;
  }

  if (m.kind === 'PHOTO_REVIEW') {
    const imgUrl = m.previewUrls[m.selectedVariant];
    modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-sheet">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong style="font-size:17px;">Проверка скана и выбор формата</strong>
            <button type="button" id="modal-cancel-photo" style="padding:4px;">${svgIcon('close', 20)}</button>
          </div>
          <img src="${esc(imgUrl)}" alt="Предпросмотр" style="width:100%;max-height:38dvh;object-fit:contain;border-radius:12px;background:#0F172A;">
          <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:6px;">
            <button type="button" class="btn btn-sm ${m.selectedVariant === 'SCAN_BW' ? 'btn-primary' : 'btn-outline-neutral'}" data-variant="SCAN_BW">Ч/Б Скан</button>
            <button type="button" class="btn btn-sm ${m.selectedVariant === 'COLOR' ? 'btn-primary' : 'btn-outline-neutral'}" data-variant="COLOR">Цвет</button>
            <button type="button" class="btn btn-sm ${m.selectedVariant === 'ORIGINAL' ? 'btn-primary' : 'btn-outline-neutral'}" data-variant="ORIGINAL">Оригинал</button>
          </div>
          <div style="font-size:13px;font-weight:700;margin-top:4px;">Тип документа:</div>
          <div style="display:flex;flex-direction:column;gap:6px;">
            ${Object.values(PHOTO_DOC_TYPES).map((meta) => `
              <button type="button" class="btn btn-sm ${m.selectedDocType === meta.key ? 'btn-emerald' : 'btn-outline-neutral'}"
                style="justify-content:space-between;" data-choose-doctype="${meta.key}">
                <span>${esc(meta.shortTitle)} - ${esc(meta.fullTitle)}</span>
                <span>${m.selectedDocType === meta.key ? svgIcon('checkCircle', 16) : ''}</span>
              </button>
            `).join('')}
          </div>
          <button type="button" class="btn btn-primary btn-full" id="modal-confirm-photo" ${!m.selectedDocType ? 'disabled' : ''}>
            Прикрепить документ
          </button>
        </div>
      </div>
    `;
    modalRoot.querySelector('#modal-cancel-photo').onclick = () => {
      Object.values(m.previewUrls).forEach((u) => URL.revokeObjectURL(u));
      state.modal = null;
      renderModal();
    };
    modalRoot.querySelectorAll('[data-variant]').forEach((b) => {
      b.onclick = () => { m.selectedVariant = b.dataset.variant; renderModal(); };
    });
    modalRoot.querySelectorAll('[data-choose-doctype]').forEach((b) => {
      b.onclick = () => { m.selectedDocType = b.dataset.chooseDoctype; renderModal(); };
    });
    modalRoot.querySelector('#modal-confirm-photo').onclick = confirmPhotoReviewModal;
    return;
  }

  if (m.kind === 'COUNTER_MANUAL') {
    const isColor = Boolean(m.isColor);
    modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-sheet">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong style="font-size:17px;">${isColor ? 'Цветной счётчик копий' : 'Счётчик копий (АВР)'}</strong>
            <button type="button" id="close-counter-modal">${svgIcon('close', 20)}</button>
          </div>
          ${m.hint ? `<div class="banner banner-warn">${esc(m.hint)}</div>` : ''}
          <div class="input-box">
            <input id="manual-counter-input" type="text" inputmode="numeric" placeholder="${isColor ? 'Например: 42150' : 'Например: 2320'}" value="${esc(m.value)}">
          </div>
          <div style="display:flex;gap:8px;justify-content:flex-end;">
            <button type="button" class="btn btn-outline-neutral" id="cancel-counter-btn">Отмена</button>
            <button type="button" class="btn btn-primary" id="save-counter-btn">Сохранить</button>
          </div>
        </div>
      </div>
    `;
    const inputEl = modalRoot.querySelector('#manual-counter-input');
    inputEl.focus();
    modalRoot.querySelector('#close-counter-modal').onclick =
      modalRoot.querySelector('#cancel-counter-btn').onclick = () => { state.modal = null; renderModal(); };
    modalRoot.querySelector('#save-counter-btn').onclick = () => {
      const clean = TaskSaveValidator.normalizeCounterDigits(inputEl.value);
      if (isColor) {
        state.colorCounterValue = clean;
        if (clean) state.showColorCounter = true;
      } else {
        state.counterValue = clean;
        state.counterSourceLabel = clean ? 'MANUAL' : '';
      }
      state.modal = null;
      renderModal();
      render();
    };
    return;
  }

  if (m.kind === 'COUNTER_CROP') {
    const r = m.rect;
    modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-sheet">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong style="font-size:17px;">Область счётчика на АВР</strong>
            <button type="button" id="close-crop-modal">${svgIcon('close', 20)}</button>
          </div>
          <div style="font-size:13px;color:var(--text-secondary);">Проведите пальцем по фото АВР, чтобы выделить рамкой поле со счётчиком копий.</div>
          <div class="crop-stage" id="crop-stage">
            <img src="${esc(m.photoUrl)}" alt="АВР">
            <div class="crop-rect" style="left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%;"></div>
          </div>
          <label style="display:flex;align-items:center;gap:8px;font-size:13px;color:var(--text-primary);cursor:pointer;">
            <input type="checkbox" id="remember-crop-tpl-chk" ${m.rememberTemplate ? 'checked' : ''} style="width:17px;height:17px;accent-color:var(--brand-primary);">
            Запомнить шаблон АВР для следующих заявок
          </label>
          <div style="display:flex;gap:8px;justify-content:flex-end;">
            <button type="button" class="btn btn-outline-neutral" id="cancel-crop-btn">Отмена</button>
            <button type="button" class="btn btn-primary" id="apply-crop-btn" ${m.recognizing ? 'disabled' : ''}>
              ${m.recognizing ? 'Распознавание...' : 'Распознать цифры'}
            </button>
          </div>
        </div>
      </div>
    `;
    modalRoot.querySelector('#remember-crop-tpl-chk')?.addEventListener('change', (e) => {
      m.rememberTemplate = e.target.checked;
    });
    const stage = modalRoot.querySelector('#crop-stage');
    const rectEl = stage.querySelector('.crop-rect');
    let dragStart = null;
    const toNorm = (clientX, clientY) => {
      const box = stage.getBoundingClientRect();
      return {
        x: Math.max(0, Math.min(1, (clientX - box.left) / box.width)),
        y: Math.max(0, Math.min(1, (clientY - box.top) / box.height))
      };
    };
    stage.onpointerdown = (ev) => {
      dragStart = toNorm(ev.clientX, ev.clientY);
      stage.setPointerCapture(ev.pointerId);
    };
    stage.onpointermove = (ev) => {
      if (!dragStart) return;
      const cur = toNorm(ev.clientX, ev.clientY);
      const x = Math.min(dragStart.x, cur.x);
      const y = Math.min(dragStart.y, cur.y);
      const w = Math.max(0.06, Math.abs(cur.x - dragStart.x));
      const h = Math.max(0.04, Math.abs(cur.y - dragStart.y));
      m.rect = { x, y, w: Math.min(1 - x, w), h: Math.min(1 - y, h) };
      rectEl.style.left = `${m.rect.x * 100}%`;
      rectEl.style.top = `${m.rect.y * 100}%`;
      rectEl.style.width = `${m.rect.w * 100}%`;
      rectEl.style.height = `${m.rect.h * 100}%`;
    };
    stage.onpointerup = () => { dragStart = null; };

    modalRoot.querySelector('#close-crop-modal').onclick =
      modalRoot.querySelector('#cancel-crop-btn').onclick = () => { state.modal = null; renderModal(); };
    modalRoot.querySelector('#apply-crop-btn').onclick = async () => {
      if (m.rememberTemplate) {
        StorageService.saveAvrCropRoiTemplate(m.rect);
      }
      m.recognizing = true;
      renderModal();
      const recognized = await recognizeCounterInCropRect(m.photoBlob, m.rect);
      m.recognizing = false;
      if (recognized) {
        state.counterValue = TaskSaveValidator.normalizeCounterDigits(recognized);
        state.counterSourceLabel = 'CROP';
        state.modal = null;
        renderModal();
        render();
        showToast(`Распознано: ${groupThousands(state.counterValue)}`, 'success');
      } else {
        renderModal();
        showToast('Цифры в области не распознаны - уточните рамку или введите вручную', 'error');
      }
    };
    return;
  }

  if (m.kind === 'SERIAL_MANUAL') {
    const expectedFromTicket = extractExpectedSerialFromTicket(state.detail?.name || '', state.detail?.description || '');
    modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-sheet">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong style="font-size:17px;">Серийный номер (S/N)</strong>
            <button type="button" id="close-sn-modal">${svgIcon('close', 20)}</button>
          </div>
          <div style="font-size:12px;color:var(--text-secondary);">Буквы O автоматически заменяются на цифру 0.</div>
          <div class="input-box">
            <input id="manual-sn-input" type="text" autocapitalize="characters" placeholder="Например: CNG9D4V0G3" value="${esc(m.value)}">
          </div>
          ${expectedFromTicket ? `
            <button type="button" class="btn btn-soft btn-sm btn-full" id="fill-sn-from-ticket-btn">
              Подставить из заявки: ${esc(expectedFromTicket)}
            </button>
          ` : ''}
          <div style="display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;">
            ${m.value ? `<button type="button" class="btn btn-soft-danger btn-sm" id="clear-sn-btn">Очистить</button>` : ''}
            <button type="button" class="btn btn-soft btn-sm" id="open-sn-scanner-from-manual">${svgIcon('qrScanner', 16)} Сканер</button>
            <button type="button" class="btn btn-primary btn-sm" id="save-sn-btn">Применить</button>
          </div>
        </div>
      </div>
    `;
    const inputEl = modalRoot.querySelector('#manual-sn-input');
    inputEl.focus();
    modalRoot.querySelector('#close-sn-modal').onclick = () => { state.modal = null; renderModal(); };
    modalRoot.querySelector('#fill-sn-from-ticket-btn')?.addEventListener('click', () => {
      inputEl.value = expectedFromTicket;
    });
    modalRoot.querySelector('#clear-sn-btn')?.addEventListener('click', () => {
      updateSerialWithTicketCheck('', '');
      state.modal = null;
      renderModal();
      render();
    });
    modalRoot.querySelector('#open-sn-scanner-from-manual').onclick = openSerialCameraScanner;
    modalRoot.querySelector('#save-sn-btn').onclick = () => {
      updateSerialWithTicketCheck(inputEl.value, 'MANUAL');
      state.modal = null;
      renderModal();
      render();
    };
    return;
  }

  if (m.kind === 'SERIAL_SCANNER') {
    modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-sheet">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong style="font-size:17px;">Сканировать серийный номер</strong>
            <button type="button" id="close-scan-modal">${svgIcon('close', 20)}</button>
          </div>
          <div class="camera-video-wrap">
            <video id="serial-scan-video" playsinline muted></video>
            <div class="scanner-reticle"></div>
          </div>
          <div class="banner banner-sky">${esc(m.statusText)}</div>
          ${m.foundSerial ? `
            <div class="banner banner-emerald">
              <strong>Найден S/N: ${esc(m.foundSerial)}</strong>
            </div>
          ` : ''}
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="btn btn-outline-neutral btn-sm" id="scan-ocr-frame-btn" ${m.ocrBusy ? 'disabled' : ''}>
              ${m.ocrBusy ? 'Распознавание...' : 'Считать текст S/N с кадра'}
            </button>
            <button type="button" class="btn btn-primary btn-sm" style="flex:1;" id="use-found-sn-btn" ${!m.foundSerial ? 'disabled' : ''}>
              Использовать S/N
            </button>
          </div>
        </div>
      </div>
    `;
    const videoEl = modalRoot.querySelector('#serial-scan-video');
    if (m.stream && videoEl && videoEl.srcObject !== m.stream) {
      videoEl.srcObject = m.stream;
      videoEl.play().catch(() => {});
    }
    modalRoot.querySelector('#close-scan-modal').onclick = stopSerialScannerModal;
    modalRoot.querySelector('#scan-ocr-frame-btn').onclick = captureFrameAndOcrSerial;
    modalRoot.querySelector('#use-found-sn-btn').onclick = () => {
      if (m.foundSerial) {
        updateSerialWithTicketCheck(m.foundSerial, 'SCANNER');
      }
      stopSerialScannerModal();
      render();
    };
    return;
  }

  if (m.kind === 'WAREHOUSE_PICKER') {
    const q = String(m.search || '').trim().toLowerCase();
    const filtered = !q ? m.options : m.options.filter((o) => o.name.toLowerCase().includes(q));
    modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-sheet">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong style="font-size:17px;">${esc(m.title)}</strong>
            <button type="button" id="close-wh-modal">${svgIcon('close', 20)}</button>
          </div>
          <div class="input-box">
            <span class="input-ico">${svgIcon('search', 18)}</span>
            <input id="wh-search-input" type="text" placeholder="Поиск склада..." value="${esc(m.search || '')}">
          </div>
          <div class="warehouse-picker-list">
            ${filtered.length === 0 ? '<div style="padding:18px;text-align:center;color:var(--text-secondary);font-size:13px;">Совпадений не найдено</div>' : filtered.map((opt) => {
              const sel = state.selectedWarehouseOption?.id === opt.id;
              return `
                <button type="button" class="warehouse-opt-btn ${sel ? 'selected' : ''}" data-pick-wh="${opt.id}">
                  <span style="flex:1;text-align:left;">${esc(opt.name)}</span>
                  ${sel ? svgIcon('checkCircle', 18) : ''}
                </button>
              `;
            }).join('')}
          </div>
        </div>
      </div>
    `;
    const searchEl = modalRoot.querySelector('#wh-search-input');
    searchEl.focus();
    searchEl.addEventListener('input', (e) => {
      m.search = e.target.value;
      const pos = e.target.selectionStart;
      renderModal();
      const restored = modalRoot.querySelector('#wh-search-input');
      if (restored) {
        restored.focus();
        try { restored.setSelectionRange(pos, pos); } catch {}
      }
    });
    modalRoot.querySelector('#close-wh-modal').onclick = () => { state.modal = null; renderModal(); };
    modalRoot.querySelectorAll('[data-pick-wh]').forEach((b) => {
      b.onclick = () => {
        const pickedId = Number(b.dataset.pickWh);
        const opt = m.options.find((o) => o.id === pickedId);
        if (opt) {
          state.selectedWarehouseOption = opt;
          state.warehouseAutoSelected = false;
          state.warehouseManualOverride = true;
        }
        state.modal = null;
        renderModal();
        render();
      };
    });
    return;
  }

  if (m.kind === 'NOTIF_FIRST_PROMPT') {
    modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-sheet">
          <strong style="font-size:18px;">Уведомления о заявках и сроках</strong>
          <p style="font-size:14px;color:var(--text-secondary);line-height:1.45;">
            Разрешите системные уведомления, чтобы сразу получать сигнал о новых заявках и предупреждение за 1 час до истечения срока.
          </p>
          <div style="display:flex;gap:10px;">
            <button type="button" class="btn btn-outline" style="flex:1;" id="notif-prompt-later">Позже</button>
            <button type="button" class="btn btn-primary" style="flex:1.4;" id="notif-prompt-allow">Включить уведомления</button>
          </div>
        </div>
      </div>
    `;
    modalRoot.querySelector('#notif-prompt-later').onclick = () => {
      try { localStorage.setItem('intra_pwa_notif_prompt_seen', '1'); } catch {}
      state.modal = null;
      renderModal();
    };
    modalRoot.querySelector('#notif-prompt-allow').onclick = () => {
      requestNotificationPermissionSync(true);
    };
    return;
  }

  if (m.kind === 'NOTIF_RESET_HELP') {
    const ios = isIosDevice();
    modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-sheet">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong style="font-size:17px;">Сброс блокировки уведомлений</strong>
            <button type="button" id="close-notif-help">${svgIcon('close', 20)}</button>
          </div>
          <p style="font-size:13px;color:var(--text-secondary);line-height:1.45;">
            Браузер ранее запретил уведомления для этого сайта - политикой браузеров сайт не может сам сбросить запрет. Сделайте 2 шага:
          </p>
          <div style="background:var(--bg-ice);border:1px solid var(--subtle-border);border-radius:12px;padding:10px 12px;font-size:13px;line-height:1.5;color:var(--text-primary);">
            ${ios ? `
              1. Откройте на iPhone <strong>Настройки -> Уведомления -> IntraService</strong> и включите <strong>Допуск уведомлений</strong>.<br>
              2. Если открыто в Safari (не на экране «Домой»), сначала добавьте сайт: <strong>Поделиться -> На экран «Домой»</strong>.
            ` : `
              1. Нажмите на иконку настроек сайта/замка слева от адреса <strong>lantaservice.github.io</strong>.<br>
              2. Переключите пункт <strong>«Уведомления»</strong> в положение <strong>«Разрешить»</strong> (или нажмите «Сбросить разрешения»).
            `}
          </div>
          <div style="display:flex;flex-direction:column;gap:8px;">
            <button type="button" class="btn btn-primary" id="notif-help-recheck">Проверить снова</button>
            <button type="button" class="btn btn-outline" id="notif-help-inapp">Включить звуковые оповещения в окне</button>
          </div>
        </div>
      </div>
    `;
    modalRoot.querySelector('#close-notif-help').onclick = () => { state.modal = null; renderModal(); };
    modalRoot.querySelector('#notif-help-recheck').onclick = () => {
      const cur = getNotifPermState();
      state.notificationPermission = cur;
      if (cur === 'granted') {
        state.modal = null;
        renderModal();
        showToast('Уведомления разрешены и включены', 'success');
        if (repo.session) {
          processWebNotificationsForTickets(repo.session.userId, state.buckets.IN_WORK).catch(() => {});
        }
        render();
      } else if (cur === 'default') {
        state.modal = null;
        renderModal();
        requestNotificationPermissionSync(true);
      } else {
        showToast('В настройках браузера всё ещё стоит запрет на уведомления', 'error');
      }
    };
    modalRoot.querySelector('#notif-help-inapp').onclick = () => {
      state.inAppAlertsEnabled = true;
      try { localStorage.setItem('intra_pwa_inapp_alerts', '1'); } catch {}
      playAlertTone();
      state.modal = null;
      renderModal();
      showToast('Звуковые и экранные оповещения о новых заявках и сроках включены', 'success');
      render();
    };
    return;
  }

  if (m.kind === 'IMAGE_PREVIEW') {
    modalRoot.innerHTML = `
      <div class="modal-backdrop" id="preview-backdrop">
        <div class="modal-sheet">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong style="font-size:15px;">${esc(m.title)}</strong>
            <button type="button" id="close-preview-modal">${svgIcon('close', 20)}</button>
          </div>
          <img src="${esc(m.url)}" alt="${esc(m.title)}" style="width:100%;max-height:70dvh;object-fit:contain;border-radius:10px;background:#0F172A;">
        </div>
      </div>
    `;
    modalRoot.querySelector('#close-preview-modal').onclick = () => {
      if (m.ownedUrl) URL.revokeObjectURL(m.url);
      state.modal = null;
      renderModal();
    };
  }
}

function bindEvents() {
  if (state.screen === 'LOGIN') {
    const form = document.getElementById('login-form');
    const loginEl = document.getElementById('login-input');
    const pwEl = document.getElementById('password-input');
    const rememberEl = document.getElementById('remember-me-chk');

    loginEl?.addEventListener('input', (e) => { state.loginInput = e.target.value; });
    pwEl?.addEventListener('input', (e) => { state.passwordInput = e.target.value; });
    rememberEl?.addEventListener('change', (e) => {
      state.rememberMe = e.target.checked;
      StorageService.saveRememberedCredentials(state.loginInput, state.passwordInput, state.rememberMe);
    });
    document.getElementById('toggle-pw-btn')?.addEventListener('click', () => {
      state.showPassword = !state.showPassword;
      render();
    });
    document.getElementById('grant-geo-btn')?.addEventListener('click', requestGeoOnLogin);
    document.getElementById('copy-vpn-host-login')?.addEventListener('click', copyDomainToClipboard);
    document.getElementById('copy-diag-login')?.addEventListener('click', () => copyDiagnosticToClipboard(state.loginDiagnostic));
    form?.addEventListener('submit', handleLoginSubmit);
    return;
  }

  if (state.screen === 'LIST') {
    const searchEl = document.getElementById('search-input');
    searchEl?.addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      state.searchScopedToTab = false;
      if (!patchListUiInPlace()) render();
    });

    document.getElementById('clear-search-btn')?.addEventListener('click', () => {
      state.searchQuery = '';
      state.searchScopedToTab = false;
      if (searchEl) searchEl.value = '';
      if (!patchListUiInPlace()) render();
      document.getElementById('search-input')?.focus();
    });

    document.querySelectorAll('[data-tab]').forEach((b) => {
      b.addEventListener('click', () => {
        const nextTab = b.dataset.tab;
        state.selectedTab = nextTab;
        if (state.searchQuery.trim()) {
          state.searchScopedToTab = true;
        }
        state.tickets = state.buckets[nextTab] || [];
        if (!patchListUiInPlace()) render();
      });
    });

    document.getElementById('list-refresh-btn')?.addEventListener('click', () => loadTickets(true));
    document.getElementById('logout-btn')?.addEventListener('click', () => {
      state.modal = { kind: 'LOGOUT_CONFIRM' };
      renderModal();
    });

    bindListDynamicActions();
    return;
  }

  if (state.screen === 'DETAIL') {
    document.getElementById('detail-back-btn')?.addEventListener('click', () => {
      revokePendingUrls();
      state.screen = 'LIST';
      state.tickets = state.buckets[state.selectedTab] || repo.getCachedTickets();
      render();
    });
    document.getElementById('detail-refresh-btn')?.addEventListener('click', () => reloadDetailPreservingEdits());
    document.getElementById('detail-retry-btn')?.addEventListener('click', () => reloadDetailPreservingEdits());

    document.getElementById('toggle-info-btn')?.addEventListener('click', () => {
      state.isInfoExpanded = !state.isInfoExpanded;
      render();
    });
    document.getElementById('toggle-status-btn')?.addEventListener('click', () => {
      state.isStatusExpanded = !state.isStatusExpanded;
      render();
    });
    document.getElementById('toggle-docs-btn')?.addEventListener('click', () => {
      state.isDocsExpanded = !state.isDocsExpanded;
      render();
    });

    document.getElementById('toggle-repaired-btn')?.addEventListener('click', () => {
      state.markAsRepaired = !state.markAsRepaired;
      render();
    });

    document.querySelectorAll('[data-transition-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.modal = {
          kind: 'TRANSITION_CONFIRM',
          statusId: Number(btn.dataset.transitionId),
          statusName: btn.dataset.transitionName
        };
        renderModal();
      });
    });

    document.getElementById('toggle-warehouse-btn')?.addEventListener('click', () => {
      state.isWarehouseExpanded = !state.isWarehouseExpanded;
      render();
    });

    document.getElementById('open-warehouse-picker-btn')?.addEventListener('click', () => {
      const wField = state.detail?.customFieldsMeta?.warehouseField;
      if (!wField) return;
      const wState = state.warehouseSelectionState || WarehouseSelectorLogic.resolveSelection({
        warehouseField: wField,
        currentRawValue: state.detail?.customFieldsMeta?.initialFieldValues?.[wField.id] || '',
        engineerDisplayName: repo.session?.displayName || '',
        otherWarehouse: state.otherWarehouse,
        previousSelection: state.selectedWarehouseOption,
        manualOverride: state.warehouseManualOverride
      });
      state.modal = {
        kind: 'WAREHOUSE_PICKER',
        title: `Склад (${wField.name || 'Инженер ОТС'})`,
        options: wState.visibleOptions,
        search: ''
      };
      renderModal();
    });

    document.getElementById('other-warehouse-checkbox')?.addEventListener('change', (e) => {
      state.otherWarehouse = Boolean(e.target.checked);
      const wField = state.detail?.customFieldsMeta?.warehouseField;
      if (wField) {
        const resolved = WarehouseSelectorLogic.resolveSelection({
          warehouseField: wField,
          currentRawValue: state.detail?.customFieldsMeta?.initialFieldValues?.[wField.id] || '',
          engineerDisplayName: repo.session?.displayName || '',
          otherWarehouse: state.otherWarehouse,
          previousSelection: state.selectedWarehouseOption,
          manualOverride: state.warehouseManualOverride
        });
        state.warehouseSelectionState = resolved;
        state.selectedWarehouseOption = resolved.selectedOption;
        state.warehouseAutoSelected = resolved.autoSelected;
      }
      render();
    });

    document.getElementById('toggle-parts-btn')?.addEventListener('click', () => {
      state.isPartsExpanded = !state.isPartsExpanded;
      render();
    });

    document.getElementById('add-part-row-btn')?.addEventListener('click', () => {
      state.partItems.push({ partNumber: '', ut: '', quantity: '' });
      state.isPartsExpanded = true;
      state.partsEdited = true;
      render();
    });

    document.querySelectorAll('[data-remove-part]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.removePart);
        if (state.partItems.length <= 1) {
          state.partItems = [{ partNumber: '', ut: '', quantity: '' }];
        } else {
          state.partItems.splice(idx, 1);
        }
        state.partsEdited = true;
        render();
      });
    });

    document.querySelectorAll('[data-part-field]').forEach((inp) => {
      inp.addEventListener('input', (e) => {
        const idx = Number(inp.dataset.partIdx);
        const field = inp.dataset.partField;
        if (!state.partItems[idx]) return;
        let val = e.target.value;
        if (field === 'quantity') {
          val = val.replace(/\D/g, '').slice(0, 6);
          if (e.target.value !== val) e.target.value = val;
        }
        state.partItems[idx][field] = val;
        state.partsEdited = true;
        const rowObj = state.partItems[idx];
        const card = inp.closest('.parts-row-card');
        if (card) {
          const incomp = isPartRowIncomplete(rowObj);
          card.classList.toggle('error', incomp);
          card.querySelector('[data-part-field="partNumber"]')?.classList.toggle('error', incomp && !String(rowObj?.partNumber || '').trim());
          card.querySelector('[data-part-field="ut"]')?.classList.toggle('error', incomp && !String(rowObj?.ut || '').trim());
          card.querySelector('[data-part-field="quantity"]')?.classList.toggle('error', incomp && !isPartRowQuantityPositive(rowObj));
          const errEl = card.querySelector('.parts-row-error');
          if (errEl) errEl.style.display = incomp ? 'block' : 'none';
        }
        updateSaveBtnReadiness();
      });
    });

    document.getElementById('no-access-checkbox')?.addEventListener('change', (e) => {
      state.noAccess = Boolean(e.target.checked);
      state.saveActionMessage = null;
      render();
    });

    document.getElementById('comment-textarea')?.addEventListener('input', (e) => {
      state.commentText = e.target.value;
      updateSaveBtnReadiness();
    });

    document.getElementById('take-photo-btn')?.addEventListener('click', () => openDocTypeBeforeCaptureModal({ preferCamera: true }));
    document.getElementById('pick-gallery-btn')?.addEventListener('click', () => openDocTypeBeforeCaptureModal({ preferCamera: false }));

    document.getElementById('avr-counter-banner')?.addEventListener('click', (ev) => {
      if (ev.target.closest('button')) return;
      openManualCounterModal();
    });
    document.getElementById('avr-serial-banner')?.addEventListener('click', (ev) => {
      if (ev.target.closest('button')) return;
      openManualSerialModal();
    });
    document.getElementById('show-all-history-btn')?.addEventListener('click', () => {
      state.historyShowAll = true;
      render();
    });
    document.getElementById('copy-geo-addr-btn')?.addEventListener('click', () => {
      if (state.geoSnapshot?.fullAddress) {
        copyTextToClipboard(state.geoSnapshot.fullAddress, 'Адрес скопирован');
      }
    });

    document.querySelectorAll('[data-capture-type]').forEach((btn) => {
      btn.addEventListener('click', () => triggerPhotoInput({ preferCamera: true, preselectedType: btn.dataset.captureType }));
    });

    document.querySelectorAll('[data-remove-pending]').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const id = btn.dataset.removePending;
        const idx = state.pendingPhotos.findIndex((p) => p.id === id);
        if (idx >= 0) {
          URL.revokeObjectURL(state.pendingPhotos[idx].url);
          state.pendingPhotos.splice(idx, 1);
          render();
        }
      });
    });

    document.querySelectorAll('[data-preview-pending]').forEach((wrap) => {
      wrap.addEventListener('click', () => {
        const p = state.pendingPhotos.find((it) => it.id === wrap.dataset.previewPending);
        if (p) {
          state.modal = { kind: 'IMAGE_PREVIEW', title: p.nameWithoutExt, url: p.url, ownedUrl: false };
          renderModal();
        }
      });
    });

    document.querySelectorAll('[data-cycle-type]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = state.pendingPhotos.find((it) => it.id === btn.dataset.cycleType);
        if (!p || !PhotoDocumentTypeLock.canChangeType(p.createdAtEpochMs)) return;
        const order = ['AVR', 'TEST_LIST', 'CONFIG_LIST'];
        const nextType = order[(order.indexOf(p.documentType) + 1) % order.length];
        p.documentType = nextType;
        p.nameWithoutExt = PhotoDocumentTypeLock.renamePrefix(p.nameWithoutExt, nextType);
        render();
        if (nextType === 'AVR') runOcrForAvrPhoto(p.id);
      });
    });

    document.querySelectorAll('[data-open-att]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const att = state.detail?.attachments.find((a) => a.id === btn.dataset.openAtt);
        if (att) openAttachmentPreview(att);
      });
    });

    document.getElementById('avr-crop-btn')?.addEventListener('click', openCropCounterModal);
    document.getElementById('avr-counter-edit-btn')?.addEventListener('click', () => openManualCounterModal('', false));
    document.getElementById('add-color-counter-btn')?.addEventListener('click', () => {
      state.showColorCounter = true;
      render();
      openManualCounterModal('', true);
    });
    document.getElementById('avr-color-counter-banner')?.addEventListener('click', (ev) => {
      if (ev.target.closest('button')) return;
      openManualCounterModal('', true);
    });
    document.getElementById('avr-color-edit-btn')?.addEventListener('click', () => openManualCounterModal('', true));
    document.getElementById('avr-color-remove-btn')?.addEventListener('click', () => {
      state.showColorCounter = false;
      state.colorCounterValue = '';
      render();
    });
    document.getElementById('serial-scan-btn')?.addEventListener('click', openSerialCameraScanner);
    document.getElementById('serial-edit-btn')?.addEventListener('click', openManualSerialModal);

    document.getElementById('toggle-history-btn')?.addEventListener('click', () => {
      state.isHistoryExpanded = !state.isHistoryExpanded;
      render();
    });
    document.getElementById('toggle-geo-btn')?.addEventListener('click', () => {
      state.isGeoExpanded = !state.isGeoExpanded;
      render();
    });
    document.getElementById('refresh-geo-btn')?.addEventListener('click', refreshDetailGeo);
    document.getElementById('save-ticket-btn')?.addEventListener('click', handleSaveTicket);
    document.getElementById('detail-sync-now-btn')?.addEventListener('click', syncOutboxWithUi);
    document.getElementById('detail-cancel-outbox-btn')?.addEventListener('click', async () => {
      if (!repo.session) return;
      await StorageService.removeOutboxEntry(repo.session.userId, state.currentTaskId);
      await refreshOutboxState();
      state.markAsRepaired = false;
      render();
    });
  }
}

function render() {
  if (state.screen === 'LOGIN') {
    appRoot.innerHTML = renderLogin();
  } else if (state.screen === 'LIST') {
    appRoot.innerHTML = renderList();
  } else {
    appRoot.innerHTML = renderDetail();
  }
  bindEvents();
}

async function bootstrap() {
  if ('serviceWorker' in navigator) {
    let reloadingForSw = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloadingForSw) return;
      const reloadKey = `intra_sw_reloaded_${APP_VERSION}`;
      if (sessionStorage.getItem(reloadKey)) return;
      reloadingForSw = true;
      sessionStorage.setItem(reloadKey, '1');
      window.location.reload();
    });
    navigator.serviceWorker.register(`./sw.js?v=${encodeURIComponent(APP_VERSION)}`, {
      updateViaCache: 'none'
    }).then((reg) => {
      reg.update().catch(() => {});
    }).catch(() => {});
  }

  repo.onUnauthorized = () => {
    state.screen = 'LOGIN';
    state.forcedLogoutMessage = 'Сессия истекла. Войдите повторно.';
    render();
  };
  repo.onOutboxSynced = ({ movedToRepairedTab }) => {
    if (movedToRepairedTab) state.selectedTab = 'COMPLETED';
  };

  window.addEventListener('online', () => {
    if (repo.session && state.outboxCount > 0) {
      syncOutboxWithUi();
    }
  });

  await verifyLocationGate();
  await refreshOutboxState();
  TelemetryClient.logEvent({
    eventType: 'APP_BOOT',
    login: repo.session?.login || state.loginInput || '',
    fio: repo.session?.displayName || '',
    message: `Запуск PWA ${APP_VERSION} (geo=${state.locationStatus})`
  });
  if (repo.session && state.locationStatus === 'READY' && state.geoSnapshot?.latitude != null) {
    TelemetryClient.recordGeo({
      login: repo.session.login,
      fio: repo.session.displayName,
      lat: state.geoSnapshot.latitude,
      lon: state.geoSnapshot.longitude,
      accuracy: state.geoSnapshot.accuracyMeters,
      address: state.geoSnapshot.addressText,
      eventType: 'APP_BOOT'
    });
  }

  try {
    if (navigator.permissions?.query) {
      navigator.permissions.query({ name: 'notifications' }).then((status) => {
        status.onchange = () => {
          state.notificationPermission = getNotifPermState();
          render();
        };
      }).catch(() => {});
    }
  } catch {}

  const openTaskParam = Number(new URLSearchParams(window.location.search).get('openTask') || 0);
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (ev) => {
      if (ev.data?.type === 'OPEN_TASK' && Number(ev.data?.taskId) > 0 && repo.session) {
        openTicketDetail(Number(ev.data.taskId));
      }
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      state.notificationPermission = getNotifPermState();
      if (repo.session && state.screen === 'LIST' && !state.listLoading && !state.listRefreshing) {
        loadTickets(false);
      }
    }
  });

  if (repo.session && state.locationStatus === 'READY') {
    if (openTaskParam > 0) {
      openTicketDetail(openTaskParam);
    } else {
      state.screen = 'LIST';
      state.buckets = emptyBucketsFromCache();
      state.tickets = state.buckets[state.selectedTab] || [];
      render();
      maybeOfferFirstNotifPrompt();
      loadTickets(false);
    }
  } else {
    if (repo.session && state.locationStatus !== 'READY') {
      state.screen = 'LOGIN';
    }
    render();
  }

  autoRefreshTimer = setInterval(() => {
    if (state.screen === 'LIST' && repo.session && !state.listLoading && !state.listRefreshing) {
      loadTickets(false);
    }
  }, AUTO_REFRESH_INTERVAL_MS);

  deadlineWatchTimer = setInterval(() => {
    if (repo.session) {
      const activeList = state.buckets.IN_WORK?.length ? state.buckets.IN_WORK : repo.getCachedTickets();
      if (Array.isArray(activeList) && activeList.length > 0) {
        processWebNotificationsForTickets(repo.session.userId, activeList).catch(() => {});
      }
    }
  }, 30 * 1000);

  countdownTimer = setInterval(() => {
    if (state.screen === 'DETAIL' && state.pendingPhotos.some((p) => PhotoDocumentTypeLock.canChangeType(p.createdAtEpochMs))) {
      document.querySelectorAll('[data-cycle-type]').forEach((btn) => {
        const p = state.pendingPhotos.find((it) => it.id === btn.dataset.cycleType);
        if (p) {
          btn.textContent = PhotoDocumentTypeLock.canChangeType(p.createdAtEpochMs)
            ? `Сменить (${PhotoDocumentTypeLock.formatRemainingMmSs(p.createdAtEpochMs)})`
            : 'Зафиксировано';
        }
      });
    }
  }, 1000);
}

bootstrap();
