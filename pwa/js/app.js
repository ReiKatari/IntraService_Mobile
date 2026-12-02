import {
  APP_VERSION,
  AUTO_REFRESH_INTERVAL_MS,
  PHOTO_DOC_TYPES,
  REPAIRED_STATUS_NAME,
  SERVER_HOST_DISPLAY
} from './constants.js';
import {
  PhotoDocumentTypeLock,
  TaskSaveValidator,
  formatLocalDateTime,
  groupThousands
} from './formatters.js';
import { extractSerialFromLines, normalizePrinterSerial } from './ocrParsers.js';
import { StorageService } from './storage.js';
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

const repo = new IntraRepository();

const state = {
  screen: repo.session ? 'LIST' : 'LOGIN',
  locationStatus: 'PROMPT', // 'READY' | 'DENIED' | 'PROMPT' | 'UNSUPPORTED'
  forcedLogoutMessage: null,

  // Login
  loginInput: StorageService.loadRememberedCredentials().login || '',
  passwordInput: StorageService.loadRememberedCredentials().password || '',
  rememberMe: StorageService.loadRememberedCredentials().rememberMe !== false,
  showPassword: false,
  loginLoading: false,
  loginError: null,

  // List
  tickets: repo.getCachedTickets(),
  listLoading: false,
  listRefreshing: false,
  selectedTab: 'WITHOUT_REPAIRED', // 'WITHOUT_REPAIRED' | 'HAD_REPAIRED'
  searchQuery: '',
  lastUpdatedTime: '',
  listError: null,
  outboxCount: 0,
  outboxByTaskId: new Map(),
  isSyncingOutbox: false,

  // Detail
  currentTaskId: null,
  detailLoading: false,
  detailError: null,
  detail: null,
  markAsRepaired: false,
  commentText: '',
  pendingPhotos: [], // { id, blob, url, nameWithoutExt, sizeBytes, documentType, createdAtEpochMs, ocrStatus }
  counterValue: '',
  counterSourceLabel: '', // '' | 'AUTO' | 'MANUAL' | 'CROP'
  serialNumber: '',
  serialSourceLabel: '',
  geoSnapshot: StorageService.loadLastGoodGeo(),
  geoLoading: false,
  geoError: null,
  isHistoryExpanded: false,
  isGeoExpanded: false,
  isSaving: false,
  saveActionMessage: null,

  // Modal state
  modal: null
};

const appRoot = document.getElementById('app');
const modalRoot = document.getElementById('modal-root');
const toastRoot = document.getElementById('toast-root');

let autoRefreshTimer = null;
let countdownTimer = null;

function showToast(text, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = text;
  toastRoot.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3400);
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
  } catch (err) {
    state.locationStatus = 'DENIED';
    state.loginError = err.message;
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
  state.forcedLogoutMessage = null;
  render();
  try {
    await repo.login(state.loginInput, state.passwordInput, state.rememberMe);
    state.screen = 'LIST';
    state.loginLoading = false;
    state.tickets = repo.getCachedTickets();
    await refreshOutboxState();
    render();
    loadTickets(false);
  } catch (err) {
    state.loginLoading = false;
    state.loginError = err.message || 'Не удалось выполнить вход';
    render();
  }
}

async function loadTickets(isRefresh = false) {
  if (!repo.session) return;
  if (isRefresh) {
    state.listRefreshing = true;
  } else if (state.tickets.length === 0) {
    state.listLoading = true;
  }
  state.listError = null;
  render();

  if (state.outboxCount > 0 && navigator.onLine !== false) {
    syncOutboxWithUi();
  }

  try {
    const items = await repo.loadOpenTickets();
    state.tickets = items;
    state.lastUpdatedTime = formatLocalDateTime();
    state.listError = null;
  } catch (err) {
    state.listError = err.message || 'Не удалось загрузить заявки';
  } finally {
    state.listLoading = false;
    state.listRefreshing = false;
    await refreshOutboxState();
    render();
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
  state.screen = 'DETAIL';
  state.currentTaskId = taskId;
  state.detailLoading = true;
  state.detailError = null;
  state.detail = null;
  state.markAsRepaired = false;
  state.commentText = '';
  state.pendingPhotos = [];
  state.counterValue = '';
  state.counterSourceLabel = '';
  state.serialNumber = '';
  state.serialSourceLabel = '';
  state.isHistoryExpanded = false;
  state.isGeoExpanded = false;
  state.saveActionMessage = null;
  render();

  refreshDetailGeo();
  try {
    const detail = await repo.loadTicketDetail(taskId);
    state.detail = detail;
    const queued = state.outboxByTaskId.get(taskId);
    if (queued) {
      state.commentText = queued.userComment || '';
      state.counterValue = queued.counterValue || '';
      state.counterSourceLabel = queued.counterValue ? 'MANUAL' : '';
      state.serialNumber = queued.serialNumber || '';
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
    state.detailError = err.message || 'Ошибка загрузки заявки';
  } finally {
    state.detailLoading = false;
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

// ---------- Capture & Document Variant / Type Modals ----------

function triggerPhotoInput({ preferCamera = true, preselectedType = null }) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  if (preferCamera) input.capture = 'environment';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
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
        selectedDocType: preselectedType
      };
      renderModal();
    } catch {
      showToast('Не удалось обработать изображение', 'error');
    }
  };
  input.click();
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
    state.serialNumber = res.serial.serialNumber;
    state.serialSourceLabel = 'AUTO_AVR';
    showToast(`Распознан S/N: ${state.serialNumber}`, 'success');
  }
  render();

  if (!state.counterValue && !res.offline) {
    openManualCounterModal('Автоматически не найден счётчик. Введите вручную или выделите область.');
  } else if (res.offline && !state.counterValue) {
    openManualCounterModal('Офлайн-режим: введите счётчик копий вручную.');
  }
}

function openManualCounterModal(hint = '') {
  state.modal = {
    kind: 'COUNTER_MANUAL',
    value: state.counterValue || '',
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
  state.modal = {
    kind: 'COUNTER_CROP',
    photoUrl: avrPhoto.url,
    photoBlob: avrPhoto.blob,
    rect: { x: 0.48, y: 0.25, w: 0.44, h: 0.18 },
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
      state.modal.statusText = 'Живая камера недоступна - сфотографируйте наклейку';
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
      state.modal.statusText = 'Нет доступа к камере. Введите S/N вручную или выберите фото.';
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

async function handleSaveTicket() {
  if (state.isSaving || !state.detail) return;
  const detail = state.detail;

  const readiness = TaskSaveValidator.evaluate({
    pendingPhotos: state.pendingPhotos,
    existingAttachments: detail.attachments,
    counterValue: state.counterValue,
    hasChanges: computeHasChanges()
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
  state.saveActionMessage = null;
  render();

  try {
    const newStatusId = state.markAsRepaired ? detail.repairedStatusId : null;
    const result = await repo.saveTicketChanges({
      detail,
      newStatusId,
      userComment: state.commentText,
      counterValue: state.counterValue,
      serialNumber: state.serialNumber,
      serialMatchNote: '',
      pendingPhotos: state.pendingPhotos,
      geoSnapshot: state.geoSnapshot
    });

    await refreshOutboxState();
    if (result.deferred) {
      showToast('Нет сети: отчёт сохранён в офлайн-очередь', 'info');
    } else {
      showToast('Изменения сохранены в IntraService', 'success');
    }

    revokePendingUrls();
    state.screen = 'LIST';
    state.tickets = repo.getCachedTickets();
    if (result.movedToRepairedTab) {
      state.selectedTab = 'HAD_REPAIRED';
    }
    state.isSaving = false;
    render();
    loadTickets(false);
  } catch (err) {
    state.isSaving = false;
    state.saveActionMessage = err.message || 'Ошибка сохранения';
    render();
    showToast(state.saveActionMessage, 'error');
  }
}

function computeHasChanges() {
  return Boolean(
    state.pendingPhotos.length > 0 ||
    state.commentText.trim() ||
    state.markAsRepaired ||
    TaskSaveValidator.isValidCounter(state.counterValue) ||
    state.serialNumber.trim()
  );
}

// ---------- Renderers ----------

function renderLogin() {
  const showInstallHint = !isStandaloneMode() && isIosDevice();
  const geoBlocked = state.locationStatus !== 'READY';
  const bannerTitle = state.locationStatus === 'DENIED'
    ? 'Геолокация в Safari / iPhone запрещена'
    : 'Требуется доступ к геолокации';
  const bannerBtn = state.locationStatus === 'DENIED' ? 'Повторить проверку GPS' : 'Разрешить геолокацию';

  return `
    <div class="wave-bg">
      <div class="login-wrap">
        <div class="login-hero">
          <img src="./icons/logo-mark.png" alt="IntraService" class="login-hero-logo">
          <h1 class="login-hero-title">IntraService Mobile</h1>
          <span class="pill pill-sky">Мобильное рабочее место инженера</span>
        </div>

        ${state.forcedLogoutMessage ? `
          <div class="banner banner-error">${esc(state.forcedLogoutMessage)}</div>
        ` : ''}

        <form class="card" id="login-form">
          <div class="card-header-row">
            <img src="./icons/logo-mark.png" alt="" style="width:28px;height:28px;border-radius:8px">
            <div class="card-title">Авторизация</div>
          </div>

          <div class="field-group">
            <label class="field-label" for="login-input">Логин или E-mail</label>
            <div class="input-box">
              <input id="login-input" type="text" autocomplete="username" autocapitalize="none"
                placeholder="ivanov или ivanov@lantaservice.com" value="${esc(state.loginInput)}">
            </div>
          </div>

          <div class="field-group">
            <label class="field-label" for="password-input">Пароль</label>
            <div class="input-box">
              <input id="password-input" type="${state.showPassword ? 'text' : 'password'}" autocomplete="current-password"
                placeholder="Введите пароль" value="${esc(state.passwordInput)}">
              <button type="button" id="toggle-pw-btn" style="color:var(--text-secondary);font-size:12px;font-weight:600;padding:4px 6px;">
                ${state.showPassword ? 'Скрыть' : 'Показать'}
              </button>
            </div>
          </div>

          <div class="toggle-row">
            <span style="font-size:14px;font-weight:500;">Запомнить меня</span>
            <label class="switch">
              <input type="checkbox" id="remember-me-chk" ${state.rememberMe ? 'checked' : ''}>
              <span class="slider"></span>
            </label>
          </div>

          ${geoBlocked ? `
            <div class="banner banner-warn" style="margin:8px 0 12px;">
              <strong>${esc(bannerTitle)}</strong>
              <span>Без активной геолокации вход в IntraService Mobile заблокирован.</span>
              <button type="button" class="btn btn-amber btn-sm" id="grant-geo-btn">${esc(bannerBtn)}</button>
            </div>
          ` : ''}

          ${state.loginError ? `
            <div class="banner banner-error" style="margin:8px 0 12px;">${esc(state.loginError)}</div>
          ` : ''}

          <button type="submit" class="btn btn-primary btn-lg btn-full" id="login-submit-btn"
            ${(geoBlocked || state.loginLoading) ? 'disabled' : ''}>
            ${state.loginLoading ? 'Подключение...' : 'Войти'}
          </button>
        </form>

        ${showInstallHint ? `
          <div class="install-ios-banner">
            <strong>Установка на iPhone как приложение:</strong><br>
            Нажмите в Safari кнопку <strong>«Поделиться»</strong> -> <strong>«На экран "Домой"»</strong>. Будет работать на весь экран и без слётов каждые 7 дней.
          </div>
        ` : ''}

        <div class="footer-pills">
          <span class="pill pill-neutral">${esc(SERVER_HOST_DISPLAY)}</span>
          <span class="pill pill-neutral">Версия ${esc(APP_VERSION)}</span>
        </div>
      </div>
    </div>
  `;
}

function getFilteredTickets() {
  const q = state.searchQuery.trim().toLowerCase();
  const base = state.tickets;
  const withoutRep = [];
  const hadRep = [];
  let totalWithout = 0;
  let totalHad = 0;

  for (const t of base) {
    if (t.hasHadRepairedStatus) totalHad += 1;
    else totalWithout += 1;

    const matches = !q || (
      String(t.id).includes(q) ||
      t.name.toLowerCase().includes(q) ||
      t.serviceName.toLowerCase().includes(q) ||
      t.creatorName.toLowerCase().includes(q) ||
      t.statusName.toLowerCase().includes(q) ||
      t.descriptionPreview.toLowerCase().includes(q)
    );
    if (matches) {
      if (t.hasHadRepairedStatus) hadRep.push(t);
      else withoutRep.push(t);
    }
  }
  return {
    totalWithout,
    totalHad,
    visible: state.selectedTab === 'HAD_REPAIRED' ? hadRep : withoutRep
  };
}

function renderList() {
  const user = repo.session;
  const { totalWithout, totalHad, visible } = getFilteredTickets();
  const activeBusy = state.listLoading || state.listRefreshing || state.isSyncingOutbox;

  return `
    <header class="intra-header">
      <div class="header-row">
        <div class="header-left">
          <div class="avatar-circle">
            ${esc(initialsOf(user.displayName))}
            <span class="avatar-dot"></span>
          </div>
          <div class="header-title-wrap">
            <div class="header-title">${esc(user.displayName)}</div>
            <div class="header-subtitle">${esc(user.position || user.login)}</div>
          </div>
        </div>
        <div class="header-actions">
          <span class="gps-header-pill ${state.locationStatus === 'READY' ? '' : 'warn'}">GPS</span>
          <button type="button" class="icon-btn-header" id="list-refresh-btn" title="Обновить">↻</button>
          <button type="button" class="icon-btn-header" id="logout-btn" title="Выйти">⎋</button>
        </div>
      </div>
    </header>

    <section class="controls-panel">
      <div class="controls-inner">
        <div class="input-box">
          <span style="color:var(--text-tertiary)">🔍</span>
          <input id="search-input" type="search" placeholder="Поиск по номеру, названию, сервису..." value="${esc(state.searchQuery)}">
        </div>

        <div class="tabs-grid">
          <button type="button" class="tab-btn ${state.selectedTab === 'WITHOUT_REPAIRED' ? 'active-blue' : ''}" data-tab="WITHOUT_REPAIRED">
            В работе <span class="tab-count">${totalWithout}</span>
          </button>
          <button type="button" class="tab-btn ${state.selectedTab === 'HAD_REPAIRED' ? 'active-emerald' : ''}" data-tab="HAD_REPAIRED">
            Выполнено <span class="tab-count">${totalHad}</span>
          </button>
        </div>

        <div class="refresh-meta">
          <span>Автообновление: 1 мин</span>
          <span>${state.listRefreshing ? 'Синхронизация...' : (state.lastUpdatedTime ? `Обновлено: ${esc(state.lastUpdatedTime)}` : 'Загрузка...')}</span>
        </div>
      </div>
    </section>

    ${activeBusy ? '<div class="progress-line"><div class="progress-line-bar"></div></div>' : ''}

    <main class="page-list">
      ${state.outboxCount > 0 ? `
        <div class="banner banner-warn">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <span><strong>Ожидают отправки в Интру: ${state.outboxCount}</strong></span>
            <button type="button" class="btn btn-amber btn-sm" id="sync-outbox-btn" ${state.isSyncingOutbox ? 'disabled' : ''}>
              ${state.isSyncingOutbox ? 'Отправка...' : 'Отправить'}
            </button>
          </div>
        </div>
      ` : ''}

      ${state.listError ? `
        <div class="banner banner-error">
          <div>${esc(state.listError)}</div>
          <div><button type="button" class="btn btn-soft-danger btn-sm" id="retry-list-btn">Повторить</button></div>
        </div>
      ` : ''}

      ${visible.length === 0 ? `
        <div class="card" style="text-align:center;padding:28px 16px;color:var(--text-secondary);">
          ${state.listLoading ? 'Загрузка списка заявок...' : 'Нет заявок в выбранной вкладке'}
        </div>
      ` : visible.map((t) => {
        const queued = state.outboxByTaskId.get(t.id);
        return `
          <button type="button" class="ticket-card ${t.isOverdue ? 'overdue' : ''}" data-task-id="${t.id}">
            <div class="ticket-top-row">
              <div class="ticket-id-group">
                <span class="ticket-id">#${t.id}</span>
                ${t.priorityName ? `<span class="pill pill-neutral">${esc(t.priorityName)}</span>` : ''}
              </div>
              <span class="pill pill-sky">${esc(t.statusName)}</span>
            </div>

            <div class="ticket-title">${esc(t.name)}</div>
            ${t.descriptionPreview ? `<div class="ticket-desc">${esc(t.descriptionPreview)}</div>` : ''}

            <div class="ticket-meta-row">
              <div>
                ${t.serviceName ? `<div>${esc(t.serviceName)}</div>` : ''}
                ${t.creatorName ? `<div>Заявитель: ${esc(t.creatorName)}</div>` : ''}
              </div>
              <div class="badges-row">
                ${t.attachmentCount > 0 ? `<span class="pill pill-neutral">📎 ${t.attachmentCount}</span>` : ''}
                ${queued ? `<span class="pill pill-amber">В очереди: ${esc(queued.recordedAtText)}</span>` : ''}
                ${t.hasHadRepairedStatus ? `<span class="pill pill-emerald">${REPAIRED_STATUS_NAME}</span>` : ''}
              </div>
            </div>

            <div class="ticket-meta-row" style="border-top:1px solid var(--subtle-border);padding-top:6px;">
              <span style="color:${t.isOverdue ? 'var(--red)' : 'var(--text-tertiary)'};font-weight:${t.isOverdue ? '700' : '500'};">
                ${t.deadlineText ? (t.isOverdue ? `Просрочено (${esc(t.deadlineText)})` : `Срок: ${esc(t.deadlineText)}`) : 'Без срока'}
              </span>
              <span style="color:var(--text-tertiary);">${esc(t.changedText)}</span>
            </div>
          </button>
        `;
      }).join('')}
    </main>
  `;
}

function renderPhotoCategoryBlock(docKey, d) {
  const meta = PHOTO_DOC_TYPES[docKey];
  const pendingOfType = state.pendingPhotos.filter((p) => p.documentType === docKey);
  const serverOfType = d.attachments.filter((a) => PhotoDocumentTypeLock.detectTypeFromFileName(a.name) === docKey);
  const hasAny = pendingOfType.length > 0 || serverOfType.length > 0;

  let extrasHtml = '';
  if (docKey === 'AVR') {
    const hasCounter = TaskSaveValidator.isValidCounter(state.counterValue);
    const hasSerial = Boolean(state.serialNumber.trim());
    extrasHtml = `
      <div class="avr-metric-banner ${hasCounter ? 'ok' : 'warn'}">
        <div class="avr-metric-top">
          <span class="avr-metric-label">Счётчик копий</span>
          <div class="avr-metric-actions">
            ${pendingOfType.length > 0 ? `<button type="button" class="btn btn-soft btn-sm" id="avr-crop-btn">Область</button>` : ''}
            <button type="button" class="btn btn-outline-neutral btn-sm" id="avr-counter-edit-btn">${hasCounter ? 'Изменить' : 'Ввести'}</button>
          </div>
        </div>
        <div class="avr-metric-value">${hasCounter ? esc(groupThousands(state.counterValue)) : 'Не распознан'}</div>
        <div class="avr-metric-sub">
          ${hasCounter
            ? (state.counterSourceLabel === 'AUTO' ? 'Автоматически распознан на фото АВР' : 'Указано инженером')
            : 'Обязательно перед сохранением'}
        </div>
      </div>

      <div class="avr-metric-banner ${hasSerial ? 'ok' : ''}">
        <div class="avr-metric-top">
          <span class="avr-metric-label">Серийный номер (S/N)</span>
          <div class="avr-metric-actions">
            <button type="button" class="btn btn-soft btn-sm" id="serial-scan-btn">Сканировать</button>
            <button type="button" class="btn btn-outline-neutral btn-sm" id="serial-edit-btn">${hasSerial ? 'Изменить' : 'Ввести'}</button>
          </div>
        </div>
        <div class="avr-metric-value">${hasSerial ? esc(state.serialNumber) : 'Не указан'}</div>
        <div class="avr-metric-sub">${hasSerial ? 'Считан с АВР / шильдика (O -> 0)' : 'При необходимости отсканируйте шильдик или S/N'}</div>
      </div>
    `;
  }

  return `
    <div class="doc-category-box">
      <div class="doc-cat-header">
        <div>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <strong style="font-size:15px;">${esc(meta.shortTitle)}</strong>
            ${hasAny
              ? `<span class="pill pill-emerald">Приложено: ${pendingOfType.length + serverOfType.length}</span>`
              : (meta.isRequired ? '<span class="pill pill-amber">Обязательно</span>' : '<span class="pill pill-neutral">Необязательно</span>')}
          </div>
          <div style="font-size:12px;color:var(--text-secondary);margin-top:2px;">${esc(meta.description)}</div>
        </div>
        ${d.canAttachFiles ? `
          <button type="button" class="btn ${meta.isRequired ? 'btn-emerald' : 'btn-primary'} btn-sm" data-capture-type="${docKey}">
            📷 ${esc(meta.captureButtonLabel)}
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
                  <span class="thumb-size-badge">${formatKb(p.sizeBytes)}</span>
                  <button type="button" class="thumb-del-btn" data-remove-pending="${p.id}" title="Удалить">✕</button>
                </div>
                ${canChange
                  ? `<button type="button" class="btn btn-soft btn-sm" style="font-size:11px;min-height:28px;padding:3px 6px;" data-cycle-type="${p.id}">
                       Сменить (${PhotoDocumentTypeLock.formatRemainingMmSs(p.createdAtEpochMs)})
                     </button>`
                  : `<span class="pill pill-neutral" style="justify-content:center;font-size:11px;">Зафиксировано</span>`}
              </div>
            `;
          }).join('')}
        </div>
      ` : ''}

      ${serverOfType.length > 0 ? `
        <div class="badges-row">
          ${serverOfType.map((a) => `
            <button type="button" class="pill pill-sky" data-open-att="${esc(a.id)}">На сервере: ${esc(a.name)}</button>
          `).join('')}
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
      <div class="header-row">
        <div class="header-left">
          <button type="button" class="icon-btn-header" id="detail-back-btn" title="Назад">←</button>
          <div class="header-title-wrap">
            <div class="header-title">Заявка #${esc(state.currentTaskId)}</div>
            <div class="header-subtitle">${esc(d?.statusName || 'Загрузка...')}</div>
          </div>
        </div>
        <div class="header-actions">
          <button type="button" class="icon-btn-header" id="detail-refresh-btn" title="Обновить">↻</button>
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
  const readiness = TaskSaveValidator.evaluate({
    pendingPhotos: state.pendingPhotos,
    existingAttachments: d.attachments,
    counterValue: state.counterValue,
    hasChanges: computeHasChanges()
  });
  const otherAtts = d.attachments.filter((a) => !PhotoDocumentTypeLock.detectTypeFromFileName(a.name));
  const geo = state.geoSnapshot;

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

      <!-- 1. TicketInfoCard -->
      <section class="card ${d.isOverdue ? 'card-overdue' : ''}">
        <div class="badges-row" style="margin-bottom:8px;">
          <span class="pill pill-sky">${esc(d.statusName)}</span>
          ${d.priorityName ? `<span class="pill pill-neutral">${esc(d.priorityName)}</span>` : ''}
        </div>
        <div style="font-size:17px;font-weight:700;margin-bottom:6px;">${esc(d.name)}</div>
        ${d.description ? `<div style="font-size:14px;color:var(--text-secondary);white-space:pre-line;">${esc(d.description)}</div>` : ''}

        <div class="kv-table">
          ${d.addressText ? `
            <div class="kv-row" style="align-items:center;">
              <span class="kv-key">Адрес</span>
              <div style="flex:1;display:flex;justify-content:flex-end;align-items:center;gap:8px;flex-wrap:wrap;">
                <span style="text-align:right;font-weight:600;">${esc(d.addressText)}</span>
                <a class="btn btn-outline btn-sm" style="text-decoration:none;min-height:30px;padding:4px 10px;font-size:12px;"
                  href="https://maps.google.com/?q=${encodeURIComponent(d.addressText)}" target="_blank" rel="noopener">
                  На карте
                </a>
              </div>
            </div>
          ` : ''}
          ${d.serviceName ? `<div class="kv-row"><span class="kv-key">Сервис</span><span class="kv-val">${esc(d.serviceName)}</span></div>` : ''}
          ${d.creatorName ? `<div class="kv-row"><span class="kv-key">Заявитель</span><span class="kv-val">${esc(d.creatorName)}</span></div>` : ''}
          ${d.creatorPhone ? `<div class="kv-row"><span class="kv-key">Телефон</span><span class="kv-val"><a href="tel:${esc(d.creatorPhone)}" style="color:var(--brand-primary);font-weight:600;">${esc(d.creatorPhone)}</a></span></div>` : ''}
          ${d.createdText ? `<div class="kv-row"><span class="kv-key">Создана</span><span class="kv-val">${esc(d.createdText)}</span></div>` : ''}
          ${d.changedText ? `<div class="kv-row"><span class="kv-key">Изменена</span><span class="kv-val">${esc(d.changedText)}</span></div>` : ''}
          ${d.deadlineText ? `<div class="kv-row"><span class="kv-key">Срок</span><span class="kv-val" style="color:${d.isOverdue ? 'var(--red)' : 'inherit'};font-weight:${d.isOverdue ? '700' : '400'};">${esc(d.deadlineText)}</span></div>` : ''}
          ${d.executors ? `<div class="kv-row"><span class="kv-key">Исполнители</span><span class="kv-val">${esc(d.executors)}</span></div>` : ''}
        </div>
      </section>

      <!-- 2. QuickRepairedStatusCard -->
      <section class="card">
        <div class="card-title" style="margin-bottom:10px;">Выполнение и статус</div>
        ${d.isCurrentlyRepaired ? `
          <div class="banner banner-emerald" style="margin-bottom:10px;">Статус «${esc(d.repairedStatusName)}» уже установлен</div>
        ` : d.canSetRepaired ? `
          <button type="button" id="toggle-repaired-btn" class="repaired-toggle-card ${state.markAsRepaired ? 'checked' : 'unchecked'}" style="margin-bottom:10px;">
            <div>
              <div style="font-weight:700;font-size:15px;">
                ${state.markAsRepaired ? `Выбран статус: ${esc(d.repairedStatusName)}` : `Поставить статус «${esc(d.repairedStatusName)}»`}
              </div>
              <div style="font-size:12px;opacity:0.88;margin-top:2px;">
                ${state.markAsRepaired ? 'После сохранения заявка перейдёт на вкладку «Выполнено»' : 'Нажмите, чтобы отметить работу выполненной'}
              </div>
            </div>
            ${state.markAsRepaired ? '<span style="font-size:20px;font-weight:800;">✓</span>' : ''}
          </button>
        ` : d.repairedUnavailableReason ? `
          <div class="banner banner-warn" style="margin-bottom:10px;">${esc(d.repairedUnavailableReason)}</div>
        ` : ''}

        ${d.canComment ? `
          <div class="field-group" style="margin-bottom:0;">
            <label class="field-label" for="comment-textarea">
              ${state.markAsRepaired && d.isCommentRequiredForRepaired ? 'Комментарий (обязательно)' : 'Комментарий к заявке (необязательно)'}
            </label>
            <div class="textarea-box">
              <textarea id="comment-textarea" placeholder="Опишите выполненные работы...">${esc(state.commentText)}</textarea>
            </div>
          </div>
        ` : ''}
      </section>

      <!-- 3. AttachmentsCard -->
      <section class="card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
          <div class="card-title">Документы и фотоотчёт</div>
          <span class="pill pill-neutral">${state.pendingPhotos.length + d.attachments.length}</span>
        </div>

        ${d.canAttachFiles ? `
          <div class="doc-buttons-grid">
            <button type="button" class="btn btn-primary" id="take-photo-btn">📷 Сделать фото</button>
            <button type="button" class="btn btn-outline" id="pick-gallery-btn">🖼 Галерея</button>
          </div>
        ` : ''}

        ${renderPhotoCategoryBlock('AVR', d)}
        ${renderPhotoCategoryBlock('TEST_LIST', d)}
        ${renderPhotoCategoryBlock('CONFIG_LIST', d)}

        ${otherAtts.length > 0 ? `
          <div style="margin-top:8px;">
            <div style="font-size:13px;font-weight:700;margin-bottom:6px;">Прочие вложения в заявке (${otherAtts.length})</div>
            <div class="badges-row">
              ${otherAtts.map((a) => `<button type="button" class="pill pill-neutral" data-open-att="${esc(a.id)}">📎 ${esc(a.name)}</button>`).join('')}
            </div>
          </div>
        ` : ''}
      </section>

      <!-- 4. HistoryCard (collapsed by default) -->
      ${d.history.length > 0 ? `
        <section class="card">
          <button type="button" class="collapse-header" id="toggle-history-btn">
            <span class="card-title">История (${d.history.length})</span>
            <span style="color:var(--text-secondary);font-weight:700;">${state.isHistoryExpanded ? '▲' : '▼'}</span>
          </button>
          ${state.isHistoryExpanded ? `
            <div style="display:flex;flex-direction:column;gap:8px;margin-top:12px;">
              ${d.history.map((h) => `
                <div class="history-item">
                  <div style="display:flex;justify-content:space-between;gap:8px;font-size:12px;color:var(--text-tertiary);">
                    <strong>${esc(h.editorName)}</strong>
                    <span>${esc(h.dateText)}</span>
                  </div>
                  ${h.statusName ? `<div><span class="pill pill-sky">${esc(h.statusName)}</span></div>` : ''}
                  ${h.comment ? `<div style="white-space:pre-line;">${esc(h.comment)}</div>` : ''}
                  ${h.addedFiles.length ? `<div style="font-size:12px;color:var(--brand-primary);">+ ${esc(h.addedFiles.join(', '))}</div>` : ''}
                </div>
              `).join('')}
            </div>
          ` : ''}
        </section>
      ` : ''}

      <!-- 5. GeolocationCard (collapsed by default, NO Координаты / На карте action buttons) -->
      <section class="card">
        <div class="collapse-header">
          <button type="button" id="toggle-geo-btn" style="flex:1;display:flex;align-items:center;justify-content:space-between;text-align:left;gap:8px;">
            <div>
              <div class="card-title">Геолокация на объекте</div>
              <div style="font-size:12px;color:var(--text-secondary);margin-top:2px;">
                ${state.geoLoading ? 'Определение координат...' : (geo?.fullAddress || 'Нажмите для просмотра адреса и источника')}
              </div>
            </div>
            <span style="color:var(--text-secondary);font-weight:700;">${state.isGeoExpanded ? '▲' : '▼'}</span>
          </button>
          <button type="button" class="btn btn-soft btn-sm" id="refresh-geo-btn" title="Обновить гео">↻</button>
        </div>

        ${state.isGeoExpanded ? `
          <div style="margin-top:10px;">
            ${state.geoError ? `<div class="banner banner-error">${esc(state.geoError)}</div>` : ''}
            ${geo ? `
              <div class="banner banner-sky" style="margin-bottom:8px;">
                <strong>${esc(geo.placeName || 'Адрес объекта')}</strong>
                <span>${esc(geo.fullAddress || 'Адрес не определён (координаты сохранены)')}</span>
              </div>
              <div class="geo-tiles">
                <div class="geo-tile">
                  <div class="geo-tile-k">Координаты</div>
                  <div class="geo-tile-v">${geo.latitude.toFixed(6)}, ${geo.longitude.toFixed(6)}</div>
                </div>
                <div class="geo-tile">
                  <div class="geo-tile-k">Точность</div>
                  <div class="geo-tile-v">±${Math.round(geo.accuracyMeters || 0)} м - ${esc(accuracyQualityLabel(geo.accuracyMeters))}</div>
                </div>
                <div class="geo-tile">
                  <div class="geo-tile-k">Время фиксации</div>
                  <div class="geo-tile-v">${esc(geo.capturedAtText)}</div>
                </div>
                <div class="geo-tile">
                  <div class="geo-tile-k">Подъезд / дом</div>
                  <div class="geo-tile-v">${esc([geo.houseNumber, geo.entrance ? `подъезд ${geo.entrance}` : ''].filter(Boolean).join(', ') || 'Уточняется')}</div>
                </div>
                <div class="geo-tile full">
                  <div class="geo-tile-k">Источник сигнала</div>
                  <div class="geo-tile-v">${esc(geo.sourceLabel)}${geo.geocoderProvider ? ` (${esc(geo.geocoderProvider)})` : ''}</div>
                </div>
              </div>
            ` : '<div style="font-size:13px;color:var(--text-secondary);">Геолокация ещё не получена</div>'}
          </div>
        ` : ''}
      </section>
    </main>

    <!-- Bottom Sticky Readiness & Save Bar -->
    <div class="sticky-save-bar">
      <div class="sticky-save-inner">
        ${state.saveActionMessage ? `<div style="font-size:12px;color:var(--red);font-weight:600;">${esc(state.saveActionMessage)}</div>` : ''}
        <div class="readiness-row">
          <span class="pill ${readiness.hasAvr ? 'pill-emerald' : 'pill-amber'}">${readiness.hasAvr ? '✓' : '!'} АВР</span>
          <span class="pill ${readiness.hasTestList ? 'pill-emerald' : 'pill-amber'}">${readiness.hasTestList ? '✓' : '!'} Тест-лист</span>
          <span class="pill ${readiness.hasValidCounter ? 'pill-emerald' : 'pill-amber'}">
            ${readiness.hasValidCounter ? `✓ Счётчик: ${esc(groupThousands(state.counterValue))}` : '! Счётчик'}
          </span>
        </div>
        <button type="button" id="save-ticket-btn" class="btn btn-lg btn-full ${state.markAsRepaired ? 'btn-emerald' : 'btn-primary'}"
          ${(!readiness.isReadyToSave || state.isSaving) ? 'disabled' : ''}>
          ${state.isSaving ? 'Сохранение...' : (queued ? 'Обновить очередь' : 'Сохранить')}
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

  if (m.kind === 'PHOTO_REVIEW') {
    const imgUrl = m.previewUrls[m.selectedVariant];
    modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-sheet">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong style="font-size:17px;">Проверка скана и выбор формата</strong>
            <button type="button" id="modal-cancel-photo" style="font-size:20px;padding:4px;">✕</button>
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
                <span>${m.selectedDocType === meta.key ? '✓' : ''}</span>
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
    modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-sheet">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong style="font-size:17px;">Счётчик копий (АВР)</strong>
            <button type="button" id="close-counter-modal" style="font-size:20px;">✕</button>
          </div>
          ${m.hint ? `<div class="banner banner-warn">${esc(m.hint)}</div>` : ''}
          <div class="input-box">
            <input id="manual-counter-input" type="text" inputmode="numeric" placeholder="Например: 2320" value="${esc(m.value)}">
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
      state.counterValue = clean;
      state.counterSourceLabel = clean ? 'MANUAL' : '';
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
            <button type="button" id="close-crop-modal" style="font-size:20px;">✕</button>
          </div>
          <div style="font-size:13px;color:var(--text-secondary);">Проведите пальцем по фото, чтобы выделить строку со счётчиком.</div>
          <div class="crop-stage" id="crop-stage">
            <img src="${esc(m.photoUrl)}" alt="АВР">
            <div class="crop-rect" style="left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%;"></div>
          </div>
          <div style="display:flex;gap:8px;justify-content:flex-end;">
            <button type="button" class="btn btn-outline-neutral" id="cancel-crop-btn">Отмена</button>
            <button type="button" class="btn btn-primary" id="apply-crop-btn" ${m.recognizing ? 'disabled' : ''}>
              ${m.recognizing ? 'Распознавание...' : 'Распознать цифры'}
            </button>
          </div>
        </div>
      </div>
    `;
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
    modalRoot.innerHTML = `
      <div class="modal-backdrop">
        <div class="modal-sheet">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <strong style="font-size:17px;">Серийный номер (S/N)</strong>
            <button type="button" id="close-sn-modal" style="font-size:20px;">✕</button>
          </div>
          <div style="font-size:12px;color:var(--text-secondary);">Буквы O автоматически заменяются на цифру 0.</div>
          <div class="input-box">
            <input id="manual-sn-input" type="text" autocapitalize="characters" placeholder="Например: CNG9D4V0G3" value="${esc(m.value)}">
          </div>
          <div style="display:flex;gap:8px;justify-content:flex-end;">
            <button type="button" class="btn btn-soft" id="open-sn-scanner-from-manual">Сканер</button>
            <button type="button" class="btn btn-primary" id="save-sn-btn">Сохранить</button>
          </div>
        </div>
      </div>
    `;
    const inputEl = modalRoot.querySelector('#manual-sn-input');
    inputEl.focus();
    modalRoot.querySelector('#close-sn-modal').onclick = () => { state.modal = null; renderModal(); };
    modalRoot.querySelector('#open-sn-scanner-from-manual').onclick = openSerialCameraScanner;
    modalRoot.querySelector('#save-sn-btn').onclick = () => {
      state.serialNumber = normalizePrinterSerial(inputEl.value);
      state.serialSourceLabel = state.serialNumber ? 'MANUAL' : '';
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
            <button type="button" id="close-scan-modal" style="font-size:20px;">✕</button>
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
        state.serialNumber = normalizePrinterSerial(m.foundSerial);
        state.serialSourceLabel = 'SCANNER';
      }
      stopSerialScannerModal();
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
            <button type="button" id="close-preview-modal" style="font-size:20px;">✕</button>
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
    form?.addEventListener('submit', handleLoginSubmit);
    return;
  }

  if (state.screen === 'LIST') {
    const searchEl = document.getElementById('search-input');
    searchEl?.addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      const pos = e.target.selectionStart;
      render();
      const restored = document.getElementById('search-input');
      if (restored) {
        restored.focus();
        try { restored.setSelectionRange(pos, pos); } catch {}
      }
    });

    document.querySelectorAll('[data-tab]').forEach((b) => {
      b.addEventListener('click', () => {
        state.selectedTab = b.dataset.tab;
        render();
      });
    });

    document.getElementById('list-refresh-btn')?.addEventListener('click', () => loadTickets(true));
    document.getElementById('retry-list-btn')?.addEventListener('click', () => loadTickets(true));
    document.getElementById('sync-outbox-btn')?.addEventListener('click', syncOutboxWithUi);
    document.getElementById('logout-btn')?.addEventListener('click', () => {
      if (confirm('Выйти из аккаунта IntraService?')) {
        repo.logoutImmediate();
        state.screen = 'LOGIN';
        render();
      }
    });

    document.querySelectorAll('[data-task-id]').forEach((card) => {
      card.addEventListener('click', () => {
        openTicketDetail(Number(card.dataset.taskId));
      });
    });
    return;
  }

  if (state.screen === 'DETAIL') {
    document.getElementById('detail-back-btn')?.addEventListener('click', () => {
      revokePendingUrls();
      state.screen = 'LIST';
      state.tickets = repo.getCachedTickets();
      render();
    });
    document.getElementById('detail-refresh-btn')?.addEventListener('click', () => openTicketDetail(state.currentTaskId));
    document.getElementById('detail-retry-btn')?.addEventListener('click', () => openTicketDetail(state.currentTaskId));

    document.getElementById('toggle-repaired-btn')?.addEventListener('click', () => {
      state.markAsRepaired = !state.markAsRepaired;
      render();
    });

    document.getElementById('comment-textarea')?.addEventListener('input', (e) => {
      state.commentText = e.target.value;
      // Update Save button enablement dynamically without re-rendering textarea
      const saveBtn = document.getElementById('save-ticket-btn');
      if (saveBtn && state.detail) {
        const ready = TaskSaveValidator.evaluate({
          pendingPhotos: state.pendingPhotos,
          existingAttachments: state.detail.attachments,
          counterValue: state.counterValue,
          hasChanges: computeHasChanges()
        }).isReadyToSave;
        saveBtn.disabled = !ready || state.isSaving;
      }
    });

    document.getElementById('take-photo-btn')?.addEventListener('click', () => triggerPhotoInput({ preferCamera: true, preselectedType: null }));
    document.getElementById('pick-gallery-btn')?.addEventListener('click', () => triggerPhotoInput({ preferCamera: false, preselectedType: null }));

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
    document.getElementById('avr-counter-edit-btn')?.addEventListener('click', () => openManualCounterModal());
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
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  repo.onUnauthorized = () => {
    state.screen = 'LOGIN';
    state.forcedLogoutMessage = 'Сессия истекла. Войдите повторно.';
    render();
  };
  repo.onOutboxSynced = ({ movedToRepairedTab }) => {
    if (movedToRepairedTab) state.selectedTab = 'HAD_REPAIRED';
  };

  window.addEventListener('online', () => {
    if (repo.session && state.outboxCount > 0) {
      syncOutboxWithUi();
    }
  });

  await verifyLocationGate();
  await refreshOutboxState();

  if (repo.session && state.locationStatus === 'READY') {
    state.screen = 'LIST';
    render();
    loadTickets(false);
  } else {
    if (repo.session && state.locationStatus !== 'READY') {
      // Prompt fresh geo check once
      state.screen = 'LOGIN';
    }
    render();
  }

  autoRefreshTimer = setInterval(() => {
    if (state.screen === 'LIST' && repo.session && !state.listLoading && !state.listRefreshing) {
      loadTickets(false);
    }
  }, AUTO_REFRESH_INTERVAL_MS);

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
