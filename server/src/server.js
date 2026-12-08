import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SESSION_COOKIE_NAME,
  authenticatePortalUser,
  buildAuthConfig,
  parseCookies,
  signSessionCookie,
  verifySessionCookie
} from './auth.js';
import { PortalDb, formatLogsCsv } from './db.js';

const MAX_BODY_BYTES = 64 * 1024;

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml'
};

function sendJson(res, status, obj, extraHeaders = {}) {
  const payload = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(payload);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error('Payload too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('Invalid JSON');
    err.statusCode = 400;
    throw err;
  }
}

export function createPortalServer(options = {}) {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const defaultPublicDir = path.resolve(__dirname, '..', 'public');
  const publicDir = options.publicDir || defaultPublicDir;
  const dbPath = options.dbPath || process.env.DB_PATH || ':memory:';
  const tzOffsetMinutes = Number(options.tzOffsetMinutes ?? process.env.TZ_OFFSET_MINUTES ?? 180);
  const telemetryKey = String(options.telemetryKey ?? process.env.TELEMETRY_KEY ?? '').trim();

  const authCfg = buildAuthConfig(options);
  const db = new PortalDb(dbPath, { tzOffsetMinutes });

  function getSessionUser(req) {
    const cookies = parseCookies(req.headers.cookie);
    return verifySessionCookie(cookies[SESSION_COOKIE_NAME], authCfg.secret);
  }

  function checkTelemetryKey(req) {
    if (!telemetryKey) return true;
    const provided = String(req.headers['x-telemetry-key'] || '').trim();
    return provided === telemetryKey;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = parsedUrl.pathname;
      const method = (req.method || 'GET').toUpperCase();

      if (method === 'OPTIONS' && pathname.startsWith('/api/')) {
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { ok: true, time: new Date().toISOString() });
        return;
      }

      // Auth routes
      if (method === 'POST' && pathname === '/api/auth/login') {
        const body = await readJsonBody(req);
        const user = authenticatePortalUser(body.username, body.password, authCfg);
        if (!user) {
          sendJson(res, 401, { error: 'Неверный логин или пароль' });
          return;
        }
        const token = signSessionCookie(user, authCfg.secret);
        sendJson(res, 200, { user }, {
          'Set-Cookie': `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        sendJson(res, 200, { ok: true }, {
          'Set-Cookie': `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/auth/me') {
        const user = getSessionUser(req);
        if (!user) {
          sendJson(res, 401, { error: 'Требуется авторизация' });
          return;
        }
        sendJson(res, 200, { user });
        return;
      }

      // Telemetry ingest routes (called silently by Android / iOS / PWA clients)
      if (method === 'POST' && pathname === '/api/telemetry/log') {
        if (!checkTelemetryKey(req)) {
          sendJson(res, 403, { error: 'Invalid telemetry key' });
          return;
        }
        const body = await readJsonBody(req);
        const saved = db.insertLog(body || {});
        sendJson(res, 200, { ok: true, ...saved });
        return;
      }

      if (method === 'POST' && pathname === '/api/telemetry/geo') {
        if (!checkTelemetryKey(req)) {
          sendJson(res, 403, { error: 'Invalid telemetry key' });
          return;
        }
        const body = await readJsonBody(req);
        const saved = db.insertGeo(body || {});
        sendJson(res, 200, { ok: true, ...saved });
        return;
      }

      if (method === 'POST' && pathname === '/api/telemetry/tickets') {
        if (!checkTelemetryKey(req)) {
          sendJson(res, 403, { error: 'Invalid telemetry key' });
          return;
        }
        const body = await readJsonBody(req);
        const count = db.replaceEngineerTickets(body || {});
        sendJson(res, 200, { ok: true, count });
        return;
      }

      // Manager + Admin routes
      if (method === 'GET' && pathname === '/api/manager/engineers') {
        const user = getSessionUser(req);
        if (!user) {
          sendJson(res, 401, { error: 'Требуется авторизация' });
          return;
        }
        sendJson(res, 200, { engineers: db.listEngineers() });
        return;
      }

      if (method === 'GET' && pathname === '/api/manager/live') {
        const user = getSessionUser(req);
        if (!user) {
          sendJson(res, 401, { error: 'Требуется авторизация' });
          return;
        }
        sendJson(res, 200, { engineers: db.getLiveSnapshot() });
        return;
      }

      if (method === 'GET' && pathname === '/api/manager/geo-history') {
        const user = getSessionUser(req);
        if (!user) {
          sendJson(res, 401, { error: 'Требуется авторизация' });
          return;
        }
        const rows = db.queryGeoHistory({
          login: parsedUrl.searchParams.get('login') || '',
          search: parsedUrl.searchParams.get('search') || '',
          date: parsedUrl.searchParams.get('date') || '',
          limit: parsedUrl.searchParams.get('limit') || '500'
        });
        sendJson(res, 200, { items: rows });
        return;
      }

      // Admin-only routes (strictly forbidden for manager role)
      if (method === 'GET' && (pathname === '/api/admin/logs' || pathname === '/api/admin/logs.csv')) {
        const user = getSessionUser(req);
        if (!user) {
          sendJson(res, 401, { error: 'Требуется авторизация' });
          return;
        }
        if (user.role !== 'admin') {
          sendJson(res, 403, { error: 'Доступ к скрытым логам разрешён только администратору' });
          return;
        }
        const rows = db.queryLogs({
          login: parsedUrl.searchParams.get('login') || '',
          search: parsedUrl.searchParams.get('search') || '',
          level: parsedUrl.searchParams.get('level') || '',
          eventType: parsedUrl.searchParams.get('eventType') || '',
          date: parsedUrl.searchParams.get('date') || '',
          limit: parsedUrl.searchParams.get('limit') || '500'
        });
        if (pathname === '/api/admin/logs.csv') {
          const csv = formatLogsCsv(rows);
          res.writeHead(200, {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': 'attachment; filename="intraservice-logs.csv"',
            'Cache-Control': 'no-store'
          });
          res.end(csv);
          return;
        }
        sendJson(res, 200, { items: rows });
        return;
      }

      // Static portal fallback
      if (method === 'GET') {
        const relPath = pathname.startsWith('/portal/')
          ? pathname.slice('/portal/'.length)
          : (pathname === '/' || pathname === '/portal' ? 'index.html' : pathname.replace(/^\/+/, ''));
        const safeRel = relPath || 'index.html';
        const resolved = path.resolve(publicDir, safeRel);
        if (resolved.startsWith(path.resolve(publicDir)) && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          const ext = path.extname(resolved).toLowerCase();
          res.writeHead(200, { 'Content-Type': MIME_BY_EXT[ext] || 'application/octet-stream' });
          fs.createReadStream(resolved).pipe(res);
          return;
        }
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      sendJson(res, status, { error: err?.message || 'Internal server error' });
    }
  });

  server.db = db;
  server.on('close', () => {
    try { db.close(); } catch {}
  });
  return server;
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  const port = Number(process.env.PORT || 8080);
  const host = process.env.HOST || '0.0.0.0';
  const server = createPortalServer();
  server.listen(port, host, () => {
    console.log(`IntraService Portal API listening on http://${host}:${port}`);
  });
}
