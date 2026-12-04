const test = require('node:test');
const assert = require('node:assert/strict');

const usersData = new Map();
const authData = new Map();

function createStore(data) {
  return {
    async get(key) {
      return data.get(key) || null;
    },
    async setJSON(key, value) {
      data.set(key, value);
    },
    async delete(key) {
      data.delete(key);
    },
  };
}

const authStorePath = require.resolve('../netlify/functions/auth-store');
require.cache[authStorePath] = {
  id: authStorePath,
  filename: authStorePath,
  loaded: true,
  exports: {
    getStore: async (_event, name = 'auth') => createStore(name === 'users' ? usersData : authData),
    ADMIN_EMAILS: [],
  },
};

const signup = require('../netlify/functions/auth-signup').handler;
const sendOtp = require('../netlify/functions/auth-send-otp').handler;
const verifyOtp = require('../netlify/functions/auth-verify-otp').handler;
const setupPassword = require('../netlify/functions/auth-account-setup').handler;
const login = require('../netlify/functions/auth-login').handler;
const webauthn = require('../netlify/functions/auth-webauthn').handler;
const { hashPassword, verifyPassword } = require('../netlify/functions/auth-credentials');

function request(body, headers = {}) {
  return {
    httpMethod: 'POST',
    headers: { host: 'vazhai.in', origin: 'https://vazhai.in', ...headers },
    body: JSON.stringify(body),
  };
}

test('password hashes use a random salt and reject malformed or incorrect hashes', () => {
  const hashA = hashPassword('correct horse battery');
  const hashB = hashPassword('correct horse battery');
  assert.notEqual(hashA, hashB);
  assert.equal(verifyPassword('correct horse battery', hashA), true);
  assert.equal(verifyPassword('incorrect password', hashA), false);
  assert.equal(verifyPassword('anything', 'invalid'), false);
});

test('signup verifies email before issuing a one-use password setup grant and session', async () => {
  const email = 'testperson@example.com';
  const created = await signup(request({ email: ' TestPerson@Example.com ' }));
  assert.equal(created.statusCode, 201);
  assert.deepEqual(usersData.get(email), {
    email,
    emailVerified: false,
    passwordHash: null,
    webauthnCredentials: [],
    createdAt: usersData.get(email).createdAt,
    updatedAt: usersData.get(email).updatedAt,
  });

  const unverifiedLogin = await login(request({ email, password: 'some-password' }));
  assert.equal(unverifiedLogin.statusCode, 403);
  assert.equal(JSON.parse(unverifiedLogin.body).action, 'verify-email');

  const originalLog = console.log;
  let logArgs;
  console.log = (...args) => { logArgs = args; };
  let otpSent;
  try {
    otpSent = await sendOtp(request({ email, purpose: 'signup' }, { host: 'localhost:8888' }));
  } finally {
    console.log = originalLog;
  }
  assert.equal(otpSent.statusCode, 200);
  const otpToken = JSON.parse(otpSent.body).otp_token;
  const otpClaims = JSON.parse(Buffer.from(otpToken.split('.')[0], 'base64url'));
  const otpRecord = authData.get(`otp:${email}`);
  assert.equal(Object.hasOwn(otpClaims, 'otp'), false);
  assert.equal(otpRecord.tokenId, otpClaims.tokenId);
  const otp = logArgs[3];
  const invalidCode = await verifyOtp(request({
    email,
    otp: '111111',
    purpose: 'signup',
    otp_token: otpToken,
  }));
  assert.equal(invalidCode.statusCode, 400);
  assert.equal(authData.get(`otp:${email}`).attempts, 1);

  const verification = await verifyOtp(request({
    email,
    otp,
    purpose: 'signup',
    otp_token: otpToken,
  }));
  assert.equal(verification.statusCode, 200);
  const setupToken = JSON.parse(verification.body).setupToken;
  assert.equal(usersData.get(email).emailVerified, true);
  assert.equal(authData.has(`otp:${email}`), false);
  const needsPassword = await login(request({ email, password: 'some-password' }));
  assert.equal(needsPassword.statusCode, 409);
  assert.equal(JSON.parse(needsPassword.body).action, 'password-setup');
  const replayedOtp = await verifyOtp(request({
    email,
    otp,
    purpose: 'signup',
    otp_token: otpToken,
  }));
  assert.equal(replayedOtp.statusCode, 400);

  const setup = await setupPassword(request({
    email,
    password: 'secure passphrase',
    setupToken,
    remember: false,
  }));
  assert.equal(setup.statusCode, 200);
  assert.match(setup.headers['Set-Cookie'], /HttpOnly/);
  assert.doesNotMatch(setup.headers['Set-Cookie'], /Max-Age/);
  assert.equal(verifyPassword('secure passphrase', usersData.get(email).passwordHash), true);
  assert.equal(usersData.has(`password-setup:${setupToken}`), false);

  const replay = await setupPassword(request({
    email,
    password: 'another password',
    setupToken,
  }));
  assert.equal(replay.statusCode, 403);

  const wrongPassword = await login(request({ email, password: 'incorrect password' }));
  assert.equal(wrongPassword.statusCode, 401);
  const rememberedLogin = await login(request({ email, password: 'secure passphrase', remember: true }));
  assert.equal(rememberedLogin.statusCode, 200);
  assert.match(rememberedLogin.headers['Set-Cookie'], /Max-Age=2592000/);

  const cookie = rememberedLogin.headers['Set-Cookie'].split(';')[0];
  const registration = await webauthn(request({ action: 'registration-options' }, { cookie }));
  assert.equal(registration.statusCode, 200);
  const registrationData = JSON.parse(registration.body);
  assert.ok(registrationData.options.challenge);
  assert.match(registrationData.challengeId, /^[a-f0-9]{64}$/);

  usersData.get(email).webauthnCredentials.push({
    id: 'AQIDBA',
    publicKey: 'AQIDBA',
    counter: 0,
    transports: ['internal'],
  });
  const authentication = await webauthn(request({
    action: 'authentication-options',
    email,
  }));
  assert.equal(authentication.statusCode, 200);
  assert.equal(JSON.parse(authentication.body).options.allowCredentials[0].id, 'AQIDBA');
});

test('signup rejects existing users and login points unknown emails to signup', async () => {
  const first = await signup(request({ email: 'duplicate@example.com' }));
  const duplicate = await signup(request({ email: 'DUPLICATE@example.com' }));
  assert.equal(first.statusCode, 201);
  assert.equal(duplicate.statusCode, 409);

  const missing = await login(request({ email: 'missing@example.com', password: 'some-password' }));
  assert.equal(missing.statusCode, 404);
  assert.equal(JSON.parse(missing.body).action, 'signup');
});

test('legacy OTP-only users are guided through OTP verification and first password setup', async () => {
  const email = 'testlegacy@example.com';
  authData.set(`user:${email}`, {
    email,
    roles: ['donor'],
    firstLogin: '2024-01-15T00:00:00.000Z',
  });

  const loginResponse = await login(request({ email, password: 'some-password' }));
  assert.equal(loginResponse.statusCode, 409);
  assert.equal(JSON.parse(loginResponse.body).action, 'password-setup');
  assert.match(JSON.parse(loginResponse.body).error, /previously using email OTP/);

  const originalLog = console.log;
  let logArgs;
  console.log = (...args) => { logArgs = args; };
  let otpSent;
  try {
    otpSent = await sendOtp(request({ email, purpose: 'password-setup' }, { host: 'localhost:8888' }));
  } finally {
    console.log = originalLog;
  }
  const otp = logArgs[3];
  const otpToken = JSON.parse(otpSent.body).otp_token;
  const verification = await verifyOtp(request({
    email,
    otp,
    purpose: 'password-setup',
    otp_token: otpToken,
  }));
  assert.equal(verification.statusCode, 200);
  assert.deepEqual(usersData.get(email), {
    email,
    emailVerified: true,
    passwordHash: null,
    webauthnCredentials: [],
    createdAt: '2024-01-15T00:00:00.000Z',
    updatedAt: usersData.get(email).updatedAt,
  });

  const setupToken = JSON.parse(verification.body).setupToken;
  const passwordResponse = await setupPassword(request({
    email,
    password: 'legacy account password',
    setupToken,
  }));
  assert.equal(passwordResponse.statusCode, 200);
  assert.equal(usersData.get(email).emailVerified, true);
  assert.equal(verifyPassword('legacy account password', usersData.get(email).passwordHash), true);
  assert.deepEqual(authData.get(`user:${email}`).roles, ['donor']);

  const passwordLogin = await login(request({ email, password: 'legacy account password' }));
  assert.equal(passwordLogin.statusCode, 200);
});

test('verified users can reset their password after email OTP verification', async () => {
  const email = 'testreset@example.com';
  usersData.set(email, {
    email,
    emailVerified: true,
    passwordHash: hashPassword('old password'),
    webauthnCredentials: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  const originalLog = console.log;
  let logArgs;
  console.log = (...args) => { logArgs = args; };
  let otpSent;
  try {
    otpSent = await sendOtp(request({ email, purpose: 'password-setup' }, { host: 'localhost:8888' }));
  } finally {
    console.log = originalLog;
  }
  assert.equal(otpSent.statusCode, 200);

  const otpToken = JSON.parse(otpSent.body).otp_token;
  const verification = await verifyOtp(request({
    email,
    otp: logArgs[3],
    purpose: 'password-setup',
    otp_token: otpToken,
  }));
  assert.equal(verification.statusCode, 200);

  const { setupToken } = JSON.parse(verification.body);
  const reset = await setupPassword(request({
    email,
    password: 'new secure password',
    setupToken,
  }));
  assert.equal(reset.statusCode, 200);
  assert.equal((await login(request({ email, password: 'old password' }))).statusCode, 401);
  assert.equal((await login(request({ email, password: 'new secure password' }))).statusCode, 200);
});
