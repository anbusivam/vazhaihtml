const { getStore } = require('./auth-store');
const {
  jsonResponse,
  normalizeEmail,
  validEmail,
} = require('./auth-credentials');

exports.handler = async function (event) {
  if (event.httpMethod === 'OPTIONS') return jsonResponse(200, {});
  if (event.httpMethod !== 'POST') return jsonResponse(405, { error: 'Method not allowed' });

  try {
    const { email } = JSON.parse(event.body || '{}');
    const normalizedEmail = normalizeEmail(email);
    if (!validEmail(normalizedEmail)) return jsonResponse(400, { error: 'Valid email is required.' });

    const store = await getStore(event, 'users');
    const existing = await store.get(normalizedEmail, { type: 'json' });
    if (existing) return jsonResponse(409, { error: 'An account already exists. Please log in.' });

    const now = new Date().toISOString();
    await store.setJSON(normalizedEmail, {
      email: normalizedEmail,
      emailVerified: false,
      passwordHash: null,
      webauthnCredentials: [],
      createdAt: now,
      updatedAt: now,
    });

    return jsonResponse(201, { success: true, email: normalizedEmail });
  } catch (err) {
    console.error('[auth-signup] Exception:', err.message, err.stack);
    return jsonResponse(500, { error: 'Unable to create account. Please try again.' });
  }
};
