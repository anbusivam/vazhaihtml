let currentEmail = '';
let currentOtpPurpose = '';
let currentOtpToken = '';
let setupToken = '';
let isPasswordReset = false;
let rememberSession = true;
let redirectAfterLogin = '';
let resendInterval;

document.addEventListener('DOMContentLoaded', () => {
  redirectAfterLogin = new URLSearchParams(window.location.search).get('redirect') || '';
  document.getElementById('login-form').addEventListener('submit', login);
  document.getElementById('signup-form').addEventListener('submit', signup);
  document.getElementById('otp-form').addEventListener('submit', verifyOTP);
  document.getElementById('password-form').addEventListener('submit', setPassword);
  document.querySelectorAll('.password-toggle').forEach((button) => {
    button.addEventListener('click', () => {
      const input = button.closest('.password-input-wrap').querySelector('input');
      const isVisible = input.type === 'text';
      input.type = isVisible ? 'password' : 'text';
      const label = isVisible ? 'Show password' : 'Hide password';
      button.setAttribute('aria-label', label);
      button.setAttribute('title', label);
      button.setAttribute('aria-pressed', String(!isVisible));
    });
  });
  document.getElementById('show-signup').addEventListener('click', (event) => {
    event.preventDefault();
    showMode('signup');
  });
  document.getElementById('show-login').addEventListener('click', (event) => {
    event.preventDefault();
    showMode('login');
  });
  document.getElementById('forgot-password').addEventListener('click', (event) => {
    event.preventDefault();
    const emailInput = document.getElementById('login-email');
    if (!emailInput.checkValidity()) {
      emailInput.reportValidity();
      emailInput.focus();
      return;
    }
    isPasswordReset = true;
    rememberSession = document.getElementById('login-remember').checked;
    requestOTP(emailInput.value.trim().toLowerCase(), 'password-setup');
  });
  document.getElementById('send-passkey').addEventListener('click', signInWithPasskey);
  document.getElementById('register-passkey').addEventListener('click', registerPasskey);
  document.getElementById('skip-passkey').addEventListener('click', continueToDashboard);
  document.getElementById('different-email').addEventListener('click', () => showMode('login'));
  document.getElementById('resend-otp').addEventListener('click', () => {
    if (!document.getElementById('resend-otp').disabled) requestOTP(currentEmail, currentOtpPurpose);
  });
  checkSession();
});

function showStep(id) {
  document.querySelectorAll('.login-step').forEach((step) => step.classList.remove('active'));
  document.getElementById(id).classList.add('active');
}

function showMode(mode) {
  isPasswordReset = false;
  document.getElementById('login-form').hidden = mode !== 'login';
  document.getElementById('signup-form').hidden = mode !== 'signup';
  document.getElementById('login-heading').textContent = mode === 'login' ? 'Log In' : 'Create Account';
  document.getElementById('login-description').textContent = mode === 'login'
    ? 'Sign in to your Vazhai account'
    : 'Create an account and verify your email';
  showError('login-error', '');
  showError('signup-error', '');
  showStep('step-email');
  document.getElementById(mode === 'login' ? 'login-email' : 'signup-email').focus();
}

function showError(id, message) {
  const element = document.getElementById(id);
  element.textContent = message || '';
  element.style.display = message ? 'block' : 'none';
}

async function postJson(url, payload) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await response.json();
  return { response, data };
}

async function checkSession() {
  try {
    const response = await fetch('/auth/check');
    const data = await response.json();
    if (data.authenticated) window.location.href = redirectAfterLogin || '/dashboard';
  } catch (error) {
    console.error('Session check failed', error);
  }
}

async function login(event) {
  event.preventDefault();
  isPasswordReset = false;
  const email = document.getElementById('login-email').value.trim().toLowerCase();
  const password = document.getElementById('login-password').value;
  rememberSession = document.getElementById('login-remember').checked;
  showError('login-error', '');
  try {
    const { response, data } = await postJson('/auth/login', {
      email,
      password,
      remember: rememberSession,
    });
    if (response.ok) {
      localStorage.removeItem('vazhai_session');
      window.location.href = redirectAfterLogin || '/dashboard';
      return;
    }
    if (data.action === 'signup') {
      showError('login-error', `${data.error} Use the sign-up link below.`);
      return;
    }
    if (data.action === 'verify-email' || data.action === 'password-setup') {
      await requestOTP(email, 'password-setup');
      return;
    }
    showError('login-error', data.error || 'Unable to log in.');
  } catch (error) {
    console.error('Login request failed', error);
    showError('login-error', 'Network error. Please try again.');
  }
}

async function signup(event) {
  event.preventDefault();
  isPasswordReset = false;
  const email = document.getElementById('signup-email').value.trim().toLowerCase();
  showError('signup-error', '');
  try {
    const { response, data } = await postJson('/auth/signup', { email });
    if (!response.ok) {
      showError('signup-error', data.error || 'Unable to create account.');
      return;
    }
    rememberSession = document.getElementById('signup-remember').checked;
    await requestOTP(email, 'signup');
  } catch (error) {
    console.error('Signup request failed', error);
    showError('signup-error', 'Network error. Please try again.');
  }
}

async function requestOTP(email, purpose) {
  currentEmail = email;
  currentOtpPurpose = purpose;
  const errorId = document.getElementById('signup-form').hidden ? 'login-error' : 'signup-error';
  showError(errorId, '');
  try {
    const { response, data } = await postJson('/auth/send-otp', { email, purpose });
    if (!response.ok) {
      showError(errorId, data.error || 'Unable to send verification code.');
      return;
    }
    currentOtpToken = data.otp_token || '';
    document.getElementById('otp-email-display').textContent = email;
    document.getElementById('otp-email').value = email;
    document.getElementById('otp-code').value = '';
    showError('otp-error', '');
    showStep('step-otp');
    document.getElementById('otp-code').focus();
    startResendTimer();
  } catch (error) {
    console.error('OTP request failed', error);
    showError(errorId, 'Network error. Please try again.');
  }
}

function startResendTimer() {
  const button = document.getElementById('resend-otp');
  let seconds = 30;
  button.disabled = true;
  button.textContent = `Resend code in ${seconds}s`;
  clearInterval(resendInterval);
  resendInterval = setInterval(() => {
    seconds -= 1;
    if (seconds <= 0) {
      clearInterval(resendInterval);
      button.disabled = false;
      button.textContent = 'Resend code';
    } else {
      button.textContent = `Resend code in ${seconds}s`;
    }
  }, 1000);
}

async function verifyOTP(event) {
  event.preventDefault();
  const otp = document.getElementById('otp-code').value.trim();
  if (!/^\d{6}$/.test(otp)) {
    showError('otp-error', 'Enter the 6-digit code from your email.');
    return;
  }
  try {
    const { response, data } = await postJson('/auth/verify-otp', {
      email: currentEmail,
      otp,
      otp_token: currentOtpToken,
      purpose: currentOtpPurpose,
      remember: rememberSession,
    });
    if (!response.ok) {
      showError('otp-error', data.error || 'Unable to verify that code.');
      return;
    }
    setupToken = data.setupToken;
    document.getElementById('setup-email').value = currentEmail;
    document.getElementById('password-heading').textContent = isPasswordReset ? 'Reset Your Password' : 'Set Your Password';
    document.getElementById('password-description').textContent = isPasswordReset
      ? 'Your email is verified. Choose a new password for your account.'
      : 'Your email is verified. Choose a password to finish.';
    showStep('step-password');
    document.getElementById('new-password').focus();
  } catch (error) {
    console.error('OTP verification failed', error);
    showError('otp-error', 'Network error. Please try again.');
  }
}

async function setPassword(event) {
  event.preventDefault();
  const password = document.getElementById('new-password').value;
  const confirmation = document.getElementById('confirm-password').value;
  showError('password-error', '');
  if (password.length < 8 || password.length > 128) {
    showError('password-error', 'Use a password between 8 and 128 characters.');
    return;
  }
  if (password !== confirmation) {
    showError('password-error', 'The passwords do not match.');
    return;
  }
  try {
    const { response, data } = await postJson('/auth/account-setup', {
      email: currentEmail,
      password,
      setupToken,
      remember: rememberSession,
    });
    if (!response.ok) {
      showError('password-error', data.error || 'Unable to set password.');
      return;
    }
    localStorage.removeItem('vazhai_session');
    if (isPasswordReset) {
      document.getElementById('complete-heading').textContent = 'Password Updated';
      document.getElementById('complete-description').textContent = 'Your password has been reset. Continue to your account or add a passkey.';
    } else {
      document.getElementById('complete-heading').textContent = 'Account Ready';
      document.getElementById('complete-description').textContent = 'Add a passkey to sign in with your device next time.';
    }
    showStep('step-complete');
  } catch (error) {
    console.error('Password setup failed', error);
    showError('password-error', 'Network error. Please try again.');
  }
}

async function signInWithPasskey() {
  const email = document.getElementById('login-email').value.trim().toLowerCase();
  rememberSession = document.getElementById('login-remember').checked;
  showError('login-error', '');
  if (!email) {
    showError('login-error', 'Enter your email address to use a passkey.');
    document.getElementById('login-email').focus();
    return;
  }
  try {
    const { startAuthentication } = await import('https://esm.sh/@simplewebauthn/browser@13');
    const started = await postJson('/auth/webauthn', { action: 'authentication-options', email });
    if (!started.response.ok) {
      showError('login-error', started.data.error || 'Unable to start passkey sign-in.');
      return;
    }
    const credential = await startAuthentication({ optionsJSON: started.data.options });
    const verified = await postJson('/auth/webauthn', {
      action: 'verify-authentication',
      email,
      challengeId: started.data.challengeId,
      response: credential,
      remember: rememberSession,
    });
    if (!verified.response.ok) {
      showError('login-error', verified.data.error || 'Passkey sign-in failed.');
      return;
    }
    localStorage.removeItem('vazhai_session');
    window.location.href = redirectAfterLogin || '/dashboard';
  } catch (error) {
    console.error('Passkey sign-in failed', error);
    showError('login-error', error.name === 'NotAllowedError'
      ? 'Passkey sign-in was cancelled.'
      : 'Passkey sign-in failed. Try your password instead.');
  }
}

async function registerPasskey() {
  const button = document.getElementById('register-passkey');
  button.disabled = true;
  try {
    const { startRegistration } = await import('https://esm.sh/@simplewebauthn/browser@13');
    const started = await postJson('/auth/webauthn', { action: 'registration-options' });
    if (!started.response.ok) throw new Error(started.data.error || 'Unable to start passkey registration.');
    const credential = await startRegistration({ optionsJSON: started.data.options });
    const verified = await postJson('/auth/webauthn', {
      action: 'verify-registration',
      challengeId: started.data.challengeId,
      response: credential,
    });
    if (!verified.response.ok) throw new Error(verified.data.error || 'Passkey registration failed.');
    button.textContent = 'Passkey added';
    button.disabled = true;
  } catch (error) {
    console.error('Passkey registration failed', error);
    showError('complete-error', error.message || 'Unable to register a passkey.');
    button.disabled = false;
  }
}

function continueToDashboard() {
  window.location.href = redirectAfterLogin || '/dashboard';
}

