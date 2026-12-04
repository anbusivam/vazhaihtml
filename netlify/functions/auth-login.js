const { getStore } = require('./auth-store');
const {
  createSession,
  jsonResponse,
  normalizeEmail,
  validEmail,
  verifyPassword,
} = require('./auth-credentials');

exports.handler = async function (event) {
  if (event.httpMethod === 'OPTIONS') return jsonResponse(200, {});
  if (event.httpMethod !== 'POST') return jsonResponse(405, { error: 'Method not allowed' });

  try {
    const { email, password, remember = true } = JSON.parse(event.body || '{}');
    const normalizedEmail = normalizeEmail(email);
    if (!validEmail(normalizedEmail)) return jsonResponse(400, { error: 'Valid email is required.' });
    if (typeof password !== 'string') {
      return jsonResponse(400, { error: 'Email and password are required.' });
    }
    if (password.length > 128) return jsonResponse(400, { error: 'Password cannot exceed 128 characters.' });

    const store = await getStore(event, 'users');
    const user = await store.get(normalizedEmail, { type: 'json' });
    if (!user) {
      const profileStore = await getStore(event);
      const legacyProfile = await profileStore.get(`user:${normalizedEmail}`, { type: 'json' });
      if (legacyProfile) {
        return jsonResponse(409, {
          error: 'This account was previously using email OTP. Verify your email to set a password.',
          action: 'password-setup',
        });
      }
      return jsonResponse(404, {
        error: 'No account was found for this email. Please sign up first.',
        action: 'signup',
      });
    }
    if (!user.emailVerified) {
      return jsonResponse(403, {
        error: 'Verify your email address before logging in.',
        action: 'verify-email',
      });
    }
    if (!user.passwordHash) {
      return jsonResponse(409, {
        error: 'Set a password to finish setting up your account.',
        action: 'password-setup',
      });
    }
    if (!verifyPassword(password, user.passwordHash)) {
      return jsonResponse(401, { error: 'Email or password is incorrect.' });
    }

    const session = await createSession(event, normalizedEmail, remember === true);
    return jsonResponse(200, {
      success: true,
      email: normalizedEmail,
      expiresAt: session.expiresAt,
    }, { 'Set-Cookie': session.cookie });
  } catch (err) {
    console.error('[auth-login] Exception:', err.message, err.stack);
    return jsonResponse(500, { error: 'Unable to log in. Please try again.' });
  }
};
