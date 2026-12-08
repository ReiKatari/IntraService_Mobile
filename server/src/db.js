import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SECRET_KEY_RE = /(pass|auth|token|cookie|secret)/i;

export function formatRuDateTime(epochMs, tzOffsetMinutes = 180) {
  const num = Number(epochMs);
  if (!Number.isFinite(num) || num <= 0) return '';
  const shifted = new Date(num + tzOffsetMinutes * 60_000);
  const pad2 = (v) => String(v).padStart(2, '0');
  return `${pad2(shifted.getUTCDate())}.${pad2(shifted.getUTCMonth() + 1)}.${shifted.getUTCFullYear()} ${pad2(shifted.getUTCHours())}:${pad2(shifted.getUTCMinutes())}`;
}

export function formatRuDateIso(epochMs, tzOffsetMinutes = 180) {
  const num = Number(epochMs);
  if (!Number.isFinite(num) || num <= 0) return '';
  const shifted = new Date(num + tzOffsetMinutes * 60_000);
  const pad2 = (v) => String(v).padStart(2, '0');
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
}

export function sanitizeDetails(value, depth = 0) {
  if (value == null || depth > 5) return null;
  if (typeof value === 'string') return value.slice(0, 1200);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 40).map((item) => sanitizeDetails(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k)) continue;
      const clean = sanitizeDetails(v, depth + 1);
      if (clean !== undefined) out[k] = clean;
    }
    return out;
  }
  return String(value).slice(0, 500);
}

function csvCell(val) {
  const s = val == null ? '' : String(val);
  return `"${s.replaceAll('"', '""')}"`;
}

export function formatLogsCsv(rows) {
  const header = ['Дата и время', 'Уровень', 'Событие', 'Логин', 'ФИО', 'Платформа', 'Версия', 'Сообщение', 'Детали'];
  const lines = [header.map(csvCell).join(';')];
  for (const r of rows) {
    lines.push([
      r.createdText || '',
      r.level || '',
      r.eventType || '',
      r.login || '',
      r.fio || '',
      r.platform || '',
      r.appVersion || '',
      r.message || '',
      r.detailsJson || ''
    ].map(csvCell).join(';'));
  }
  return '\uFEFF' + lines.join('\r\n');
}

export class PortalDb {
  constructor(dbPath = ':memory:', { tzOffsetMinutes = 180 } = {}) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.tzOffsetMinutes = tzOffsetMinutes;
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this._initSchema();
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS engineers (
        login TEXT PRIMARY KEY,
        fio TEXT NOT NULL DEFAULT '',
        platform TEXT NOT NULL DEFAULT '',
        app_version TEXT NOT NULL DEFAULT '',
        last_seen_ms INTEGER NOT NULL DEFAULT 0,
        last_lat REAL,
        last_lon REAL,
        last_accuracy REAL,
        last_address TEXT NOT NULL DEFAULT '',
        last_geo_ms INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS diagnostic_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        login TEXT NOT NULL DEFAULT '',
        fio TEXT NOT NULL DEFAULT '',
        event_type TEXT NOT NULL,
        level TEXT NOT NULL DEFAULT 'info',
        platform TEXT NOT NULL DEFAULT '',
        app_version TEXT NOT NULL DEFAULT '',
        client_time TEXT NOT NULL DEFAULT '',
        created_ms INTEGER NOT NULL,
        created_text TEXT NOT NULL,
        user_agent TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL DEFAULT '',
        details_json TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_logs_login_ms ON diagnostic_logs(login, created_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_logs_ms ON diagnostic_logs(created_ms DESC);

      CREATE TABLE IF NOT EXISTS geo_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        login TEXT NOT NULL DEFAULT '',
        fio TEXT NOT NULL DEFAULT '',
        lat REAL NOT NULL,
        lon REAL NOT NULL,
        accuracy REAL,
        address TEXT NOT NULL DEFAULT '',
        event_type TEXT NOT NULL DEFAULT 'GEO',
        ticket_id INTEGER,
        platform TEXT NOT NULL DEFAULT '',
        app_version TEXT NOT NULL DEFAULT '',
        client_time TEXT NOT NULL DEFAULT '',
        created_ms INTEGER NOT NULL,
        created_text TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_geo_login_ms ON geo_history(login, created_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_geo_ms ON geo_history(created_ms DESC);

      CREATE TABLE IF NOT EXISTS engineer_tickets (
        login TEXT NOT NULL,
        ticket_id INTEGER NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        status_name TEXT NOT NULL DEFAULT '',
        bucket TEXT NOT NULL DEFAULT '',
        deadline_text TEXT NOT NULL DEFAULT '',
        is_overdue INTEGER NOT NULL DEFAULT 0,
        service_name TEXT NOT NULL DEFAULT '',
        address TEXT NOT NULL DEFAULT '',
        updated_ms INTEGER NOT NULL,
        PRIMARY KEY (login, ticket_id)
      );
    `);
  }

  close() {
    this.db.close();
  }

  _upsertEngineer({ login, fio = '', platform = '', appVersion = '', nowMs, geo = null }) {
    const cleanLogin = String(login || '').trim();
    if (!cleanLogin) return;
    const existing = this.db.prepare('SELECT * FROM engineers WHERE login = ?').get(cleanLogin);
    const cleanFio = String(fio || '').trim() || (existing ? existing.fio : '');
    const cleanPlat = String(platform || '').trim() || (existing ? existing.platform : '');
    const cleanVer = String(appVersion || '').trim() || (existing ? existing.app_version : '');
    const lastSeenMs = Math.max(Number(nowMs || 0), existing ? Number(existing.last_seen_ms || 0) : 0);

    const lastLat = geo ? geo.lat : (existing ? existing.last_lat : null);
    const lastLon = geo ? geo.lon : (existing ? existing.last_lon : null);
    const lastAccuracy = geo ? geo.accuracy : (existing ? existing.last_accuracy : null);
    const lastAddress = geo ? String(geo.address || '').trim() : (existing ? existing.last_address : '');
    const lastGeoMs = geo ? Number(geo.createdMs || nowMs) : (existing ? Number(existing.last_geo_ms || 0) : 0);

    this.db.prepare(`
      INSERT INTO engineers (login, fio, platform, app_version, last_seen_ms, last_lat, last_lon, last_accuracy, last_address, last_geo_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(login) DO UPDATE SET
        fio = excluded.fio,
        platform = excluded.platform,
        app_version = excluded.app_version,
        last_seen_ms = excluded.last_seen_ms,
        last_lat = excluded.last_lat,
        last_lon = excluded.last_lon,
        last_accuracy = excluded.last_accuracy,
        last_address = excluded.last_address,
        last_geo_ms = excluded.last_geo_ms
    `).run(
      cleanLogin,
      cleanFio,
      cleanPlat,
      cleanVer,
      lastSeenMs,
      lastLat,
      lastLon,
      lastAccuracy,
      lastAddress,
      lastGeoMs
    );
  }

  insertLog(entry) {
    const nowMs = Number(entry.timestampMs) || Date.now();
    const createdText = formatRuDateTime(nowMs, this.tzOffsetMinutes);
    const cleanLogin = String(entry.login || '').trim().slice(0, 120);
    const cleanFio = String(entry.fio || '').trim().slice(0, 160);
    const cleanDetails = sanitizeDetails(entry.details);
    const detailsJson = cleanDetails != null ? JSON.stringify(cleanDetails) : '';

    this._upsertEngineer({
      login: cleanLogin,
      fio: cleanFio,
      platform: entry.platform,
      appVersion: entry.appVersion,
      nowMs
    });

    const info = this.db.prepare(`
      INSERT INTO diagnostic_logs (
        login, fio, event_type, level, platform, app_version,
        client_time, created_ms, created_text, user_agent, message, details_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      cleanLogin,
      cleanFio,
      String(entry.eventType || 'EVENT').slice(0, 64),
      String(entry.level || 'info').slice(0, 24),
      String(entry.platform || '').slice(0, 40),
      String(entry.appVersion || '').slice(0, 32),
      String(entry.clientTime || createdText).slice(0, 32),
      nowMs,
      createdText,
      String(entry.userAgent || '').slice(0, 240),
      String(entry.message || '').slice(0, 1000),
      detailsJson
    );
    return { id: Number(info.lastInsertRowid), createdText };
  }

  insertGeo(entry) {
    const lat = Number(entry.lat);
    const lon = Number(entry.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      throw new Error('Invalid coordinates');
    }
    const nowMs = Number(entry.timestampMs) || Date.now();
    const createdText = formatRuDateTime(nowMs, this.tzOffsetMinutes);
    const cleanLogin = String(entry.login || '').trim().slice(0, 120);
    const cleanFio = String(entry.fio || '').trim().slice(0, 160);
    const accuracy = Number.isFinite(Number(entry.accuracy)) ? Number(entry.accuracy) : null;
    const address = String(entry.address || '').trim().slice(0, 260);
    const ticketId = entry.ticketId != null && Number.isFinite(Number(entry.ticketId)) ? Number(entry.ticketId) : null;

    this._upsertEngineer({
      login: cleanLogin,
      fio: cleanFio,
      platform: entry.platform,
      appVersion: entry.appVersion,
      nowMs,
      geo: { lat, lon, accuracy, address, createdMs: nowMs }
    });

    const info = this.db.prepare(`
      INSERT INTO geo_history (
        login, fio, lat, lon, accuracy, address, event_type, ticket_id,
        platform, app_version, client_time, created_ms, created_text
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      cleanLogin,
      cleanFio,
      lat,
      lon,
      accuracy,
      address,
      String(entry.eventType || 'GEO').slice(0, 64),
      ticketId,
      String(entry.platform || '').slice(0, 40),
      String(entry.appVersion || '').slice(0, 32),
      String(entry.clientTime || createdText).slice(0, 32),
      nowMs,
      createdText
    );
    return { id: Number(info.lastInsertRowid), createdText };
  }

  replaceEngineerTickets({ login, fio = '', platform = '', appVersion = '', tickets = [], timestampMs = Date.now() }) {
    const cleanLogin = String(login || '').trim().slice(0, 120);
    if (!cleanLogin) return 0;
    const nowMs = Number(timestampMs) || Date.now();
    this._upsertEngineer({ login: cleanLogin, fio, platform, appVersion, nowMs });

    const delStmt = this.db.prepare('DELETE FROM engineer_tickets WHERE login = ?');
    const insStmt = this.db.prepare(`
      INSERT INTO engineer_tickets (
        login, ticket_id, name, status_name, bucket, deadline_text, is_overdue, service_name, address, updated_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(login, ticket_id) DO UPDATE SET
        name = excluded.name,
        status_name = excluded.status_name,
        bucket = excluded.bucket,
        deadline_text = excluded.deadline_text,
        is_overdue = excluded.is_overdue,
        service_name = excluded.service_name,
        address = excluded.address,
        updated_ms = excluded.updated_ms
    `);
    this.db.exec('BEGIN');
    try {
      delStmt.run(cleanLogin);
      let count = 0;
      for (const t of Array.isArray(tickets) ? tickets.slice(0, 150) : []) {
        const tid = Number(t?.id);
        if (!Number.isFinite(tid) || tid <= 0) continue;
        insStmt.run(
          cleanLogin,
          tid,
          String(t.name || '').slice(0, 200),
          String(t.statusName || '').slice(0, 80),
          String(t.bucket || 'IN_WORK').slice(0, 40),
          String(t.deadlineText || '').slice(0, 40),
          t.isOverdue ? 1 : 0,
          String(t.serviceName || '').slice(0, 100),
          String(t.address || '').slice(0, 200),
          nowMs
        );
        count += 1;
      }
      this.db.exec('COMMIT');
      return count;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  listEngineers() {
    const rows = this.db.prepare(`
      SELECT login, fio, platform, app_version, last_seen_ms, last_lat, last_lon, last_accuracy, last_address, last_geo_ms
      FROM engineers
      ORDER BY CASE WHEN fio <> '' THEN fio ELSE login END COLLATE NOCASE ASC
    `).all();
    return rows.map((r) => ({
      login: r.login,
      fio: r.fio,
      platform: r.platform,
      appVersion: r.app_version,
      lastSeenMs: r.last_seen_ms,
      lastSeenText: formatRuDateTime(r.last_seen_ms, this.tzOffsetMinutes),
      lastLat: r.last_lat,
      lastLon: r.last_lon,
      lastAccuracy: r.last_accuracy,
      lastAddress: r.last_address,
      lastGeoMs: r.last_geo_ms,
      lastGeoText: formatRuDateTime(r.last_geo_ms, this.tzOffsetMinutes)
    }));
  }

  getLiveSnapshot(nowMs = Date.now()) {
    const engineers = this.listEngineers();
    const ticketRows = this.db.prepare(`
      SELECT login, ticket_id, name, status_name, bucket, deadline_text, is_overdue, service_name, address
      FROM engineer_tickets
      ORDER BY is_overdue DESC, ticket_id DESC
    `).all();
    const ticketsByLogin = new Map();
    for (const row of ticketRows) {
      if (!ticketsByLogin.has(row.login)) ticketsByLogin.set(row.login, []);
      ticketsByLogin.get(row.login).push({
        id: row.ticket_id,
        name: row.name,
        statusName: row.status_name,
        bucket: row.bucket,
        deadlineText: row.deadline_text,
        isOverdue: Boolean(row.is_overdue),
        serviceName: row.service_name,
        address: row.address
      });
    }
    return engineers.map((eng) => {
      const tickets = ticketsByLogin.get(eng.login) || [];
      const inWorkCount = tickets.filter((t) => t.bucket === 'IN_WORK').length;
      const overdueCount = tickets.filter((t) => t.isOverdue).length;
      const ageMs = eng.lastSeenMs ? (nowMs - eng.lastSeenMs) : Number.POSITIVE_INFINITY;
      return {
        ...eng,
        isOnline: ageMs <= 15 * 60_000,
        inWorkCount,
        overdueCount,
        tickets
      };
    });
  }

  queryGeoHistory({ login = '', search = '', date = '', limit = 500 } = {}) {
    const clauses = [];
    const params = [];
    if (login) {
      clauses.push('LOWER(login) = LOWER(?)');
      params.push(login.trim());
    }
    if (search) {
      const q = `%${search.trim().toLowerCase()}%`;
      clauses.push('(LOWER(login) LIKE ? OR LOWER(fio) LIKE ? OR LOWER(address) LIKE ?)');
      params.push(q, q, q);
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const maxRows = Math.min(2000, Math.max(1, Number(limit) || 500));
    const rows = this.db.prepare(`
      SELECT id, login, fio, lat, lon, accuracy, address, event_type, ticket_id, platform, app_version, created_ms, created_text
      FROM geo_history
      ${whereSql}
      ORDER BY created_ms DESC
      LIMIT ?
    `).all(...params, maxRows);

    const mapped = rows.map((r) => ({
      id: r.id,
      login: r.login,
      fio: r.fio,
      lat: r.lat,
      lon: r.lon,
      accuracy: r.accuracy,
      address: r.address,
      eventType: r.event_type,
      ticketId: r.ticket_id,
      platform: r.platform,
      appVersion: r.app_version,
      createdMs: r.created_ms,
      createdText: r.created_text,
      isoDate: formatRuDateIso(r.created_ms, this.tzOffsetMinutes)
    }));
    if (date) {
      return mapped.filter((r) => r.isoDate === date.trim());
    }
    return mapped;
  }

  queryLogs({ login = '', search = '', level = '', eventType = '', date = '', limit = 500 } = {}) {
    const clauses = [];
    const params = [];
    if (login) {
      clauses.push('LOWER(login) = LOWER(?)');
      params.push(login.trim());
    }
    if (level) {
      clauses.push('LOWER(level) = LOWER(?)');
      params.push(level.trim());
    }
    if (eventType) {
      clauses.push('LOWER(event_type) = LOWER(?)');
      params.push(eventType.trim());
    }
    if (search) {
      const q = `%${search.trim().toLowerCase()}%`;
      clauses.push('(LOWER(login) LIKE ? OR LOWER(fio) LIKE ? OR LOWER(message) LIKE ? OR LOWER(details_json) LIKE ?)');
      params.push(q, q, q, q);
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const maxRows = Math.min(2000, Math.max(1, Number(limit) || 500));
    const rows = this.db.prepare(`
      SELECT id, login, fio, event_type, level, platform, app_version, client_time, created_ms, created_text, user_agent, message, details_json
      FROM diagnostic_logs
      ${whereSql}
      ORDER BY created_ms DESC
      LIMIT ?
    `).all(...params, maxRows);

    const mapped = rows.map((r) => ({
      id: r.id,
      login: r.login,
      fio: r.fio,
      eventType: r.event_type,
      level: r.level,
      platform: r.platform,
      appVersion: r.app_version,
      clientTime: r.client_time,
      createdMs: r.created_ms,
      createdText: r.created_text,
      userAgent: r.user_agent,
      message: r.message,
      detailsJson: r.details_json,
      isoDate: formatRuDateIso(r.created_ms, this.tzOffsetMinutes)
    }));
    if (date) {
      return mapped.filter((r) => r.isoDate === date.trim());
    }
    return mapped;
  }
}
