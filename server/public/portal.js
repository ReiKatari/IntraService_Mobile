const apiBase = window.location.pathname.startsWith('/portal')
  ? `${window.location.origin}/api`
  : `${window.location.origin}/api`;

const state = {
  user: null,
  tab: 'LIVE', // LIVE | GEO_HISTORY | ADMIN_LOGS
  mapStyle: 'osm', // osm | yandex
  engineers: [],
  liveSnapshot: [],
  selectedEngineerLogin: '',
  geoHistory: [],
  geoFilterLogin: '',
  geoFilterSearch: '',
  geoFilterDate: '',
  geoPlayIndex: 0,
  logs: [],
  logFilterLogin: '',
  logFilterSearch: '',
  logFilterLevel: '',
  logFilterDate: '',
  loginError: ''
};

let liveMap = null;
let liveLayerGroup = null;
let liveTileLayer = null;
let historyMap = null;
let historyLayerGroup = null;
let historyTileLayer = null;
let liveTimer = null;

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function getTileLayer(styleKey) {
  if (!window.L) return null;
  if (styleKey === 'yandex') {
    return window.L.tileLayer('https://core-renderer-tiles.maps.yandex.net/tiles?l=map&v=21.06.10-0&x={x}&y={y}&z={z}&scale=1&lang=ru_RU', {
      maxZoom: 19,
      attribution: 'Yandex Maps'
    });
  }
  return window.L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: 'OpenStreetMap'
  });
}

async function apiJson(path, opts = {}) {
  const resp = await fetch(`${apiBase}${path}`, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error || `HTTP ${resp.status}`);
  }
  return data;
}

function destroyMaps() {
  if (liveMap) {
    liveMap.remove();
    liveMap = null;
    liveLayerGroup = null;
    liveTileLayer = null;
  }
  if (historyMap) {
    historyMap.remove();
    historyMap = null;
    historyLayerGroup = null;
    historyTileLayer = null;
  }
}

async function bootstrap() {
  try {
    const me = await apiJson('/auth/me');
    state.user = me.user;
    await loadLiveSnapshot();
    startLivePolling();
  } catch {
    state.user = null;
  }
  render();
}

function startLivePolling() {
  if (liveTimer) clearInterval(liveTimer);
  liveTimer = setInterval(async () => {
    if (!state.user || state.tab !== 'LIVE') return;
    try {
      await loadLiveSnapshot();
      renderLiveMarkers();
      const listEl = document.getElementById('live-engineers-slot');
      if (listEl) listEl.innerHTML = renderLiveEngineersListHtml();
      bindLiveEngineerCardClicks();
    } catch {}
  }, 15000);
}

async function loadLiveSnapshot() {
  const data = await apiJson('/manager/live');
  state.liveSnapshot = data.engineers || [];
  state.engineers = state.liveSnapshot;
  if (!state.selectedEngineerLogin && state.liveSnapshot.length > 0) {
    state.selectedEngineerLogin = state.liveSnapshot[0].login;
  }
}

async function loadGeoHistory() {
  const qs = new URLSearchParams();
  if (state.geoFilterLogin) qs.set('login', state.geoFilterLogin);
  if (state.geoFilterSearch) qs.set('search', state.geoFilterSearch);
  if (state.geoFilterDate) qs.set('date', state.geoFilterDate);
  qs.set('limit', '500');
  const data = await apiJson(`/manager/geo-history?${qs.toString()}`);
  state.geoHistory = data.items || [];
  state.geoPlayIndex = state.geoHistory.length > 0 ? state.geoHistory.length - 1 : 0;
}

async function loadAdminLogs() {
  if (state.user?.role !== 'admin') return;
  const qs = new URLSearchParams();
  if (state.logFilterLogin) qs.set('login', state.logFilterLogin);
  if (state.logFilterSearch) qs.set('search', state.logFilterSearch);
  if (state.logFilterLevel) qs.set('level', state.logFilterLevel);
  if (state.logFilterDate) qs.set('date', state.logFilterDate);
  qs.set('limit', '500');
  const data = await apiJson(`/admin/logs?${qs.toString()}`);
  state.logs = data.items || [];
}

function renderEngineerOptions(selectedVal) {
  const opts = ['<option value="">Все инженеры</option>'];
  for (const e of state.engineers) {
    const label = e.fio ? `${e.fio} (${e.login})` : e.login;
    opts.push(`<option value="${esc(e.login)}" ${selectedVal === e.login ? 'selected' : ''}>${esc(label)}</option>`);
  }
  return opts.join('');
}

function renderLiveEngineersListHtml() {
  if (state.liveSnapshot.length === 0) {
    return '<div style="color:var(--muted);padding:16px;text-align:center;">Пока нет данных от инженеров.</div>';
  }
  return state.liveSnapshot.map((e) => {
    const sel = e.login === state.selectedEngineerLogin;
    return `
      <button type="button" class="eng-card ${sel ? 'selected' : ''}" data-eng-login="${esc(e.login)}">
        <div class="eng-row">
          <div>
            <div class="eng-name">${esc(e.fio || e.login)}</div>
            <div class="eng-login">${esc(e.login)} ${e.platform ? `- ${esc(e.platform)}` : ''}</div>
          </div>
          <span class="pill ${e.isOnline ? 'pill-online' : 'pill-offline'}">${e.isOnline ? 'Онлайн' : 'Офлайн'}</span>
        </div>
        <div style="margin-top:8px;display:flex;flex-wrap:wrap;gap:6px;">
          <span class="pill pill-offline">В работе: ${e.inWorkCount}</span>
          ${e.overdueCount > 0 ? `<span class="pill pill-danger">Просрочено: ${e.overdueCount}</span>` : ''}
          ${e.lastGeoText ? `<span class="pill pill-online">GPS: ${esc(e.lastGeoText)}</span>` : '<span class="pill pill-warn">Нет GPS</span>'}
        </div>
        ${e.lastAddress ? `<div style="margin-top:6px;font-size:12px;color:var(--muted);">${esc(e.lastAddress)}</div>` : ''}
      </button>
    `;
  }).join('');
}

function renderSelectedEngineerDetailHtml() {
  const eng = state.liveSnapshot.find((e) => e.login === state.selectedEngineerLogin);
  if (!eng) return '';
  const ticketsHtml = (eng.tickets || []).length > 0
    ? eng.tickets.map((t) => `
        <div class="ticket-mini">
          <div style="display:flex;justify-content:space-between;gap:6px;margin-bottom:4px;">
            <strong>#${t.id}</strong>
            <span class="pill ${t.isOverdue ? 'pill-danger' : 'pill-offline'}">${esc(t.statusName || t.bucket)}</span>
          </div>
          <div style="font-weight:600;margin-bottom:4px;">${esc(t.name)}</div>
          <div style="font-size:12px;color:var(--muted);">${esc(t.deadlineText || 'Без срока')} ${t.serviceName ? `- ${esc(t.serviceName)}` : ''}</div>
        </div>
      `).join('')
    : '<div style="color:var(--muted);">Активных заявок в снимке нет.</div>';

  return `
    <div style="margin-top:14px;">
      <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;">
        <div>
          <strong style="font-size:16px;">${esc(eng.fio || eng.login)}</strong>
          <span style="color:var(--muted);margin-left:8px;">(${esc(eng.login)})</span>
        </div>
        <div style="display:flex;gap:8px;align-items:center;">
          ${eng.lastGeoText ? `<span class="pill pill-online">Обновлено: ${esc(eng.lastGeoText)}</span>` : ''}
          <button type="button" class="btn btn-outline" id="open-eng-history-btn" data-login="${esc(eng.login)}">
            История перемещений
          </button>
        </div>
      </div>
      ${eng.lastAddress ? `<div style="margin-top:6px;color:var(--muted);">Адрес: ${esc(eng.lastAddress)}</div>` : ''}
      <div class="ticket-mini-list">${ticketsHtml}</div>
    </div>
  `;
}

function render() {
  destroyMaps();
  const root = document.getElementById('portal-app');
  if (!root) return;

  if (!state.user) {
    root.innerHTML = `
      <div class="login-shell">
        <form class="login-card" id="portal-login-form">
          <h1 class="login-title">IntraService Portal</h1>
          <p class="login-sub">Вход для менеджеров и администратора</p>
          <label class="field-label" for="p-user">Логин</label>
          <input class="input" id="p-user" type="text" autocomplete="username" required>
          <label class="field-label" for="p-pass">Пароль</label>
          <input class="input" id="p-pass" type="password" autocomplete="current-password" required>
          ${state.loginError ? `<div class="err-banner">${esc(state.loginError)}</div>` : ''}
          <button type="submit" class="btn btn-primary" style="width:100%;margin-top:16px;padding:11px;">Войти</button>
        </form>
      </div>
    `;
    document.getElementById('portal-login-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      state.loginError = '';
      const username = document.getElementById('p-user').value.trim();
      const password = document.getElementById('p-pass').value;
      try {
        const res = await apiJson('/auth/login', {
          method: 'POST',
          body: JSON.stringify({ username, password })
        });
        state.user = res.user;
        state.tab = 'LIVE';
        await loadLiveSnapshot();
        startLivePolling();
        render();
      } catch (err) {
        state.loginError = err.message || 'Ошибка входа';
        render();
      }
    });
    return;
  }

  const isAdmin = state.user.role === 'admin';
  root.innerHTML = `
    <header class="topbar">
      <div class="topbar-brand">
        <div>
          <div class="topbar-title">IntraService Portal</div>
          <div class="topbar-sub">Мониторинг инженеров, карта и история геопозиций</div>
        </div>
      </div>

      <nav class="nav-tabs">
        <button type="button" class="nav-tab ${state.tab === 'LIVE' ? 'active' : ''}" data-ptab="LIVE">Карта онлайн</button>
        <button type="button" class="nav-tab ${state.tab === 'GEO_HISTORY' ? 'active' : ''}" data-ptab="GEO_HISTORY">История геолокации</button>
        ${isAdmin ? `<button type="button" class="nav-tab ${state.tab === 'ADMIN_LOGS' ? 'active' : ''}" data-ptab="ADMIN_LOGS">Скрытые логи (Админ)</button>` : ''}
      </nav>

      <div class="topbar-user">
        <span>${esc(state.user.displayName)} (${isAdmin ? 'Администратор' : 'Менеджер'})</span>
        <button type="button" class="btn btn-outline" id="portal-logout-btn">Выйти</button>
      </div>
    </header>

    <main class="main-wrap">
      ${state.tab === 'LIVE' ? `
        <div class="live-grid">
          <section class="panel">
            <div class="map-toolbar">
              <strong>Инженеры (${state.liveSnapshot.length})</strong>
              <button type="button" class="btn btn-outline" id="refresh-live-btn">Обновить</button>
            </div>
            <div class="engineer-list" id="live-engineers-slot">${renderLiveEngineersListHtml()}</div>
          </section>

          <section class="panel">
            <div class="map-toolbar">
              <strong>Карта выездных инженеров (стиль Яндекс Go)</strong>
              <div style="display:flex;gap:8px;align-items:center;">
                <select class="select" id="map-style-select" style="width:auto;">
                  <option value="osm" ${state.mapStyle === 'osm' ? 'selected' : ''}>OpenStreetMap</option>
                  <option value="yandex" ${state.mapStyle === 'yandex' ? 'selected' : ''}>Яндекс Карты</option>
                </select>
              </div>
            </div>
            <div id="live-map" class="map-box"></div>
            <div id="selected-eng-slot">${renderSelectedEngineerDetailHtml()}</div>
          </section>
        </div>
      ` : ''}

      ${state.tab === 'GEO_HISTORY' ? `
        <section class="panel">
          <div class="filter-bar">
            <div class="filter-item">
              <label class="field-label">Инженер (логин / ФИО)</label>
              <select class="select" id="geo-eng-select">${renderEngineerOptions(state.geoFilterLogin)}</select>
            </div>
            <div class="filter-item">
              <label class="field-label">Поиск по ФИО / логину / адресу</label>
              <input class="input" id="geo-search-input" value="${esc(state.geoFilterSearch)}" placeholder="Например: Петухов или m.petukhov">
            </div>
            <div class="filter-item" style="max-width:190px;">
              <label class="field-label">Дата</label>
              <input class="input" id="geo-date-input" type="date" value="${esc(state.geoFilterDate)}">
            </div>
            <button type="button" class="btn btn-primary" id="geo-apply-btn">Показать</button>
            <select class="select" id="map-style-select" style="width:auto;">
              <option value="osm" ${state.mapStyle === 'osm' ? 'selected' : ''}>OpenStreetMap</option>
              <option value="yandex" ${state.mapStyle === 'yandex' ? 'selected' : ''}>Яндекс Карты</option>
            </select>
          </div>

          <div id="history-map" class="map-box" style="height:400px;"></div>

          ${state.geoHistory.length > 0 ? `
            <div class="playback-row">
              <strong>Просмотр маршрута по времени:</strong>
              <input type="range" id="geo-time-slider" min="0" max="${state.geoHistory.length - 1}" value="${state.geoPlayIndex}" style="flex:1;min-width:180px;">
              <span id="geo-play-label" class="pill pill-online"></span>
            </div>
          ` : ''}

          <div class="data-table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Дата и время</th>
                  <th>Логин</th>
                  <th>ФИО</th>
                  <th>Событие</th>
                  <th>Координаты</th>
                  <th>Точность</th>
                  <th>Адрес</th>
                </tr>
              </thead>
              <tbody>
                ${state.geoHistory.length === 0 ? '<tr><td colspan="7" style="color:var(--muted);text-align:center;">Нет записей геолокации за выбранный фильтр.</td></tr>' : ''}
                ${state.geoHistory.map((g) => `
                  <tr>
                    <td><strong>${esc(g.createdText)}</strong></td>
                    <td>${esc(g.login)}</td>
                    <td>${esc(g.fio)}</td>
                    <td>${esc(g.eventType)}${g.ticketId ? ` (#${g.ticketId})` : ''}</td>
                    <td>${Number(g.lat).toFixed(5)}, ${Number(g.lon).toFixed(5)}</td>
                    <td>${g.accuracy != null ? `${Math.round(g.accuracy)} м` : '-'}</td>
                    <td>${esc(g.address || '-')}</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </section>
      ` : ''}

      ${state.tab === 'ADMIN_LOGS' && isAdmin ? `
        <section class="panel">
          <div class="filter-bar">
            <div class="filter-item">
              <label class="field-label">Пользователь (логин / ФИО)</label>
              <select class="select" id="log-eng-select">${renderEngineerOptions(state.logFilterLogin)}</select>
            </div>
            <div class="filter-item">
              <label class="field-label">Поиск по тексту / ошибке / ФИО</label>
              <input class="input" id="log-search-input" value="${esc(state.logFilterSearch)}" placeholder="CORS, TLS, login, ФИО...">
            </div>
            <div class="filter-item" style="max-width:160px;">
              <label class="field-label">Уровень</label>
              <select class="select" id="log-level-select">
                <option value="">Все</option>
                <option value="info" ${state.logFilterLevel === 'info' ? 'selected' : ''}>info</option>
                <option value="warn" ${state.logFilterLevel === 'warn' ? 'selected' : ''}>warn</option>
                <option value="error" ${state.logFilterLevel === 'error' ? 'selected' : ''}>error</option>
              </select>
            </div>
            <div class="filter-item" style="max-width:190px;">
              <label class="field-label">Дата</label>
              <input class="input" id="log-date-input" type="date" value="${esc(state.logFilterDate)}">
            </div>
            <button type="button" class="btn btn-primary" id="log-apply-btn">Применить</button>
            <button type="button" class="btn btn-outline" id="log-csv-btn">Экспорт CSV (Excel)</button>
          </div>

          <div class="data-table-wrap">
            <table class="data-table">
              <thead>
                <tr>
                  <th>Дата и время</th>
                  <th>Уровень</th>
                  <th>Событие</th>
                  <th>Логин</th>
                  <th>ФИО</th>
                  <th>Платформа / Версия</th>
                  <th>Сообщение и диагностика</th>
                </tr>
              </thead>
              <tbody>
                ${state.logs.length === 0 ? '<tr><td colspan="7" style="color:var(--muted);text-align:center;">Логов по выбранному фильтру пока нет.</td></tr>' : ''}
                ${state.logs.map((l) => `
                  <tr>
                    <td><strong>${esc(l.createdText)}</strong></td>
                    <td><span class="pill ${l.level === 'error' ? 'pill-danger' : (l.level === 'warn' ? 'pill-warn' : 'pill-offline')}">${esc(l.level)}</span></td>
                    <td>${esc(l.eventType)}</td>
                    <td>${esc(l.login)}</td>
                    <td>${esc(l.fio)}</td>
                    <td>${esc(l.platform)} ${esc(l.appVersion)}</td>
                    <td>
                      <div>${esc(l.message)}</div>
                      ${l.detailsJson ? `<details style="margin-top:4px;"><summary style="cursor:pointer;color:var(--brand);font-size:12px;">Детали JSON</summary><pre style="margin:6px 0 0;font-size:11px;white-space:pre-wrap;word-break:break-all;">${esc(l.detailsJson)}</pre></details>` : ''}
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </section>
      ` : ''}
    </main>
  `;

  bindPortalEvents();
  if (state.tab === 'LIVE') initLiveMap();
  if (state.tab === 'GEO_HISTORY') initHistoryMap();
}

function bindLiveEngineerCardClicks() {
  document.querySelectorAll('[data-eng-login]').forEach((card) => {
    card.addEventListener('click', () => {
      state.selectedEngineerLogin = card.dataset.engLogin;
      document.querySelectorAll('[data-eng-login]').forEach((c) => {
        c.classList.toggle('selected', c.dataset.engLogin === state.selectedEngineerLogin);
      });
      const detailSlot = document.getElementById('selected-eng-slot');
      if (detailSlot) {
        detailSlot.innerHTML = renderSelectedEngineerDetailHtml();
        bindDetailHistoryButton();
      }
      const eng = state.liveSnapshot.find((e) => e.login === state.selectedEngineerLogin);
      if (eng && eng.lastLat != null && eng.lastLon != null && liveMap) {
        liveMap.setView([eng.lastLat, eng.lastLon], 14, { animate: true });
      }
    });
  });
  bindDetailHistoryButton();
}

function bindDetailHistoryButton() {
  document.getElementById('open-eng-history-btn')?.addEventListener('click', async (ev) => {
    state.geoFilterLogin = ev.currentTarget.dataset.login || '';
    state.tab = 'GEO_HISTORY';
    await loadGeoHistory().catch(() => {});
    render();
  });
}

function bindPortalEvents() {
  document.getElementById('portal-logout-btn')?.addEventListener('click', async () => {
    await apiJson('/auth/logout', { method: 'POST' }).catch(() => {});
    state.user = null;
    render();
  });

  document.querySelectorAll('[data-ptab]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.tab = btn.dataset.ptab;
      if (state.tab === 'LIVE') await loadLiveSnapshot().catch(() => {});
      if (state.tab === 'GEO_HISTORY') await loadGeoHistory().catch(() => {});
      if (state.tab === 'ADMIN_LOGS') await loadAdminLogs().catch(() => {});
      render();
    });
  });

  document.getElementById('refresh-live-btn')?.addEventListener('click', async () => {
    await loadLiveSnapshot().catch(() => {});
    render();
  });

  document.getElementById('map-style-select')?.addEventListener('change', (ev) => {
    state.mapStyle = ev.target.value;
    if (state.tab === 'LIVE') initLiveMap();
    if (state.tab === 'GEO_HISTORY') initHistoryMap();
  });

  bindLiveEngineerCardClicks();

  document.getElementById('geo-apply-btn')?.addEventListener('click', async () => {
    state.geoFilterLogin = document.getElementById('geo-eng-select')?.value || '';
    state.geoFilterSearch = document.getElementById('geo-search-input')?.value || '';
    state.geoFilterDate = document.getElementById('geo-date-input')?.value || '';
    await loadGeoHistory().catch(() => {});
    render();
  });

  document.getElementById('log-apply-btn')?.addEventListener('click', async () => {
    state.logFilterLogin = document.getElementById('log-eng-select')?.value || '';
    state.logFilterSearch = document.getElementById('log-search-input')?.value || '';
    state.logFilterLevel = document.getElementById('log-level-select')?.value || '';
    state.logFilterDate = document.getElementById('log-date-input')?.value || '';
    await loadAdminLogs().catch(() => {});
    render();
  });

  document.getElementById('log-csv-btn')?.addEventListener('click', () => {
    const qs = new URLSearchParams();
    if (state.logFilterLogin) qs.set('login', state.logFilterLogin);
    if (state.logFilterSearch) qs.set('search', state.logFilterSearch);
    if (state.logFilterLevel) qs.set('level', state.logFilterLevel);
    if (state.logFilterDate) qs.set('date', state.logFilterDate);
    window.open(`${apiBase}/admin/logs.csv?${qs.toString()}`, '_blank');
  });
}

function initLiveMap() {
  const el = document.getElementById('live-map');
  if (!el || !window.L) return;
  if (!liveMap) {
    liveMap = window.L.map(el).setView([55.7558, 37.6173], 10);
    liveLayerGroup = window.L.layerGroup().addTo(liveMap);
  }
  if (liveTileLayer) liveMap.removeLayer(liveTileLayer);
  liveTileLayer = getTileLayer(state.mapStyle);
  if (liveTileLayer) liveTileLayer.addTo(liveMap);
  renderLiveMarkers();
}

function renderLiveMarkers() {
  if (!liveMap || !liveLayerGroup || !window.L) return;
  liveLayerGroup.clearLayers();
  const bounds = [];
  for (const eng of state.liveSnapshot) {
    if (eng.lastLat == null || eng.lastLon == null) continue;
    const icon = window.L.divIcon({
      className: '',
      html: `<div class="eng-marker-pin"><span class="eng-marker-dot ${eng.isOnline ? 'online' : ''}"></span><span>${esc(eng.fio || eng.login)}</span></div>`,
      iconSize: [140, 28],
      iconAnchor: [70, 14]
    });
    const marker = window.L.marker([eng.lastLat, eng.lastLon], { icon });
    marker.bindPopup(`
      <strong>${esc(eng.fio || eng.login)}</strong> (${esc(eng.login)})<br>
      GPS: ${esc(eng.lastGeoText || '-')}<br>
      В работе: ${eng.inWorkCount}${eng.overdueCount ? `, просрочено: ${eng.overdueCount}` : ''}<br>
      ${esc(eng.lastAddress || '')}
    `);
    marker.on('click', () => {
      state.selectedEngineerLogin = eng.login;
      const detailSlot = document.getElementById('selected-eng-slot');
      if (detailSlot) {
        detailSlot.innerHTML = renderSelectedEngineerDetailHtml();
        bindDetailHistoryButton();
      }
    });
    marker.addTo(liveLayerGroup);
    bounds.push([eng.lastLat, eng.lastLon]);
  }
  if (bounds.length > 0) {
    liveMap.fitBounds(bounds, { padding: [40, 40], maxZoom: 14 });
  }
}

function initHistoryMap() {
  const el = document.getElementById('history-map');
  if (!el || !window.L) return;
  if (!historyMap) {
    historyMap = window.L.map(el).setView([55.7558, 37.6173], 10);
    historyLayerGroup = window.L.layerGroup().addTo(historyMap);
  }
  if (historyTileLayer) historyMap.removeLayer(historyTileLayer);
  historyTileLayer = getTileLayer(state.mapStyle);
  if (historyTileLayer) historyTileLayer.addTo(historyMap);

  historyLayerGroup.clearLayers();
  const ordered = [...state.geoHistory].reverse();
  const latLngs = ordered.map((g) => [Number(g.lat), Number(g.lon)]);
  if (latLngs.length > 1) {
    window.L.polyline(latLngs, { color: '#1A6FB5', weight: 4, opacity: 0.8 }).addTo(historyLayerGroup);
  }
  ordered.forEach((g, idx) => {
    const icon = window.L.divIcon({
      className: '',
      html: `<div class="geo-point-pin">${idx + 1}</div>`,
      iconSize: [24, 24],
      iconAnchor: [12, 12]
    });
    const marker = window.L.marker([g.lat, g.lon], { icon });
    marker.bindPopup(`<strong>${esc(g.createdText)}</strong><br>${esc(g.fio || g.login)}<br>${esc(g.eventType)}<br>${esc(g.address || '')}`);
    marker.addTo(historyLayerGroup);
  });
  if (latLngs.length > 0) {
    historyMap.fitBounds(latLngs, { padding: [35, 35], maxZoom: 15 });
  }

  const slider = document.getElementById('geo-time-slider');
  const label = document.getElementById('geo-play-label');
  const updatePlayback = (idxVal) => {
    const item = ordered[idxVal];
    if (!item || !label) return;
    label.textContent = `${item.createdText} - ${item.fio || item.login} (${item.address || item.eventType})`;
    if (historyMap) historyMap.panTo([item.lat, item.lon], { animate: true });
  };
  if (slider) {
    slider.addEventListener('input', () => updatePlayback(Number(slider.value)));
    updatePlayback(Number(slider.value));
  }
}

bootstrap();
