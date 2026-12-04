// Netlify Function: POST /auth/verify-otp
// Verifies the email OTP, then either issues a password setup grant or creates a session
const { getStore, ADMIN_EMAILS } = require('./auth-store');
const crypto = require('crypto');
const { normalizeEmail } = require('./auth-credentials');

const CORS_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const MAX_ATTEMPTS = 5;
const SESSION_DURATION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const OTP_DURATION_MS = 10 * 60 * 1000; // 10 minutes

/** Verify the signed reference to the OTP stored in Netlify Blobs. */
function verifyOtpToken(token, email, purpose) {
  // Derive the signing key from an app secret (must be set in env)
  const secret = process.env.OTP_SIGNING_SECRET || process.env.SITE_ID || 'vazhai-dev-fallback-key';
  const parts = token.split('.');
  if (parts.length !== 2) return { valid: false, reason: 'Malformed token' };

  const [payloadB64, signature] = parts;
  if (!/^[a-f0-9]{64}$/i.test(signature)) return { valid: false, reason: 'Invalid token signature' };
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(payloadB64)
    .digest('hex');

  if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSig))) {
    return { valid: false, reason: 'Invalid token signature' };
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8'));
  } catch {
    return { valid: false, reason: 'Invalid token payload' };
  }

  // Validate payload fields
  if (payload.email !== email) return { valid: false, reason: 'Email mismatch' };
  if ((payload.purpose || 'login') !== purpose) return { valid: false, reason: 'OTP purpose mismatch' };
  if (!/^[a-f0-9]{32}$/i.test(payload.tokenId || '')) return { valid: false, reason: 'Invalid token payload' };
  if (payload.expiresAt && Date.now() > payload.expiresAt) return { valid: false, reason: 'OTP has expired. Please request a new one.' };

  return { valid: true, data: payload };
}

function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

exports.handler = async function (event, context) {
  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers: CORS_HEADERS, body: '' };
  }

  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  try {
    const { email, otp, otp_token, remember = true, purpose = 'login' } = JSON.parse(event.body || '{}');

    if (!email || !otp) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Email and OTP are required.' }) };
    }

    const normalizedEmail = normalizeEmail(email);
    if (!['login', 'signup', 'password-setup'].includes(purpose)) {
      return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Invalid OTP purpose.' }) };
    }

    // ── Test email bypass (local dev only): accept any OTP for emails starting with "test" ──
    const isLocalDev = process.env.NETLIFY_DEV === 'true' || (event.headers && event.headers.host && event.headers.host.includes('localhost'));
    const isTestEmail = isLocalDev && normalizedEmail.startsWith('test');

    // Variables to hold name/phone from OTP token
    let pendingName = '';
    let pendingPhone = '';

    if (isTestEmail) {
      console.log('[auth-verify-otp] Test email detected, accepting any OTP for', normalizedEmail);
      if (otp_token) {
        // Try to extract name/phone from token payload if possible, but don't fail on invalid signature
        try {
          const parts = otp_token.split('.');
          if (parts.length === 2) {
            const payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf-8'));
            pendingName = payload.name || '';
            pendingPhone = payload.phone || '';
          }
        } catch (_) {
          // Ignore parse errors - just use empty name/phone
        }
      }
    } else if (otp_token) {
      // The signed reference is not sufficient by itself; the OTP must also match
      // the short-lived value stored when the email was sent.
      const result = verifyOtpToken(otp_token, normalizedEmail, purpose);
      if (!result.valid) {
        console.log('[auth-verify-otp] Token verification failed:', result.reason);
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: result.reason }) };
      }
      const store = await getStore(event);
      const otpData = await store.get(`otp:${normalizedEmail}`, { type: 'json' });
      if (!otpData || otpData.tokenId !== result.data.tokenId) {
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'No active OTP found. Please request a new one.' }) };
      }
      if (otpData.expiresAt && Date.now() > otpData.expiresAt) {
        await store.delete(`otp:${normalizedEmail}`);
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'OTP has expired. Please request a new one.' }) };
      }
      if (otpData.attempts >= MAX_ATTEMPTS) {
        await store.delete(`otp:${normalizedEmail}`);
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Too many failed attempts. Please request a new OTP.' }) };
      }
      if (otpData.otp !== otp || otpData.purpose !== purpose) {
        otpData.attempts += 1;
        await store.setJSON(`otp:${normalizedEmail}`, otpData);
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Invalid OTP. Please try again.' }) };
      }
      await store.delete(`otp:${normalizedEmail}`);
      // Extract name/phone from token payload if present
      if (result.data) {
        pendingName = result.data.name || '';
        pendingPhone = result.data.phone || '';
      }
      console.log('[auth-verify-otp] OTP verified for', normalizedEmail);
    } else {
      // ── Fallback: blob-based OTP verification (for backward compatibility) ──
      console.log('[auth-verify-otp] No otp_token provided, falling back to blob store');
      const store = await getStore(event);

      const otpData = await store.get(`otp:${normalizedEmail}`, { type: 'json' });

      if (!otpData) {
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'No OTP found. Please request a new one.' }) };
      }
      if (otpData.expiresAt && Date.now() > otpData.expiresAt) {
        await store.delete(`otp:${normalizedEmail}`);
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'OTP has expired. Please request a new one.' }) };
      }
      if (otpData.purpose && otpData.purpose !== purpose) {
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'OTP purpose mismatch. Please request a new code.' }) };
      }
      if (otpData.attempts >= MAX_ATTEMPTS) {
        await store.delete(`otp:${normalizedEmail}`);
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Too many failed attempts. Please request a new OTP.' }) };
      }

      if (otpData.otp !== otp) {
        otpData.attempts += 1;
        await store.setJSON(`otp:${normalizedEmail}`, otpData);
        return { statusCode: 400, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Invalid OTP. Please try again.' }) };
      }

      // OTP verified — delete the stored OTP
      await store.delete(`otp:${normalizedEmail}`);
    }

    // Signup and password recovery verify ownership without creating a session.
    if (purpose === 'signup' || purpose === 'password-setup') {
      const usersStore = await getStore(event, 'users');
      let user = await usersStore.get(normalizedEmail, { type: 'json' });
      if (!user && purpose === 'password-setup') {
        const profileStore = await getStore(event);
        const legacyProfile = await profileStore.get(`user:${normalizedEmail}`, { type: 'json' });
        if (legacyProfile) {
          const now = new Date().toISOString();
          user = {
            email: normalizedEmail,
            emailVerified: true,
            passwordHash: null,
            webauthnCredentials: [],
            createdAt: legacyProfile.firstLogin || now,
            updatedAt: now,
          };
        }
      }
      if (!user) {
        return { statusCode: 404, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Account not found. Please sign up first.' }) };
      }

      user.emailVerified = true;
      user.updatedAt = new Date().toISOString();
      await usersStore.setJSON(normalizedEmail, user);

      const setupToken = crypto.randomBytes(32).toString('hex');
      await usersStore.setJSON(`password-setup:${setupToken}`, {
        email: normalizedEmail,
        expiresAt: Date.now() + OTP_DURATION_MS,
      });
      return {
        statusCode: 200,
        headers: CORS_HEADERS,
        body: JSON.stringify({
          success: true,
          email: normalizedEmail,
          passwordSetupRequired: true,
          setupToken,
          message: 'Email verified. Set a password to continue.',
        }),
      };
    }

    // ── Legacy OTP login session creation ──
    const usersStore = await getStore(event, 'users');
    const credentialUser = await usersStore.get(normalizedEmail, { type: 'json' });
    if (credentialUser && !credentialUser.emailVerified) {
      credentialUser.emailVerified = true;
      credentialUser.updatedAt = new Date().toISOString();
      await usersStore.setJSON(normalizedEmail, credentialUser);
    }

    const store = await getStore(event);
    const token = generateToken();
    const expiresAt = Date.now() + SESSION_DURATION_MS;

    await store.setJSON(`session:${token}`, {
      email: normalizedEmail,
      expiresAt,
      createdAt: Date.now(),
    });

    // Store/update user
    const userData = await store.get(`user:${normalizedEmail}`, { type: 'json' });
    if (!userData) {
      // Determine roles: admin if in ADMIN_EMAILS list
      const roles = ADMIN_EMAILS.includes(normalizedEmail) ? ['admin'] : [];
      await store.setJSON(`user:${normalizedEmail}`, {
        userId: crypto.randomUUID(),
        email: normalizedEmail,
        name: pendingName || '',
        phone: pendingPhone || '',
        roles: roles,
        role: roles.length > 0 ? roles[0] : null, // kept for backward compat
        firstLogin: new Date().toISOString(),
        lastLogin: new Date().toISOString(),
      });

      // Add to users list for admin dashboard listing
      const usersList = await store.get('users:list', { type: 'json' }) || [];
      if (!usersList.includes(normalizedEmail)) {
        usersList.push(normalizedEmail);
        await store.setJSON('users:list', usersList);
      }
    } else {
      // Older accounts may not have a stable identifier yet.
      if (!userData.userId) {
        userData.userId = crypto.randomUUID();
      }
      // For existing users, ensure admin role is set if they're in the admin list
      if (ADMIN_EMAILS.includes(normalizedEmail)) {
        // Migrate old single-role format to new array format if needed
        if (!Array.isArray(userData.roles)) {
          userData.roles = userData.role ? [userData.role] : [];
        }
        if (!userData.roles.includes('admin')) {
          userData.roles.push('admin');
        }
        // Also keep old format for backward compat
        userData.role = 'admin';
      }
      // Update name/phone if provided via OTP token and user doesn't already have them set
      if (pendingName && !userData.name) {
        userData.name = pendingName;
      }
      if (pendingPhone && !userData.phone) {
        userData.phone = pendingPhone;
      }
      // Also ensure user is in the users list
      const usersList = await store.get('users:list', { type: 'json' }) || [];
      if (!usersList.includes(normalizedEmail)) {
        usersList.push(normalizedEmail);
        await store.setJSON('users:list', usersList);
      }
      userData.lastLogin = new Date().toISOString();
      await store.setJSON(`user:${normalizedEmail}`, userData);
    }

    const secure = (event.headers.origin || '').startsWith('https://') || event.headers['x-forwarded-proto'] === 'https';
    const maxAge = remember ? `; Max-Age=${SESSION_DURATION_MS / 1000}` : '';
    return {
      statusCode: 200,
      headers: {
        ...CORS_HEADERS,
        'Set-Cookie': `vazhai_session=${token}; Path=/; SameSite=Lax; HttpOnly${maxAge}${secure ? '; Secure' : ''}`,
      },
      body: JSON.stringify({
        success: true,
        token,
        email: normalizedEmail,
        message: 'Login successful.',
      }),
    };
  } catch (err) {
    console.error('[auth-verify-otp] Exception:', err.message, err.stack);
    return { statusCode: 500, headers: CORS_HEADERS, body: JSON.stringify({ error: 'Server error. Please try again.' }) };
  }
};