const crypto = require('crypto');
const { getStore, ADMIN_EMAILS } = require('./auth-store');

const SESSION_DURATION_MS = 30 * 24 * 60 * 60 * 1000;
const CORS_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

function verifyPassword(password, passwordHash) {
  if (typeof passwordHash !== 'string') return false;
  const [saltHex, hashHex, ...extra] = passwordHash.split(':');
  if (extra.length || !/^[a-f0-9]{32}$/i.test(saltHex || '') || !/^[a-f0-9]{128}$/i.test(hashHex || '')) {
    return false;
  }
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

async function createSession(event, email, remember, pendingName = '', pendingPhone = '') {
  const store = await getStore(event);
  const token = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const expiresAt = now + SESSION_DURATION_MS;
  await store.setJSON(`session:${token}`, { email, expiresAt, createdAt: now });

  const userData = await store.get(`user:${email}`, { type: 'json' });
  if (!userData) {
    const roles = ADMIN_EMAILS.includes(email) ? ['admin'] : [];
    await store.setJSON(`user:${email}`, {
      userId: crypto.randomUUID(),
      email,
      name: pendingName || '',
      phone: pendingPhone || '',
      roles,
      role: roles[0] || null,
      firstLogin: new Date(now).toISOString(),
      lastLogin: new Date(now).toISOString(),
    });
  } else {
    if (!userData.userId) userData.userId = crypto.randomUUID();
    if (ADMIN_EMAILS.includes(email)) {
      if (!Array.isArray(userData.roles)) userData.roles = userData.role ? [userData.role] : [];
      if (!userData.roles.includes('admin')) userData.roles.push('admin');
      userData.role = 'admin';
    }
    if (pendingName && !userData.name) userData.name = pendingName;
    if (pendingPhone && !userData.phone) userData.phone = pendingPhone;
    userData.lastLogin = new Date(now).toISOString();
    await store.setJSON(`user:${email}`, userData);
  }

  const usersList = await store.get('users:list', { type: 'json' }) || [];
  if (!usersList.includes(email)) {
    usersList.push(email);
    await store.setJSON('users:list', usersList);
  }

  const origin = event.headers.origin || '';
  const secure = origin.startsWith('https://') || event.headers['x-forwarded-proto'] === 'https';
  const maxAge = remember ? `; Max-Age=${SESSION_DURATION_MS / 1000}` : '';
  const cookie = `vazhai_session=${token}; Path=/; SameSite=Lax; HttpOnly${maxAge}${secure ? '; Secure' : ''}`;
  return { token, expiresAt, cookie };
}

function jsonResponse(statusCode, body, extraHeaders = {}) {
  return {
    statusCode,
    headers: { ...CORS_HEADERS, ...extraHeaders },
    body: JSON.stringify(body),
  };
}

module.exports = {
  SESSION_DURATION_MS,
  CORS_HEADERS,
  createSession,
  hashPassword,
  jsonResponse,
  normalizeEmail,
  validEmail,
  verifyPassword,
};
