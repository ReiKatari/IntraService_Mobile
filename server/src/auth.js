import crypto from 'node:crypto';

export const SESSION_COOKIE_NAME = 'intra_portal_sid';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

function timingSafeStrEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyPassword(plainInput, storedPassword) {
  const input = String(plainInput || '');
  const expected = String(storedPassword || '');
  if (!input || !expected) return false;
  if (expected.startsWith('scrypt$')) {
    const parts = expected.split('$');
    if (parts.length !== 3) return false;
    const [, salt, expectedHex] = parts;
    const derivedHex = crypto.scryptSync(input, salt, expectedHex.length / 2).toString('hex');
    return timingSafeStrEqual(derivedHex, expectedHex);
  }
  return timingSafeStrEqual(input, expected);
}

export function buildAuthConfig(overrides = {}) {
  const secret = String(overrides.sessionSecret || process.env.SESSION_SECRET || '').trim() || crypto.randomBytes(32).toString('hex');
  const adminUsername = String(overrides.adminUsername || process.env.ADMIN_USERNAME || 'admin').trim();
  const adminPassword = String(overrides.adminPassword || process.env.ADMIN_PASSWORD || '').trim();

  let managers = Array.isArray(overrides.managers) ? overrides.managers : null;
  if (!managers) {
    const rawJson = String(process.env.MANAGERS_JSON || '').trim();
    if (rawJson) {
      try {
        const parsed = JSON.parse(rawJson);
        if (Array.isArray(parsed)) managers = parsed;
      } catch {
        managers = [];
      }
    } else {
      managers = [];
    }
  }
  return { secret, adminUsername, adminPassword, managers };
}

export function authenticatePortalUser(username, password, authCfg) {
  const cleanUser = String(username || '').trim();
  const cleanPass = String(password || '');
  if (!cleanUser || !cleanPass) return null;

  if (authCfg.adminPassword && timingSafeStrEqual(cleanUser.toLowerCase(), authCfg.adminUsername.toLowerCase())) {
    if (verifyPassword(cleanPass, authCfg.adminPassword)) {
      return { username: authCfg.adminUsername, displayName: 'Администратор', role: 'admin' };
    }
    return null;
  }

  for (const m of authCfg.managers || []) {
    if (!m || !m.username || !m.password) continue;
    if (timingSafeStrEqual(cleanUser.toLowerCase(), String(m.username).trim().toLowerCase())) {
      if (verifyPassword(cleanPass, m.password)) {
        return {
          username: String(m.username).trim(),
          displayName: String(m.displayName || m.username).trim(),
          role: 'manager'
        };
      }
      return null;
    }
  }
  return null;
}

export function signSessionCookie(user, secret) {
  const payloadObj = {
    u: user.username,
    d: user.displayName,
    r: user.role,
    exp: Date.now() + SESSION_TTL_MS
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

export function verifySessionCookie(token, secret) {
  const raw = String(token || '').trim();
  const dotIdx = raw.indexOf('.');
  if (dotIdx <= 0) return null;
  const payloadB64 = raw.slice(0, dotIdx);
  const sig = raw.slice(dotIdx + 1);
  const expectedSig = crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
  if (!timingSafeStrEqual(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!parsed || !parsed.u || !parsed.r || Number(parsed.exp) < Date.now()) return null;
    return { username: parsed.u, displayName: parsed.d || parsed.u, role: parsed.r };
  } catch {
    return null;
  }
}

export function parseCookies(headerValue) {
  const out = {};
  for (const part of String(headerValue || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}
