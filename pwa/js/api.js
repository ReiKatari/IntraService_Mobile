import { APP_VERSION, FIXED_BASE_URL, REPAIRED_STATUS_KEYWORD, REPAIRED_STATUS_NAME } from './constants.js';
import {
  buildDeferredPhotoName,
  buildOnlinePhotoName,
  buildSubmissionComment,
  encodeBasicAuth,
  enrichToStatuses,
  extractFileTokensFromRaw,
  extractRawTaskAddress,
  extractTicketAddress,
  findBestRepairedTarget,
  formatApiDateTime,
  formatLocalDateTime,
  isAllowedListStatusName,
  isDirectRepairedEligibleStatus,
  isOverdueDate,
  isVpnBlockedHttpStatus,
  mergeActiveWithAppCompletedRepaired,
  parseAttachments,
  parseLifetimeEvent,
  parsePaginator,
  prioritizeStatusTransitions,
  stripHtmlToText
} from './formatters.js';
import { reverseGeocodeSnapshot } from './geo.js';
import { StorageService } from './storage.js';

export class IntraApiError extends Error {
  constructor(message, { status = 0, isNetwork = false, isUnauthorized = false, isVpnSuspected = false } = {}) {
    super(message);
    this.status = status;
    this.isNetwork = isNetwork;
    this.isUnauthorized = isUnauthorized;
    this.isVpnSuspected = isVpnSuspected;
  }
}

export class IntraRepository {
  constructor() {
    this.session = StorageService.loadSession();
    this.statusesCache = [];
    this.isSyncingOutbox = false;
    this.onUnauthorized = null;
    this.onOutboxSynced = null;
  }

  _headers(explicitAuth = null, extra = {}) {
    const authHeader = explicitAuth ||
      (this.session ? encodeBasicAuth(this.session.login, this.session.password) : null);
    if (!authHeader) {
      throw new IntraApiError('Требуется авторизация', { status: 401, isUnauthorized: true });
    }
    return {
      Authorization: authHeader,
      'Device-Name': 'iOS Safari PWA',
      'Device-Version': APP_VERSION,
      Accept: 'application/json',
      ...extra
    };
  }

  async _request(path, { method = 'GET', explicitAuth = null, body = null, headers = {}, timeoutMs = 10000 } = {}) {
    const url = `${FIXED_BASE_URL}/${path.replace(/^\/+/, '')}`;
    const canRetry = !(body instanceof FormData);
    const maxAttempts = canRetry ? 2 : 1;
    let lastErr = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const attemptTimeout = attempt === 1 ? timeoutMs : Math.max(timeoutMs, 14000);
      const timer = setTimeout(() => controller.abort(), attemptTimeout);
      try {
        const resp = await fetch(url, {
          method,
          mode: 'cors',
          credentials: 'omit',
          cache: 'no-store',
          headers: this._headers(explicitAuth, headers),
          body,
          signal: controller.signal
        });
        if (resp.status === 401 && !explicitAuth && this.session) {
          this.logoutImmediate();
          if (this.onUnauthorized) this.onUnauthorized();
          throw new IntraApiError('Сессия истекла (401). Войдите повторно.', { status: 401, isUnauthorized: true });
        }
        const ct = resp.headers.get('Content-Type') || '';
        if (isVpnBlockedHttpStatus(resp.status, ct)) {
          if (attempt < maxAttempts) continue;
          throw new IntraApiError(
            `Сервер ${FIXED_BASE_URL} заблокирован или недоступен (HTTP ${resp.status}). Проверьте VPN (добавьте intra.lantaservice.com в исключения).`,
            { status: resp.status, isNetwork: true, isVpnSuspected: true }
          );
        }
        return resp;
      } catch (err) {
        if (err instanceof IntraApiError) {
          lastErr = err;
          if (!err.isNetwork || attempt >= maxAttempts) throw err;
          continue;
        }
        if (attempt < maxAttempts && navigator.onLine !== false) {
          lastErr = err;
          continue;
        }
        if (navigator.onLine === false) {
          throw new IntraApiError('Нет подключения к интернету', { isNetwork: true });
        }
        throw new IntraApiError(
          'Сервер intra.lantaservice.com не отвечает. Если включён VPN, добавьте домен intra.lantaservice.com в исключения VPN или временно отключите VPN.',
          { isNetwork: true, isVpnSuspected: true }
        );
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr || new IntraApiError('Ошибка сети', { isNetwork: true });
  }

  async login(rawLogin, password, rememberMe = true) {
    const cleanLogin = String(rawLogin || '').trim();
    if (!cleanLogin || !password) {
      throw new IntraApiError('Укажите логин или E-mail и пароль');
    }

    const candidates = [];
    const hinted = StorageService.loadAuthHint(cleanLogin);
    if (hinted && hinted !== cleanLogin) {
      candidates.push({ login: hinted, isEmailFallback: false });
    }
    candidates.push({ login: cleanLogin, isEmailFallback: false });
    if (cleanLogin.includes('@')) {
      const localPart = cleanLogin.split('@')[0].trim();
      if (localPart && !candidates.some((c) => c.login === localPart)) {
        candidates.push({ login: localPart, isEmailFallback: true });
      }
    }

    let lastStatus = 0;
    for (const candidateObj of candidates) {
      const candidate = candidateObj.login;
      const auth = encodeBasicAuth(candidate, password);
      const resp = await this._request('api/user?getcurrentuserinfo=true', { explicitAuth: auth });
      lastStatus = resp.status;
      if (resp.ok) {
        const user = await resp.json();
        if (user.IsArchive) {
          throw new IntraApiError('Учётная запись заблокирована (архивная)');
        }
        if (candidateObj.isEmailFallback && user.Email && user.Email.trim().toLowerCase() !== cleanLogin.toLowerCase()) {
          throw new IntraApiError('Неверный логин или пароль', { status: 401 });
        }
        const effectiveLogin = (user.Login && String(user.Login).trim()) ? String(user.Login).trim() : candidate;
        StorageService.saveAuthHint(cleanLogin, effectiveLogin);
        const session = {
          userId: user.Id,
          login: effectiveLogin,
          password,
          displayName: user.Name || effectiveLogin,
          email: user.Email || null,
          phone: user.MobilePhone || user.Phone || null,
          position: user.Position || null,
          roleType: user.RoleType ?? null
        };
        this.session = session;
        StorageService.saveSession(session);
        StorageService.saveRememberedCredentials(cleanLogin, password, rememberMe);
        return session;
      }
      if (resp.status !== 401 && resp.status !== 403) {
        throw new IntraApiError(`Ошибка сервера авторизации (HTTP ${resp.status})`, { status: resp.status });
      }
    }
    throw new IntraApiError('Неверный логин или пароль', { status: lastStatus || 401 });
  }

  logoutImmediate() {
    this.session = null;
    StorageService.clearSession();
  }

  getCachedTickets() {
    if (!this.session) return [];
    const base = StorageService.loadTicketCache(this.session.userId);
    const completed = StorageService.loadAppCompletedRepaired(this.session.userId);
    return mergeActiveWithAppCompletedRepaired(base, completed);
  }

  async _ensureStatuses() {
    if (this.statusesCache.length > 0) return this.statusesCache;
    try {
      const resp = await this._request('api/taskstatus');
      if (resp.ok) {
        const list = await resp.json();
        if (Array.isArray(list)) this.statusesCache = list;
      }
    } catch {
      // Optional
    }
    return this.statusesCache;
  }

  async loadOpenTickets() {
    if (!this.session) throw new IntraApiError('Требуется авторизация', { status: 401 });
    const statuses = await this._ensureStatuses();
    const targetIds = statuses
      .filter((s) => isAllowedListStatusName(s.Name))
      .map((s) => s.Id);

    const statusParam = targetIds.length > 0 ? `&StatusIds=${encodeURIComponent(targetIds.join(','))}` : '';
    const allTasks = [];
    let allStatuses = [...statuses];
    let page = 1;
    let totalPages = 1;

    do {
      const path = `api/task?ExecutorIds=${this.session.userId}${statusParam}&include=status,priority,service&sort=${encodeURIComponent('Changed desc')}&pagesize=200&page=${page}`;
      const resp = await this._request(path);
      if (!resp.ok) {
        throw new IntraApiError(`Не удалось загрузить заявки (HTTP ${resp.status})`, { status: resp.status });
      }
      const data = await resp.json();
      if (Array.isArray(data.Statuses) && data.Statuses.length > 0) {
        allStatuses = data.Statuses;
        this.statusesCache = data.Statuses;
      }
      const list = Array.isArray(data.Tasks) ? data.Tasks : [];
      allTasks.push(...list);
      const paginator = parsePaginator(data.Paginator);
      totalPages = Math.min(8, Math.max(1, Number(paginator?.PageCount || 1)));
      page += 1;
    } while (page <= totalPages);

    const statusById = new Map(allStatuses.map((s) => [s.Id, s]));
    const activeItems = [];
    const seenIds = new Set();

    const historyMap = StorageService.loadRepairedHistoryMap(this.session.userId);
    const repairedIds = new Set(
      allStatuses
        .filter((s) => String(s.Name || '').toLowerCase().includes(REPAIRED_STATUS_KEYWORD))
        .map((s) => s.Id)
    );

    for (const t of allTasks) {
      if (!t || seenIds.has(t.Id)) continue;
      seenIds.add(t.Id);
      const stObj = t.StatusId != null ? statusById.get(t.StatusId) : null;
      const stName = String(t.StatusName || stObj?.Name || '').trim();
      if (!isAllowedListStatusName(stName)) continue;
      if (t.StatusIsFinal || stObj?.IsFinal || (t.Closed && String(t.Closed).trim())) continue;

      const attachments = parseAttachments(t);
      const rawDesc = stripHtmlToText(t.Description || '');
      const preview = rawDesc.length > 140 ? `${rawDesc.slice(0, 140)}...` : rawDesc;
      const isCurRep = stName.toLowerCase().includes(REPAIRED_STATUS_KEYWORD) || repairedIds.has(t.StatusId);
      const cacheKey = `${t.Id}|${String(t.Changed || '')}`;
      const cachedHad = historyMap[cacheKey] === true;

      activeItems.push({
        id: t.Id,
        name: String(t.Name || `Заявка #${t.Id}`).trim(),
        descriptionPreview: preview,
        statusId: t.StatusId ?? null,
        statusName: stName,
        priorityId: t.PriorityId ?? null,
        priorityName: String(t.PriorityName || '').trim(),
        serviceName: String(t.ServiceName || '').trim(),
        creatorName: String(t.Creator || '').trim(),
        createdText: formatApiDateTime(t.Created),
        changedText: formatApiDateTime(t.Changed),
        changedRaw: String(t.Changed || ''),
        deadlineText: formatApiDateTime(t.Deadline),
        isOverdue: Boolean(t.ResolutionOverdue) || isOverdueDate(t.Deadline),
        attachmentCount: attachments.length,
        hasHadRepairedStatus: Boolean(isCurRep || cachedHad),
        isLifetimeChecked: Boolean(isCurRep || (cacheKey in historyMap))
      });
    }

    StorageService.saveTicketCache(this.session.userId, activeItems);
    const completed = StorageService.loadAppCompletedRepaired(this.session.userId);
    return mergeActiveWithAppCompletedRepaired(activeItems, completed);
  }

  async resolveRepairedHistoryForTickets(items) {
    if (!this.session || !Array.isArray(items) || items.length === 0) return null;
    const statuses = await this._ensureStatuses();
    const repairedIds = new Set(
      statuses
        .filter((s) => String(s.Name || '').toLowerCase().includes(REPAIRED_STATUS_KEYWORD))
        .map((s) => s.Id)
    );
    const historyMap = StorageService.loadRepairedHistoryMap(this.session.userId);
    const pending = items.filter((it) => !it.hasHadRepairedStatus && !it.isLifetimeChecked).slice(0, 40);
    if (pending.length === 0) return null;

    let changedAny = false;
    const concurrency = 5;
    for (let i = 0; i < pending.length; i += concurrency) {
      const batch = pending.slice(i, i + concurrency);
      await Promise.all(batch.map(async (it) => {
        try {
          const resp = await this._request(`api/tasklifetime?taskid=${it.id}&include=status&pagesize=100&page=1`, { timeoutMs: 8000 });
          if (!resp.ok) return;
          const body = await resp.json();
          const stList = Array.isArray(body?.Statuses) ? body.Statuses : [];
          for (const s of stList) {
            if (String(s.Name || '').toLowerCase().includes(REPAIRED_STATUS_KEYWORD)) repairedIds.add(s.Id);
          }
          const rows = Array.isArray(body?.TaskLifetimes) ? body.TaskLifetimes : [];
          const hit = rows.some((ev) => {
            const stId = ev?.StatusId != null ? Number(ev.StatusId) : null;
            const stN = String(ev?.StatusName || ev?.Status || '').toLowerCase();
            return (stId != null && repairedIds.has(stId)) || stN.includes(REPAIRED_STATUS_KEYWORD);
          });
          historyMap[`${it.id}|${it.changedRaw || ''}`] = hit;
          changedAny = true;
        } catch {
          // Non-fatal
        }
      }));
    }
    if (!changedAny) return null;
    StorageService.saveRepairedHistoryMap(this.session.userId, historyMap);
    const refreshed = items.map((it) => {
      const key = `${it.id}|${it.changedRaw || ''}`;
      if (key in historyMap) {
        return {
          ...it,
          hasHadRepairedStatus: Boolean(it.hasHadRepairedStatus || historyMap[key]),
          isLifetimeChecked: true
        };
      }
      return it;
    });
    StorageService.saveTicketCache(this.session.userId, refreshed);
    return refreshed;
  }

  async loadTicketDetail(taskId) {
    if (!this.session) throw new IntraApiError('Требуется авторизация', { status: 401 });
    const [detailResp, lifeResp] = await Promise.all([
      this._request(`api/task/${taskId}?include=status,priority,service,usertaskrights`),
      this._request(`api/tasklifetime?taskid=${taskId}&include=status,priority,service&lastcommentsontop=true&pagesize=100&page=1`).catch(() => null)
    ]);

    if (!detailResp.ok) {
      throw new IntraApiError(`Ошибка загрузки заявки #${taskId} (HTTP ${detailResp.status})`, { status: detailResp.status });
    }
    const rawDetail = await detailResp.json();
    const taskObj = rawDetail?.Task ? rawDetail.Task : rawDetail;
    const statuses = Array.isArray(rawDetail?.Statuses) && rawDetail.Statuses.length > 0
      ? rawDetail.Statuses
      : await this._ensureStatuses();
    if (statuses.length > 0) this.statusesCache = statuses;

    const statusById = new Map(statuses.map((s) => [s.Id, s]));
    const rights = rawDetail?.UserTaskRights || null;
    const rawToStatuses = Array.isArray(rights?.ToStatuses) ? rights.ToStatuses : [];
    const toStatuses = enrichToStatuses(rawToStatuses, statusById);

    const targetFromRights = toStatuses.length > 0 ? findBestRepairedTarget(toStatuses) : null;
    const targetFromCatalog = findBestRepairedTarget(statuses);
    const repairedTarget = targetFromRights || targetFromCatalog;

    const statusEditable = rights ? (Number(rights.Status || 0) & 1) !== 0 : true;
    const canAttachFiles = rights ? (Number(rights.Files || 0) & 1) !== 0 : true;
    const commentRight = rights ? Number(rights.Comment || 0) : 0;
    const canComment = !rights || (commentRight & 1) !== 0 || commentRight === 0;

    const statusName = String(taskObj.StatusName || statusById.get(taskObj.StatusId)?.Name || '').trim();
    const isCurrentlyRepaired = statusName.toLowerCase().includes(REPAIRED_STATUS_KEYWORD) ||
      (repairedTarget != null && taskObj.StatusId === repairedTarget.Id);
    const isEligibleDirect = isDirectRepairedEligibleStatus(statusName);

    let repairedUnavailableReason = null;
    if (!isCurrentlyRepaired) {
      if (!repairedTarget) {
        repairedUnavailableReason = 'В системе не найден статус «Починил»';
      } else if (!statusEditable) {
        repairedUnavailableReason = 'У текущего пользователя нет прав на смену статуса';
      } else if (rights && toStatuses.length > 0 && !targetFromRights && !isEligibleDirect) {
        repairedUnavailableReason = `Перевод в статус «Починил» недоступен из текущего статуса «${statusName}»`;
      }
    }

    const canSetRepaired = Boolean(
      !isCurrentlyRepaired &&
      repairedTarget &&
      statusEditable &&
      (isEligibleDirect || !(rights && toStatuses.length > 0 && !targetFromRights))
    );
    const availableTransitions = prioritizeStatusTransitions(
      toStatuses.filter((s) => (
        s.Id !== taskObj.StatusId &&
        !String(s.Name || '').toLowerCase().includes(REPAIRED_STATUS_KEYWORD) &&
        String(s.Name || '').trim().length > 0
      ))
    );
    const fullStatusObj = repairedTarget ? statusById.get(repairedTarget.Id) : null;
    const isCommentRequiredForRepaired = Boolean(fullStatusObj?.IsCommentRequired);

    const history = [];
    if (lifeResp && lifeResp.ok) {
      try {
        const lifeData = await lifeResp.json();
        const items = Array.isArray(lifeData?.TaskLifetimes) ? lifeData.TaskLifetimes : [];
        for (const ev of items) {
          const parsedEv = parseLifetimeEvent(ev, statusById);
          if (parsedEv) history.push(parsedEv);
        }
      } catch {
        // Ignore malformed lifetime payload
      }
    }

    const localCompleted = StorageService.loadAppCompletedRepaired(this.session.userId);
    const hasLocalRepaired = localCompleted.some((t) => t.id === taskId);
    const hasHistoryRepaired = history.some((h) => h.statusName.toLowerCase().includes('починил'));

    const plainDesc = stripHtmlToText(taskObj.Description || '');
    const rawAddr = extractRawTaskAddress(taskObj);
    const addressText = extractTicketAddress(rawAddr, plainDesc, taskObj.Name || '');

    return {
      id: taskObj.Id || taskId,
      name: String(taskObj.Name || `Заявка #${taskId}`).trim(),
      description: plainDesc,
      statusId: taskObj.StatusId ?? null,
      statusName,
      priorityName: String(taskObj.PriorityName || '').trim(),
      serviceName: String(taskObj.ServiceName || '').trim(),
      creatorName: String(taskObj.Creator || '').trim(),
      creatorPhone: taskObj.CreatorMobilePhone || taskObj.CreatorPhone || null,
      executors: String(taskObj.Executors || '').trim(),
      createdText: formatApiDateTime(taskObj.Created),
      changedText: formatApiDateTime(taskObj.Changed),
      deadlineText: formatApiDateTime(taskObj.Deadline),
      isOverdue: Boolean(taskObj.ResolutionOverdue) || isOverdueDate(taskObj.Deadline),
      isCurrentlyRepaired,
      hasHadRepairedStatus: isCurrentlyRepaired || hasLocalRepaired || hasHistoryRepaired,
      canSetRepaired,
      repairedStatusId: repairedTarget?.Id ?? null,
      repairedStatusName: repairedTarget?.Name || REPAIRED_STATUS_NAME,
      isCommentRequiredForRepaired,
      repairedUnavailableReason,
      canAttachFiles,
      canComment,
      attachments: parseAttachments(taskObj),
      history,
      addressText,
      availableTransitions
    };
  }

  async transitionTicketStatus(taskId, targetStatusId, comment = null) {
    if (!this.session) throw new IntraApiError('Требуется авторизация', { status: 401 });
    const statusObj = (this.statusesCache || []).find((s) => s.Id === targetStatusId);
    const effectiveComment = (comment && String(comment).trim())
      ? String(comment).trim()
      : (statusObj?.IsCommentRequired ? 'Перевод статуса инженером' : null);
    const putResp = await this._request(`api/task/${taskId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ StatusId: targetStatusId, FileTokens: null, Comment: effectiveComment }),
      timeoutMs: 25000
    });
    if (!putResp.ok) {
      let errMsg = `Не удалось сменить статус (HTTP ${putResp.status})`;
      try {
        const errJson = await putResp.json();
        if (errJson?.Message) errMsg = errJson.Message;
      } catch {}
      throw new IntraApiError(errMsg, { status: putResp.status });
    }
  }

  async fetchAttachmentBlobUrl(fileId) {
    const resp = await this._request(`api/taskfile/${encodeURIComponent(fileId)}`, {
      headers: { Accept: '*/*' }
    });
    if (!resp.ok) {
      throw new IntraApiError(`Ошибка загрузки файла (HTTP ${resp.status})`, { status: resp.status });
    }
    const blob = await resp.blob();
    return URL.createObjectURL(blob);
  }

  async _uploadFilesAndPutTask({ taskId, newStatusId, commentText, photos, availableTransitions = [], currentStatusId = null }) {
    let fileTokens = null;
    if (Array.isArray(photos) && photos.length > 0) {
      const formData = new FormData();
      photos.forEach((p, idx) => {
        const blob = p.blob instanceof Blob ? p.blob : new Blob([p.blob], { type: 'image/jpeg' });
        const filename = `${p.nameWithoutExt}.jpg`;
        formData.append(`file${idx}`, blob, filename);
        formData.append(`file${idx}Name`, p.nameWithoutExt);
      });
      const uploadResp = await this._request('api/TaskFile', {
        method: 'POST',
        body: formData,
        timeoutMs: 45000
      });
      if (!uploadResp.ok) {
        const isRecoverable = [408, 429].includes(uploadResp.status) || uploadResp.status >= 500;
        throw new IntraApiError(`Ошибка загрузки фото (HTTP ${uploadResp.status})`, {
          status: uploadResp.status,
          isNetwork: isRecoverable
        });
      }
      const rawBody = await uploadResp.text();
      fileTokens = extractFileTokensFromRaw(rawBody);
      if (!fileTokens) {
        throw new IntraApiError('Сервер не вернул FileTokens после загрузки фото');
      }
    }

    const payload = {
      StatusId: newStatusId ?? null,
      FileTokens: fileTokens || null,
      Comment: commentText && String(commentText).trim() ? String(commentText).trim() : null
    };

    const putResp = await this._request(`api/task/${taskId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      timeoutMs: 30000
    });

    if (!putResp.ok) {
      if (newStatusId != null && [400, 403].includes(putResp.status) && Array.isArray(availableTransitions) && availableTransitions.length > 0) {
        const prioritized = prioritizeStatusTransitions(availableTransitions);
        const step = prioritized.find((s) => s.Id !== currentStatusId && isDirectRepairedEligibleStatus(s.Name)) ||
          prioritized.find((s) => s.Id !== currentStatusId);
        if (step) {
          try {
            await this.transitionTicketStatus(taskId, step.Id);
            const retryResp = await this._request(`api/task/${taskId}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
              timeoutMs: 30000
            });
            if (retryResp.ok) return;
          } catch {
            // Fall through to original error reporting
          }
        }
      }
      const isRecoverable = [408, 429].includes(putResp.status) || putResp.status >= 500;
      let errMsg = `Ошибка обновления заявки (HTTP ${putResp.status})`;
      try {
        const errJson = await putResp.json();
        if (errJson?.Message) errMsg = errJson.Message;
      } catch {
        // Ignore
      }
      throw new IntraApiError(errMsg, { status: putResp.status, isNetwork: isRecoverable });
    }
  }

  _recordCompletedLocallyIfRepaired(detail, newStatusId) {
    if (!this.session || !newStatusId) return false;
    const isRep = newStatusId === detail.repairedStatusId ||
      String(detail.repairedStatusName || '').toLowerCase().includes('починил');
    if (!isRep) return false;

    const existing = this.getCachedTickets().find((t) => t.id === detail.id);
    const item = {
      id: detail.id,
      name: detail.name,
      descriptionPreview: detail.description.slice(0, 140),
      statusId: newStatusId,
      statusName: detail.repairedStatusName || REPAIRED_STATUS_NAME,
      priorityId: existing?.priorityId ?? null,
      priorityName: detail.priorityName,
      serviceName: detail.serviceName,
      creatorName: detail.creatorName,
      createdText: detail.createdText,
      changedText: formatLocalDateTime(),
      changedRaw: new Date().toISOString(),
      deadlineText: detail.deadlineText,
      isOverdue: detail.isOverdue,
      attachmentCount: (detail.attachments?.length || 0),
      hasHadRepairedStatus: true,
      isLifetimeChecked: true
    };
    StorageService.recordAppCompletedRepaired(this.session.userId, item);
    return true;
  }

  async saveTicketChanges({
    detail,
    newStatusId,
    userComment,
    counterValue,
    serialNumber,
    serialMatchNote,
    pendingPhotos,
    geoSnapshot
  }) {
    if (!this.session) throw new IntraApiError('Требуется авторизация', { status: 401 });

    const counts = {
      AVR: pendingPhotos.filter((p) => p.documentType === 'AVR').length,
      TEST_LIST: pendingPhotos.filter((p) => p.documentType === 'TEST_LIST').length,
      CONFIG_LIST: pendingPhotos.filter((p) => p.documentType === 'CONFIG_LIST').length
    };

    const fullComment = buildSubmissionComment({
      userComment,
      counterValue,
      serialNumber,
      serialMatchNote,
      photoCounts: counts,
      geo: geoSnapshot
    });

    const preparedPhotos = pendingPhotos.map((p, idx) => ({
      ...p,
      nameWithoutExt: buildOnlinePhotoName(p.documentType, detail.id, idx)
    }));

    try {
      await this._uploadFilesAndPutTask({
        taskId: detail.id,
        newStatusId,
        commentText: fullComment,
        photos: preparedPhotos,
        availableTransitions: detail.availableTransitions || [],
        currentStatusId: detail.statusId ?? null
      });
      await StorageService.removeOutboxEntry(this.session.userId, detail.id);
      const moved = this._recordCompletedLocallyIfRepaired(detail, newStatusId);
      return {
        movedToRepairedTab: moved,
        attachedCount: preparedPhotos.length,
        statusChanged: newStatusId != null,
        deferred: false
      };
    } catch (err) {
      const isRecoverable = err instanceof IntraApiError &&
        (err.isNetwork || [408, 429].includes(err.status) || err.status >= 500);
      if (!isRecoverable) throw err;

      // Save to IndexedDB offline outbox
      const nowEpoch = Date.now();
      const recordedAtText = formatLocalDateTime(new Date(nowEpoch));
      await StorageService.saveOutboxEntry({
        taskId: detail.id,
        userId: this.session.userId,
        taskTitle: detail.name,
        newStatusId: newStatusId ?? null,
        repairedStatusId: detail.repairedStatusId ?? null,
        repairedStatusName: detail.repairedStatusName || REPAIRED_STATUS_NAME,
        ticketSnapshot: detail,
        userComment: userComment || '',
        counterValue: counterValue || '',
        serialNumber: serialNumber || '',
        serialMatchNote: serialMatchNote || '',
        photoCounts: counts,
        geoSnapshot: geoSnapshot || null,
        recordedAtEpochMs: nowEpoch,
        recordedAtText,
        attemptCount: 1,
        lastError: err.message,
        photos: pendingPhotos.map((p, idx) => ({
          id: p.id,
          documentType: p.documentType,
          nameWithoutExt: buildDeferredPhotoName(p.documentType, detail.id, recordedAtText, idx),
          blob: p.blob
        }))
      });
      const moved = this._recordCompletedLocallyIfRepaired(detail, newStatusId);
      return {
        movedToRepairedTab: moved,
        attachedCount: pendingPhotos.length,
        statusChanged: newStatusId != null,
        deferred: true,
        deferredRecordedAt: recordedAtText
      };
    }
  }

  async syncPendingOutboxNow() {
    if (!this.session || this.isSyncingOutbox || navigator.onLine === false) return 0;
    this.isSyncingOutbox = true;
    let syncedCount = 0;
    try {
      const entries = await StorageService.listOutbox(this.session.userId);
      for (const entry of entries) {
        try {
          let geo = entry.geoSnapshot;
          if (geo && !geo.addressResolved) {
            geo = await reverseGeocodeSnapshot(geo);
          }
          const comment = buildSubmissionComment({
            userComment: entry.userComment,
            counterValue: entry.counterValue,
            serialNumber: entry.serialNumber,
            serialMatchNote: entry.serialMatchNote,
            photoCounts: entry.photoCounts,
            geo,
            deferredRecordedAtText: entry.recordedAtText
          });
          await this._uploadFilesAndPutTask({
            taskId: entry.taskId,
            newStatusId: entry.newStatusId,
            commentText: comment,
            photos: entry.photos || []
          });
          await StorageService.removeOutboxEntry(this.session.userId, entry.taskId);
          if (entry.ticketSnapshot && entry.newStatusId) {
            this._recordCompletedLocallyIfRepaired(entry.ticketSnapshot, entry.newStatusId);
          }
          syncedCount += 1;
          if (this.onOutboxSynced) {
            this.onOutboxSynced({
              taskId: entry.taskId,
              movedToRepairedTab: Boolean(entry.newStatusId)
            });
          }
        } catch (err) {
          await StorageService.saveOutboxEntry({
            ...entry,
            attemptCount: (entry.attemptCount || 1) + 1,
            lastError: err?.message || 'Ошибка синхронизации'
          });
          if (err instanceof IntraApiError && err.isNetwork) break;
        }
      }
    } finally {
      this.isSyncingOutbox = false;
    }
    return syncedCount;
  }
}
