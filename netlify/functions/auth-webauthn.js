const crypto = require('crypto');
const {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} = require('@simplewebauthn/server');
const { getStore } = require('./auth-store');
const { createSession, jsonResponse, normalizeEmail, validEmail } = require('./auth-credentials');

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

function requestHeaders(event) {
  return event.headers || {};
}

function expectedWebAuthn(event) {
  const headers = requestHeaders(event);
  const host = headers.host || headers['x-forwarded-host'] || '';
  const requestOrigin = headers.origin || '';
  const originHost = requestOrigin ? new URL(requestOrigin).host : '';
  const rpID = process.env.WEBAUTHN_RP_ID || host.split(':')[0] || originHost.split(':')[0];
  if (!rpID) throw new Error('WEBAUTHN_RP_ID is required when the request host is unavailable.');

  let origin = process.env.WEBAUTHN_ORIGIN;
  if (!origin) {
    if (requestOrigin && originHost === host) {
      origin = requestOrigin;
    } else {
      origin = `${host.startsWith('localhost') || host.startsWith('127.0.0.1') ? 'http' : 'https'}://${rpID}`;
    }
  }
  return { rpID, origin };
}

async function getSession(store, event) {
  const headers = requestHeaders(event);
  const cookies = headers.cookie || '';
  const authHeader = headers.authorization || '';
  const token = cookies.match(/vazhai_session=([^;]+)/)?.[1] ||
    (authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '');
  if (!token) return null;
  const session = await store.get(`session:${token}`, { type: 'json' });
  return session && Date.now() <= session.expiresAt ? session : null;
}

async function saveChallenge(store, type, email, challenge) {
  const challengeId = crypto.randomBytes(32).toString('hex');
  await store.setJSON(`webauthn-challenge:${challengeId}`, {
    type,
    email,
    challenge,
    expiresAt: Date.now() + CHALLENGE_TTL_MS,
  });
  return challengeId;
}

exports.handler = async function (event) {
  if (event.httpMethod === 'OPTIONS') return jsonResponse(200, {});
  if (event.httpMethod !== 'POST') return jsonResponse(405, { error: 'Method not allowed' });

  try {
    const body = JSON.parse(event.body || '{}');
    const authStore = await getStore(event);
    const usersStore = await getStore(event, 'users');
    const { action } = body;

    if (action === 'registration-options' || action === 'verify-registration') {
      const session = await getSession(authStore, event);
      if (!session) return jsonResponse(401, { error: 'Sign in before registering a passkey.' });
      const user = await usersStore.get(session.email, { type: 'json' });
      if (!user || !user.emailVerified) return jsonResponse(403, { error: 'A verified account is required.' });
      const { rpID } = expectedWebAuthn(event);

      if (action === 'registration-options') {
        const options = await generateRegistrationOptions({
          rpName: 'Vazhai',
          rpID,
          userID: crypto.createHash('sha256').update(session.email).digest(),
          userName: session.email,
          attestationType: 'none',
          excludeCredentials: (user.webauthnCredentials || []).map((credential) => ({
            id: credential.id,
            transports: credential.transports,
          })),
          authenticatorSelection: {
            residentKey: 'preferred',
            userVerification: 'preferred',
          },
        });
        const challengeId = await saveChallenge(usersStore, 'registration', session.email, options.challenge);
        return jsonResponse(200, { options, challengeId });
      }

      if (!/^[a-f0-9]{64}$/i.test(body.challengeId || '')) {
        return jsonResponse(400, { error: 'Passkey registration expired. Please try again.' });
      }
      const key = `webauthn-challenge:${body.challengeId}`;
      const challengeData = await usersStore.get(key, { type: 'json' });
      await usersStore.delete(key);
      if (!challengeData || challengeData.type !== 'registration' ||
          challengeData.email !== session.email || challengeData.expiresAt < Date.now()) {
        return jsonResponse(400, { error: 'Passkey registration expired. Please try again.' });
      }
      const { origin } = expectedWebAuthn(event);
      const result = await verifyRegistrationResponse({
        response: body.response,
        expectedChallenge: challengeData.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: false,
      });
      if (!result.verified || !result.registrationInfo) {
        return jsonResponse(400, { error: 'Passkey registration could not be verified.' });
      }

      const info = result.registrationInfo;
      const credential = info.credential;
      user.webauthnCredentials = Array.isArray(user.webauthnCredentials) ? user.webauthnCredentials : [];
      if (user.webauthnCredentials.some((item) => item.id === credential.id)) {
        return jsonResponse(409, { error: 'This passkey is already registered.' });
      }
      user.webauthnCredentials.push({
        id: credential.id,
        publicKey: Buffer.from(credential.publicKey).toString('base64url'),
        counter: credential.counter,
        transports: credential.transports || [],
        deviceType: info.credentialDeviceType,
        backedUp: info.credentialBackedUp,
      });
      user.updatedAt = new Date().toISOString();
      await usersStore.setJSON(session.email, user);
      return jsonResponse(200, { success: true });
    }

    const email = normalizeEmail(body.email);
    if (!validEmail(email)) return jsonResponse(400, { error: 'Valid email is required.' });
    const user = await usersStore.get(email, { type: 'json' });
    if (!user || !user.emailVerified || !user.webauthnCredentials?.length) {
      return jsonResponse(404, { error: 'No passkey is registered for this account.' });
    }
    const { rpID } = expectedWebAuthn(event);

    if (action === 'authentication-options') {
      const options = await generateAuthenticationOptions({
        rpID,
        allowCredentials: user.webauthnCredentials.map((credential) => ({
          id: credential.id,
          transports: credential.transports,
        })),
        userVerification: 'preferred',
      });
      const challengeId = await saveChallenge(usersStore, 'authentication', email, options.challenge);
      return jsonResponse(200, { options, challengeId });
    }

    if (action === 'verify-authentication') {
      if (!/^[a-f0-9]{64}$/i.test(body.challengeId || '')) {
        return jsonResponse(400, { error: 'Passkey sign-in expired. Please try again.' });
      }
      const key = `webauthn-challenge:${body.challengeId}`;
      const challengeData = await usersStore.get(key, { type: 'json' });
      await usersStore.delete(key);
      if (!challengeData || challengeData.type !== 'authentication' ||
          challengeData.email !== email || challengeData.expiresAt < Date.now()) {
        return jsonResponse(400, { error: 'Passkey sign-in expired. Please try again.' });
      }
      const credential = user.webauthnCredentials.find((item) => item.id === body.response?.id);
      if (!credential) return jsonResponse(401, { error: 'Passkey is not registered for this account.' });

      const { origin } = expectedWebAuthn(event);
      const result = await verifyAuthenticationResponse({
        response: body.response,
        expectedChallenge: challengeData.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential: {
          id: credential.id,
          publicKey: Buffer.from(credential.publicKey, 'base64url'),
          counter: credential.counter,
          transports: credential.transports,
        },
        requireUserVerification: false,
      });
      if (!result.verified) return jsonResponse(401, { error: 'Passkey could not be verified.' });

      credential.counter = result.authenticationInfo.newCounter;
      user.updatedAt = new Date().toISOString();
      await usersStore.setJSON(email, user);
      const session = await createSession(event, email, body.remember === true);
      return jsonResponse(200, {
        success: true,
        email,
        expiresAt: session.expiresAt,
      }, { 'Set-Cookie': session.cookie });
    }

    return jsonResponse(400, { error: 'Invalid passkey action.' });
  } catch (err) {
    console.error('[auth-webauthn] Exception:', err.message, err.stack);
    return jsonResponse(500, { error: 'Passkey request failed. Please try again.' });
  }
};
