import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatRuDateTime, sanitizeDetails } from '../src/db.js';
import { createPortalServer } from '../src/server.js';

function startTestServer(extraOpts = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'intra-portal-test-'));
  const dbPath = path.join(tmpDir, 'portal.db');
  const server = createPortalServer({
    dbPath,
    sessionSecret: 'test-session-secret-0123456789abcdef',
    adminUsername: 'reikatari',
    adminPassword: 'AdminStrongPassword!1',
    managers: [
      { username: 'mgr1', password: 'ManagerPassword!1', displayName: 'Менеджер Иван' }
    ],
    tzOffsetMinutes: 180,
    ...extraOpts
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => {
          server.close(() => {
            fs.rmSync(tmpDir, { recursive: true, force: true });
            done();
          });
        })
      });
    });
  });
}

test('formatRuDateTime formats Moscow dd.MM.yyyy HH:mm and sanitizeDetails strips secrets', () => {
  // 2026-12-08T06:05:00Z + 180 min = 08.12.2026 09:05 MSK
  const utcMs = Date.UTC(2026, 11, 8, 6, 5, 0);
  assert.equal(formatRuDateTime(utcMs, 180), '08.12.2026 09:05');

  const clean = sanitizeDetails({
    password: 'hidden',
    Authorization: 'Basic 123',
    token: 'tok',
    nested: { cookieSecret: 'c', errorCode: 'CORS_BLOCKED' },
    diag: 'TIMEOUT_26s'
  });
  assert.deepEqual(clean, { nested: { errorCode: 'CORS_BLOCKED' }, diag: 'TIMEOUT_26s' });
});

test('server ingests telemetry/geo/tickets and enforces admin-only RBAC on hidden logs', async () => {
  const app = await startTestServer();
  try {
    const tsMs = Date.UTC(2026, 11, 8, 7, 15, 0); // 08.12.2026 10:15 MSK

    // 1. Ingest diagnostic log with secret fields inside details
    const logResp = await fetch(`${app.baseUrl}/api/telemetry/log`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        eventType: 'LOGIN_ERROR',
        level: 'error',
        login: 'm.petukhov',
        fio: 'Петухов Максим',
        platform: 'pwa-ios',
        appVersion: '2.9.4',
        timestampMs: tsMs,
        message: 'Сервер недоступен',
        details: { diagnostic: 'CORS_BLOCKED', password: 'must-be-stripped', authorization: 'Basic x' }
      })
    });
    assert.equal(logResp.status, 200);
    const logJson = await logResp.json();
    assert.equal(logJson.createdText, '08.12.2026 10:15');

    // 2. Ingest geolocation point
    const geoResp = await fetch(`${app.baseUrl}/api/telemetry/geo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        login: 'm.petukhov',
        fio: 'Петухов Максим',
        lat: 55.7558,
        lon: 37.6173,
        accuracy: 12,
        address: 'Москва, ул. Тверская, 1',
        eventType: 'APP_BOOT',
        timestampMs: tsMs
      })
    });
    assert.equal(geoResp.status, 200);

    // 3. Ingest active tickets snapshot
    const tResp = await fetch(`${app.baseUrl}/api/telemetry/tickets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        login: 'm.petukhov',
        fio: 'Петухов Максим',
        tickets: [
          { id: 740393, name: 'Замена картриджа', statusName: 'В работе', bucket: 'IN_WORK', isOverdue: true }
        ]
      })
    });
    assert.equal(tResp.status, 200);

    // 4. Anonymous access rejected with 401
    assert.equal((await fetch(`${app.baseUrl}/api/manager/live`)).status, 401);
    assert.equal((await fetch(`${app.baseUrl}/api/admin/logs`)).status, 401);

    // 5. Manager login -> allowed on /api/manager/*, STRICTLY 403 on /api/admin/logs*
    const mgrLogin = await fetch(`${app.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'mgr1', password: 'ManagerPassword!1' })
    });
    assert.equal(mgrLogin.status, 200);
    const mgrCookie = mgrLogin.headers.get('set-cookie').split(';')[0];

    const liveResp = await fetch(`${app.baseUrl}/api/manager/live`, { headers: { Cookie: mgrCookie } });
    assert.equal(liveResp.status, 200);
    const liveData = await liveResp.json();
    assert.equal(liveData.engineers.length, 1);
    assert.equal(liveData.engineers[0].login, 'm.petukhov');
    assert.equal(liveData.engineers[0].lastGeoText, '08.12.2026 10:15');
    assert.equal(liveData.engineers[0].inWorkCount, 1);

    const histResp = await fetch(`${app.baseUrl}/api/manager/geo-history?login=m.petukhov`, {
      headers: { Cookie: mgrCookie }
    });
    assert.equal(histResp.status, 200);
    const histData = await histResp.json();
    assert.equal(histData.items.length, 1);
    assert.equal(histData.items[0].createdText, '08.12.2026 10:15');
    assert.equal(histData.items[0].address, 'Москва, ул. Тверская, 1');

    assert.equal((await fetch(`${app.baseUrl}/api/admin/logs`, { headers: { Cookie: mgrCookie } })).status, 403);
    assert.equal((await fetch(`${app.baseUrl}/api/admin/logs.csv`, { headers: { Cookie: mgrCookie } })).status, 403);

    // 6. Admin login -> full access to /api/admin/logs and /api/admin/logs.csv with redacted secrets
    const admLogin = await fetch(`${app.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'reikatari', password: 'AdminStrongPassword!1' })
    });
    assert.equal(admLogin.status, 200);
    const admCookie = admLogin.headers.get('set-cookie').split(';')[0];

    const logsResp = await fetch(`${app.baseUrl}/api/admin/logs?login=m.petukhov`, {
      headers: { Cookie: admCookie }
    });
    assert.equal(logsResp.status, 200);
    const logsData = await logsResp.json();
    assert.equal(logsData.items.length, 1);
    assert.equal(logsData.items[0].createdText, '08.12.2026 10:15');
    assert.ok(logsData.items[0].detailsJson.includes('CORS_BLOCKED'));
    assert.ok(!logsData.items[0].detailsJson.includes('must-be-stripped'));

    const csvResp = await fetch(`${app.baseUrl}/api/admin/logs.csv`, {
      headers: { Cookie: admCookie }
    });
    assert.equal(csvResp.status, 200);
    const csvBuf = Buffer.from(await csvResp.arrayBuffer());
    assert.equal(csvBuf[0], 0xef);
    assert.equal(csvBuf[1], 0xbb);
    assert.equal(csvBuf[2], 0xbf);
    const csvText = csvBuf.toString('utf8');
    assert.ok(csvText.includes('m.petukhov'));
    assert.ok(csvText.includes('08.12.2026 10:15'));
  } finally {
    await app.close();
  }
});

test('all server backend and portal JS files pass node --check syntax validation', () => {
  const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const files = [
    path.join(serverDir, 'src', 'db.js'),
    path.join(serverDir, 'src', 'auth.js'),
    path.join(serverDir, 'src', 'server.js'),
    path.join(serverDir, 'public', 'portal.js')
  ];
  for (const f of files) {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
  }
});
