import { APP_VERSION, resolveTelemetryBaseUrl } from './constants.js';

const SECRET_KEY_RE = /(pass|auth|token|cookie|secret)/i;

export function formatDateTimeDdMmYyyyHhMm(input = new Date()) {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return '';
  const pad2 = (n) => String(n).padStart(2, '0');
  return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${d.getFullYear()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function sanitizeTelemetryDetails(value, depth = 0) {
  if (value == null || depth > 4) return undefined;
  if (typeof value === 'string') return value.slice(0, 800);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 30).map((item) => sanitizeTelemetryDetails(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k)) continue;
      const sanitized = sanitizeTelemetryDetails(v, depth + 1);
      if (sanitized !== undefined) out[k] = sanitized;
    }
    return out;
  }
  return String(value).slice(0, 400);
}

function detectClientPlatform() {
  if (typeof navigator === 'undefined') return 'node';
  const ua = navigator.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return 'pwa-ios';
  if (/Android/i.test(ua)) return 'pwa-android';
  return 'pwa-desktop';
}

class TelemetryClientImpl {
  async _postJson(endpointPath, payload) {
    const baseUrl = resolveTelemetryBaseUrl();
    if (!baseUrl || typeof fetch !== 'function') return false;
    try {
      const resp = await fetch(`${baseUrl}${endpointPath}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: true
      });
      return Boolean(resp && resp.ok);
    } catch {
      return false;
    }
  }

  async logEvent({
    eventType = 'EVENT',
    level = 'info',
    login = '',
    fio = '',
    message = '',
    details = null
  } = {}) {
    const baseUrl = resolveTelemetryBaseUrl();
    if (!baseUrl) return false;
    const now = new Date();
    return this._postJson('/api/telemetry/log', {
      eventType: String(eventType || 'EVENT').slice(0, 64),
      level: String(level || 'info').slice(0, 24),
      login: String(login || '').trim().slice(0, 120),
      fio: String(fio || '').trim().slice(0, 160),
      platform: detectClientPlatform(),
      appVersion: APP_VERSION,
      clientTime: formatDateTimeDdMmYyyyHhMm(now),
      timestampMs: now.getTime(),
      userAgent: typeof navigator !== 'undefined' ? String(navigator.userAgent || '').slice(0, 220) : '',
      message: String(message || '').slice(0, 1000),
      details: sanitizeTelemetryDetails(details) || null
    });
  }

  async recordGeo({
    login = '',
    fio = '',
    lat = null,
    lon = null,
    accuracy = null,
    address = '',
    eventType = 'GEO',
    ticketId = null
  } = {}) {
    const baseUrl = resolveTelemetryBaseUrl();
    if (!baseUrl) return false;
    const latNum = Number(lat);
    const lonNum = Number(lon);
    if (!Number.isFinite(latNum) || !Number.isFinite(lonNum)) return false;
    const now = new Date();
    return this._postJson('/api/telemetry/geo', {
      login: String(login || '').trim().slice(0, 120),
      fio: String(fio || '').trim().slice(0, 160),
      lat: latNum,
      lon: lonNum,
      accuracy: Number.isFinite(Number(accuracy)) ? Number(accuracy) : null,
      address: String(address || '').trim().slice(0, 260),
      eventType: String(eventType || 'GEO').slice(0, 64),
      ticketId: ticketId != null ? Number(ticketId) : null,
      platform: detectClientPlatform(),
      appVersion: APP_VERSION,
      clientTime: formatDateTimeDdMmYyyyHhMm(now),
      timestampMs: now.getTime()
    });
  }

  async syncTicketsSnapshot({ login = '', fio = '', buckets = null } = {}) {
    const baseUrl = resolveTelemetryBaseUrl();
    if (!baseUrl || !login || !buckets) return false;
    const compact = [];
    const collect = (arr, bucketKey) => {
      if (!Array.isArray(arr)) return;
      for (const t of arr.slice(0, 50)) {
        if (!t || !t.id) continue;
        compact.push({
          id: Number(t.id),
          name: String(t.name || '').slice(0, 160),
          statusName: String(t.statusName || '').slice(0, 80),
          bucket: bucketKey,
          deadlineText: String(t.deadlineText || '').slice(0, 40),
          isOverdue: Boolean(t.isOverdue),
          serviceName: String(t.serviceName || '').slice(0, 80),
          address: String(t.address || '').slice(0, 160)
        });
      }
    };
    collect(buckets.IN_WORK, 'IN_WORK');
    collect(buckets.REQUIRES_DOCUMENT, 'REQUIRES_DOCUMENT');
    collect(buckets.REJECTED, 'REJECTED');
    return this._postJson('/api/telemetry/tickets', {
      login: String(login || '').trim().slice(0, 120),
      fio: String(fio || '').trim().slice(0, 160),
      platform: detectClientPlatform(),
      appVersion: APP_VERSION,
      timestampMs: Date.now(),
      tickets: compact
    });
  }
}

export const TelemetryClient = new TelemetryClientImpl();
