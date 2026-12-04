const { getStore } = require('./auth-store');
const {
  createSession,
  hashPassword,
  jsonResponse,
  normalizeEmail,
  validEmail,
} = require('./auth-credentials');

exports.handler = async function (event) {
  if (event.httpMethod === 'OPTIONS') return jsonResponse(200, {});
  if (event.httpMethod !== 'POST') return jsonResponse(405, { error: 'Method not allowed' });

  try {
    const { email, password, setupToken, remember = true } = JSON.parse(event.body || '{}');
    const normalizedEmail = normalizeEmail(email);
    if (!validEmail(normalizedEmail) || typeof password !== 'string' || password.length < 8 || password.length > 128) {
      return jsonResponse(400, { error: 'Use a valid email and a password between 8 and 128 characters.' });
    }
    if (typeof setupToken !== 'string' || !/^[a-f0-9]{64}$/i.test(setupToken)) {
      return jsonResponse(400, { error: 'Email verification is required before setting a password.' });
    }

    const usersStore = await getStore(event, 'users');
    const grantKey = `password-setup:${setupToken}`;
    const grant = await usersStore.get(grantKey, { type: 'json' });
    if (!grant || grant.email !== normalizedEmail || grant.expiresAt < Date.now()) {
      if (grant) await usersStore.delete(grantKey);
      return jsonResponse(403, { error: 'Email verification expired. Please verify your email again.' });
    }

    const user = await usersStore.get(normalizedEmail, { type: 'json' });
    if (!user || !user.emailVerified) {
      return jsonResponse(404, { error: 'Verified account not found. Please sign up again.' });
    }

    user.passwordHash = hashPassword(password);
    user.updatedAt = new Date().toISOString();
    await usersStore.setJSON(normalizedEmail, user);
    await usersStore.delete(grantKey);

    const session = await createSession(event, normalizedEmail, remember === true);
    return jsonResponse(200, {
      success: true,
      email: normalizedEmail,
      expiresAt: session.expiresAt,
    }, { 'Set-Cookie': session.cookie });
  } catch (err) {
    console.error('[auth-account-setup] Exception:', err.message, err.stack);
    return jsonResponse(500, { error: 'Unable to set password. Please try again.' });
  }
};
